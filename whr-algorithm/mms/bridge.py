"""文字片段 → MMS 表格 → MMS-Player（Blender）→ 逐帧动画（mms-preview JSON）。

只用 Python 标准库。服务端（server/mock_t2s.py）调用它；也可以单独跑 run_cases.py 做回归。

一次合成的流程：
    segments（translate() 的输出）
      → rows：开头 REST，每个有动作的片段一行 GLOSS，没动作的片段一行 REST（双手放下、只出字幕），结尾 REST
      → <key>.mms.csv
      → blender --background --python <MMS-Player>/main.py -- ... --export-preview-json <key>.preview.json
      → 前端按 preview 里的 glosses（每行的帧区间）同步字幕

同一份 MMS（含词典版本）只合成一次，结果按内容哈希缓存在 out 目录。
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import subprocess
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]

MMS_HEADER = ["maingloss", "framestart", "frameend", "duration", "transition", "domarm", "ndomarm"]
REST_GLOSS = "REST"

# 时间参数（秒）。transition 是"上一行结束到这一行开始"，MMS-Player 在这段里做插值过渡。
SIGN_TRANSITION = 0.35
REST_TRANSITION = 0.3
TAIL_TRANSITION = 0.4
MIN_REST = 1.0


def _default_mms_dir() -> Path:
    env = os.environ.get("MMS_PLAYER_DIR")
    return Path(env) if env else REPO / "vendor" / "MMS-Player-main"


class MmsError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class MmsBridge:
    def __init__(self, blender_exe: str | None = None, mms_player_dir: str | Path | None = None,
                 dictionary_dir: str | Path | None = None, out_dir: str | Path | None = None,
                 target_fps: int = 30, timeout: float = 600.0):
        self.blender_exe = blender_exe or os.environ.get("BLENDER_EXE", "")
        self.mms_dir = Path(mms_player_dir) if mms_player_dir else _default_mms_dir()
        self.dict_dir = Path(dictionary_dir) if dictionary_dir else HERE / "dictionary"
        self.out_dir = Path(out_dir) if out_dir else HERE / "out"
        self.target_fps = int(target_fps)
        self.timeout = timeout
        self._lock = threading.Lock()

    # ------------------------------------------------------------ 状态

    @property
    def character_glb(self) -> Path | None:
        found = sorted((self.mms_dir / "assets").glob("gloria-*.glb"))
        return found[-1] if found else None

    @property
    def three_dir(self) -> Path:
        return self.mms_dir / "WebGUI" / "static" / "vendor" / "three"

    def glosses(self) -> set[str]:
        trimmed = self.dict_dir / "signs" / "trimmed"
        return {p.stem for p in trimmed.glob("*.blend")} if trimmed.is_dir() else set()

    def status(self) -> dict:
        """健康检查用：缺什么就说什么，不抛异常。"""
        problems = []
        if not self.blender_exe or not Path(self.blender_exe).is_file():
            problems.append("没有 Blender：设置 BLENDER_EXE 或 --blender-exe（需要 4.2 LTS）")
        if not (self.mms_dir / "main.py").is_file():
            problems.append(f"没有 MMS-Player：{self.mms_dir}（设置 MMS_PLAYER_DIR 或 --mms-player-dir）")
        if self.character_glb is None:
            problems.append("MMS-Player 目录里没有 assets/gloria-*.glb")
        glosses = self.glosses()
        if REST_GLOSS not in glosses:
            problems.append(f"词典里没有 {REST_GLOSS}：先跑 kp2gloria.py 生成词典（{self.dict_dir}）")
        return {"available": not problems, "problems": problems, "glosses": sorted(glosses),
                "dictionary_dir": str(self.dict_dir), "mms_player_dir": str(self.mms_dir)}

    def _dict_version(self) -> str:
        idx = self.dict_dir / "index.json"
        return hashlib.sha256(idx.read_bytes()).hexdigest()[:16] if idx.is_file() else "no-index"

    # ------------------------------------------------------------ 片段 → MMS

    def plan(self, segments: list[dict]) -> list[dict]:
        """片段 → MMS 行。每行记下它对应哪个片段、为什么是这一行。"""
        glosses = self.glosses()
        rows = [{"gloss": REST_GLOSS, "duration": "100%", "transition": 0.0, "role": "lead", "seg": None}]
        for i, seg in enumerate(segments):
            gloss = (seg.get("gloss") or [None])[0]
            if seg.get("mode") == "sign" and gloss and gloss in glosses:
                rows.append({"gloss": gloss, "duration": "100%", "transition": SIGN_TRANSITION,
                             "role": "sign", "seg": i})
                continue
            if seg.get("mode") == "sign":
                reason = "no_mms_entry"   # 服务端找到了骨架 JSON，但词典里还没生成这个词条
            else:
                reason = seg.get("reason") or "not_in_vocab"
            # 没有动作：回到双手放下的静止姿态并停住一段阅读时间。
            # 不用 MMS 的 <HOLD>——它会停在上一个手语的最后姿势，看起来像还在打上一个词。
            secs = max(MIN_REST, float(seg.get("duration") or MIN_REST))
            rows.append({"gloss": REST_GLOSS, "duration": round(secs, 2), "transition": REST_TRANSITION,
                         "role": "missing", "seg": i, "reason": reason})
        rows.append({"gloss": REST_GLOSS, "duration": "100%", "transition": TAIL_TRANSITION,
                     "role": "tail", "seg": None})
        return rows

    @staticmethod
    def to_csv(rows: list[dict]) -> str:
        buf = io.StringIO()
        w = csv.writer(buf, lineterminator="\n")
        w.writerow(MMS_HEADER)
        for r in rows:
            w.writerow([r["gloss"], 0, 0, r["duration"], r["transition"], "", ""])
        return buf.getvalue()

    # ------------------------------------------------------------ 合成

    def realize(self, segments: list[dict]) -> dict:
        st = self.status()
        if not st["available"]:
            raise MmsError("mms_unavailable", "；".join(st["problems"]))

        rows = self.plan(segments)
        mms_text = self.to_csv(rows)
        key = hashlib.sha256(
            f"{mms_text}|{self._dict_version()}|{self.target_fps}".encode("utf-8")).hexdigest()[:20]
        self.out_dir.mkdir(parents=True, exist_ok=True)
        csv_path = self.out_dir / f"{key}.mms.csv"
        json_path = self.out_dir / f"{key}.preview.json"
        log_path = self.out_dir / f"{key}.log"

        cached = json_path.is_file()
        render_ms = 0.0
        if not cached:
            with self._lock:                 # Blender 很吃资源，一次只跑一个
                if not json_path.is_file():
                    csv_path.write_text(mms_text, encoding="utf-8")
                    t0 = time.perf_counter()
                    self._run_blender(csv_path, json_path, log_path)
                    render_ms = round((time.perf_counter() - t0) * 1000, 1)
                else:
                    cached = True

        preview = json.loads(json_path.read_text(encoding="utf-8"))
        timeline = {g["index"]: (g["start"], g["end"]) for g in preview.get("glosses", [])}
        if len(timeline) != len(rows):
            raise MmsError("mms_failed", f"MMS 有 {len(rows)} 行，动画时间轴只有 {len(timeline)} 段（见 {log_path.name}）")
        for i, r in enumerate(rows):
            r["start_frame"], r["end_frame"] = timeline[i]
        return {
            "key": key,
            "url": f"/mms-out/{json_path.name}",
            "mms_url": f"/mms-out/{csv_path.name}",
            "fps": preview["fps"],
            "frame_start": preview["frame_start"],
            "frame_count": preview["frame_count"],
            "seconds": round((preview["frame_count"] - 1) / preview["fps"], 3),
            "rows": rows,
            "cached": cached,
            "render_ms": render_ms,
            "engine": "MMS-Player (DFKI, GPL-3.0) · Blender " + self._blender_version_hint(),
        }

    def _blender_version_hint(self) -> str:
        name = Path(self.blender_exe).parent.name
        return name or "?"

    def _run_blender(self, csv_path: Path, json_path: Path, log_path: Path) -> None:
        cmd = [
            self.blender_exe, "--background", "--factory-startup", "--python-exit-code", "1",
            "--python", str(self.mms_dir / "main.py"), "--",
            "--source-mms-file", str(csv_path),
            "--dictionary-dir", str(self.dict_dir),
            "--use-relative-time", "--without-inflection",
            "--target-fps", str(self.target_fps),
            "--export-preview-json", str(json_path),
        ]
        try:
            proc = subprocess.run(cmd, cwd=str(self.mms_dir), capture_output=True, timeout=self.timeout)
        except subprocess.TimeoutExpired:
            raise MmsError("mms_timeout", f"MMS-Player 超过 {self.timeout:.0f} 秒没有完成")
        log_path.write_bytes(proc.stdout + b"\n----- stderr -----\n" + proc.stderr)
        if proc.returncode != 0 or not json_path.is_file():
            tail = proc.stdout.decode("utf-8", "replace").strip().splitlines()[-3:]
            raise MmsError("mms_failed", f"MMS-Player 退出码 {proc.returncode}：{' | '.join(tail)}（日志 {log_path.name}）")
