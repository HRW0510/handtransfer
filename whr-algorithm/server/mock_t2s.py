# -*- coding: utf-8 -*-
"""handtransfer · 文字→手语 的 mock 服务（零依赖，只用 Python 标准库）

用途：让进杰 / 礼靖**今天就能接**，不用等我录完动作、写完模型。
行为：按契约 contracts/api.md v0.2 返回 segments + status + review_summary。
     - 词表里有 gloss，且 player/samples/<GLOSS>.json 存在 → mode=sign（骨架动画）
     - 词表里有 gloss，但没动作文件            → mode=subtitle, reason=no_asset
     - 词表里有词条，但 gloss 为空（无标准打法） → mode=subtitle, reason=unverified_vocabulary
     - 词表里没有                              → mode=subtitle, reason=not_in_vocab

跑：
    python mock_t2s.py                # 监听 127.0.0.1:8000
    python mock_t2s.py --port 8100
    python mock_t2s.py --host 0.0.0.0 # 手机同网段访问

自测：
    curl http://127.0.0.1:8000/v1/health
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parent          # whr-algorithm/server
REPO = ROOT.parents[1]                          # 仓库根
MEDIA = ROOT / "media"                          # whr-algorithm/server/media/<scene>/<GLOSS>.mp4
SAMPLES = REPO / "whr-algorithm" / "player" / "samples"   # 骨架动作 JSON（export_skeleton.py 的产物）
PLAYER = REPO / "whr-algorithm" / "player"                # 播放器 JS 与示例页
HOST_DEMO = REPO / "whr-algorithm" / "host-demo"          # 模拟宿主页（进杰接之前用来演练）
sys.path.insert(0, str(REPO / "whr-algorithm" / "mms"))
from bridge import MmsBridge, MmsError  # noqa: E402  文字 → MMS-Player 动画
BRIDGE: MmsBridge | None = None                           # main() 里按命令行配置
SCENES = ("course", "pm")
REVIEW_LEVELS = ("L0", "L1", "L2", "L3")
MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".mp4": "video/mp4",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".glb": "model/gltf-binary",
    ".csv": "text/csv; charset=utf-8",
}

# 标点切句；保留标点便于展示
SENT_SPLIT = re.compile(r"(?<=[。！？；!?;])|\n+")
# 命中不了的部分按短句切，避免一整段变一张字幕卡
CHUNK_SPLIT = re.compile(r"(?<=[，,、：:])")

CACHE: dict[str, tuple[float, dict]] = {}
CACHE_TTL = 300.0


# ---------------------------------------------------------------- 词表

def load_vocab(scene: str) -> list[dict]:
    """读词表，按中文长度降序（最长匹配优先）。

    每项：{"zh", "gloss", "review"}；gloss 允许为空（= 收了词，但没有可靠打法）。
    variant_of 非空的行是"同一中文词的第二种打法"：只进动作库，不参与文本匹配，
    匹配永远选主打法（variant_of 为空的那条）；主打法不存在时才退回变体。
    """
    path = REPO / "data" / "scenarios" / scene / "vocab.csv"
    if not path.exists():
        print(f"[warn] 词表不存在：{path}", file=sys.stderr)
        return []
    rows: list[dict] = []
    with path.open(encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            zh = (row.get("zh") or "").strip()
            if not zh:
                continue
            review = (row.get("review_status") or "L0").strip().upper()
            rows.append({
                "zh": zh,
                "gloss": (row.get("gloss") or "").strip(),
                "term_id": (row.get("term_id") or "").strip(),
                "review": review if review in REVIEW_LEVELS else "L0",
                "variant_of": (row.get("variant_of") or "").strip(),
            })
    rows.sort(key=lambda x: len(x["zh"]), reverse=True)
    # 同一个中文词如果既有主打法又有变体（如 C006/C007 都是"不客气"），
    # 匹配时只留主打法；这样命中哪条是词表声明的，不依赖行的先后顺序。
    canonical: dict[str, dict] = {}
    fallback: dict[str, dict] = {}
    for r in rows:
        target = canonical if not r["variant_of"] else fallback
        target.setdefault(r["zh"], r)
    out: list[dict] = []
    seen: set[str] = set()
    for r in rows:
        pick = canonical.get(r["zh"]) or fallback[r["zh"]]
        key = pick["term_id"] or pick["zh"]
        if key not in seen:
            seen.add(key)
            out.append(pick)
    return out


def count_vocab(scene: str) -> int:
    """health 的 signs_loaded 用：词表里有几条词条（变体也算一条，如实计数）。"""
    path = REPO / "data" / "scenarios" / scene / "vocab.csv"
    if not path.exists():
        return 0
    with path.open(encoding="utf-8-sig", newline="") as fh:
        return sum(1 for row in csv.DictReader(fh) if (row.get("zh") or "").strip())


def find_asset(scene: str, gloss: str, term_id: str = "") -> tuple[str, str] | None:
    """找这个词条的动作资源。骨架 JSON 优先，其次视频。返回 (url, asset_type)。

    文件名两种都认：优先 term_id（export_skeleton.py 的产物，如 C001.json），
    其次 gloss（手工命名的，如 SUBMIT.json）。
    """
    stems = [s for s in (term_id, gloss) if s]
    for sub in (scene, "common"):
        for stem in stems:
            name = f"{stem}.json"
            if (SAMPLES / name).is_file():
                return f"/player/samples/{name}", "skeleton"
            if (SAMPLES / sub / name).is_file():
                return f"/player/samples/{sub}/{name}", "skeleton"
        for stem in stems:
            mp4 = f"{stem}.mp4"
            if (MEDIA / sub / mp4).is_file():
                return f"/media/{sub}/{mp4}", "video"
    return None


# ---------------------------------------------------------------- 切分与匹配

def _flush(segs: list[dict], buf: str, scene: str) -> None:
    """把未命中的缓冲文字收成一段；纯标点直接并到上一段，不单独成段。"""
    if not buf.strip():
        return
    if not re.search(r"[\u4e00-\u9fffA-Za-z0-9]", buf):
        # 纯标点：接在字幕段后面保留语气；接在手语段后面只会碍眼，丢掉
        if segs and segs[-1]["mode"] == "subtitle":
            segs[-1]["text"] = (segs[-1]["text"] + buf).strip()
        return
    segs.append(_subtitle(buf))


def match_terms(sentence: str, vocab: list[dict], scene: str) -> list[dict]:
    """最长匹配扫描，返回 segments（未命中的文字合并成 subtitle 段）。"""
    segs: list[dict] = []
    buf = ""
    i = 0
    while i < len(sentence):
        hit = None
        for item in vocab:
            if sentence.startswith(item["zh"], i):
                hit = item
                break
        if hit:
            _flush(segs, buf, scene)
            buf = ""
            zh, gloss, review = hit["zh"], hit["gloss"], hit["review"]
            asset = find_asset(scene, gloss, hit.get("term_id", "")) if (gloss or hit.get("term_id")) else None
            if asset:
                segs.append({
                    "text": zh,
                    "mode": "sign",
                    "gloss": [gloss],
                    "asset": asset[0],
                    "asset_type": asset[1],
                    "duration": round(0.6 + 0.35 * len(gloss), 2),
                    "degraded": False,
                    "reason": None,
                    "review_status": review,
                })
            else:
                reason = "no_asset" if gloss else "unverified_vocabulary"
                segs.append({
                    "text": zh,
                    "mode": "subtitle",
                    "gloss": [gloss] if gloss else [],
                    "asset": None,
                    "asset_type": None,
                    "duration": round(max(1.2, len(zh) / 4.0), 2),
                    "degraded": True,
                    "reason": reason,
                    "review_status": review,
                })
            i += len(zh)
        else:
            buf += sentence[i]
            i += 1
    _flush(segs, buf, scene)
    return segs


def _subtitle(text: str) -> dict:
    text = text.strip()
    return {
        "text": text,
        "mode": "subtitle",
        "gloss": [],
        "asset": None,
        "asset_type": None,
        # 中文阅读约 4 字/秒，最少 1.2 秒
        "duration": round(max(1.2, len(text) / 4.0), 2),
        "degraded": True,
        "reason": "not_in_vocab",
        "review_status": None,
    }


NMM_QUESTION = re.compile(r"[？?]|吗|呢")
NMM_WH = re.compile(r"为什么|怎么|哪|谁|多少")
NMM_NEG = re.compile(r"不|没|别|未|无")
NMM_DEGREE = re.compile(r"很|非常|太|特别")


def rule_nmm(sentence: str) -> list[str]:
    """句式 → 非手动标记。规则是手工定的，用于让疑问/否定/程度在动作上可辨，
    不代表已实现 NMM 语义建模；语法依据仍需聋人用户验证。"""
    out: list[str] = []
    if NMM_QUESTION.search(sentence):
        out.append("brow_up")
    if NMM_WH.search(sentence):
        out.extend(["brow_up", "head_tilt"])
    if NMM_NEG.search(sentence):
        out.append("head_shake")
    if NMM_DEGREE.search(sentence):
        out.append("mouth_open")
    return list(dict.fromkeys(out))


def translate(text: str, scene: str, max_seg: float) -> dict:
    starts = time.perf_counter()
    vocab = load_vocab(scene)
    total = len(text.strip())
    matched = 0
    segments: list[dict] = []
    nmm_all: list[str] = []

    for sent in SENT_SPLIT.split(text):
        if not sent or not sent.strip():
            continue
        # 非手动标记按句子判定：疑问挑眉、疑问词倾头、否定摇头、程度张嘴
        sent_nmm = rule_nmm(sent)
        nmm_all.extend(sent_nmm)
        # 太长的一句再按逗号切
        parts = [p for p in CHUNK_SPLIT.split(sent) if p and p.strip()]
        for part in parts:
            segs = match_terms(part, vocab, scene)
            for s in segs:
                if sent_nmm:
                    s["nmm"] = sent_nmm
                if s["mode"] == "sign":
                    matched += len(s["text"])
                # 超时长的字幕段强制再切
                while s["duration"] > max_seg and len(s["text"]) > 4:
                    cut = len(s["text"]) // 2
                    head = _subtitle(s["text"][:cut])
                    rest = _subtitle(s["text"][cut:])
                    segments.extend([head, rest])
                    s = None
                    break
                if s:
                    segments.append(s)

    counts = {"sign": 0, "subtitle": 0}
    review_summary = {lv: 0 for lv in REVIEW_LEVELS}
    for s in segments:
        counts[s["mode"]] = counts.get(s["mode"], 0) + 1
        lv = s.get("review_status")
        if lv in review_summary:
            review_summary[lv] += 1

    if counts["sign"] and counts["subtitle"]:
        status = "partial"
    elif counts["sign"]:
        status = "full"
    else:
        status = "empty"

    coverage = round(matched / total, 3) if total else 0.0
    return {
        "ok": True,
        "schema": "t2s/0.2",
        "scene": scene,
        "status": status,
        "coverage": coverage,
        "confidence": coverage,      # 兼容 v0.1 字段，下一版删
        "degraded": counts["subtitle"] > 0,
        "counts": counts,
        "review_summary": review_summary,
        "nmm": list(dict.fromkeys(nmm_all)),
        "segments": segments,
        "elapsed_ms": round((time.perf_counter() - starts) * 1000, 1),
    }


# ---------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    server_version = "sign-bridge-mock/0.1"

    def log_message(self, fmt, *args):  # 静音，避免刷屏
        return

    # -- 工具 --
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _json(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _err(self, code: int, err: str, msg: str):
        self._json(code, {"ok": False, "error": {"code": err, "message": msg}})

    # -- 路由 --
    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/v1/health":
            counts = {}
            for sc in SCENES:
                counts[sc] = count_vocab(sc)
            media = sum(1 for _ in MEDIA.rglob("*.mp4")) if MEDIA.exists() else 0
            # 只数真正能播的动作（顶层 *.json，排除 manifest）；_demo/ 是合成演示数据，不算
            skeleton = (sum(1 for p in SAMPLES.glob("*.json") if p.name != "manifest.json")
                        if SAMPLES.exists() else 0)
            mms = BRIDGE.status() if BRIDGE else {"available": False, "problems": ["未配置"], "glosses": []}
            return self._json(200, {
                "ok": True, "version": "0.2.0", "schema": "t2s/0.2",
                "scenes": list(SCENES), "signs_loaded": counts,
                "assets": {"skeleton": skeleton, "video": media},
                "mms": {"available": mms["available"], "problems": mms["problems"],
                        "glosses": len(mms["glosses"])},
            })
        statics = [("/player/", PLAYER), ("/host-demo/", HOST_DEMO), ("/media/", MEDIA)]
        if BRIDGE:
            statics += [("/mms-out/", BRIDGE.out_dir), ("/mms-three/", BRIDGE.three_dir)]
            glb = BRIDGE.character_glb
            if glb and path == "/mms-character/gloria.glb":
                return self._static_from(glb.parent, glb.name, "/mms-character/")
        for prefix, base in statics:
            if path.startswith(prefix):
                return self._static_from(base, path[len(prefix):], prefix)
        if path in ("/", "/host-demo"):
            return self._redirect("/host-demo/")
        return self._err(404, "not_found", f"没有这个路径：{path}")

    def _redirect(self, to: str):
        self.send_response(302)
        self.send_header("Location", to)
        self.send_header("Content-Length", "0")
        self._cors()
        self.end_headers()

    def _static_from(self, base: Path, rel_url: str, prefix: str):
        rel = unquote(rel_url)
        target = (base / rel).resolve()
        try:
            target.relative_to(base.resolve())
        except ValueError:
            return self._err(400, "bad_request", "路径越界")
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            return self._err(404, "not_found", f"没有这个文件：{prefix}{rel}")
        ctype = MIME.get(target.suffix.lower(), "application/octet-stream")
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        if target.suffix.lower() in (".html", ".js", ".json", ".css"):
            self.send_header("Cache-Control", "no-cache")
        else:
            self.send_header("Cache-Control", "public, max-age=3600")
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        path = urlparse(self.path).path
        if path not in ("/v1/text-to-sign", "/v1/text-to-animation"):
            return self._err(404, "not_found", f"没有这个接口：{path}")
        length = int(self.headers.get("Content-Length") or 0)
        if length > 64 * 1024:
            return self._err(400, "bad_request", "请求体过大")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            req = json.loads(raw.decode("utf-8"))
        except Exception:
            return self._err(400, "bad_request", "请求体不是合法 JSON")

        text = (req.get("text") or "").strip()
        scene = (req.get("scene") or "").strip()
        req_id = (req.get("request_id") or "").strip()
        max_seg = float(req.get("max_segment_sec") or 6)

        if scene not in SCENES:
            return self._err(400, "bad_request", f"scene 必须是 {' 或 '.join(SCENES)}")
        if not text:
            return self._err(422, "empty_text", "text 不能为空")
        if len(text) > 2000:
            return self._err(400, "bad_request", "text 超过 2000 字")

        if path == "/v1/text-to-animation":
            return self._animation(text, scene, max_seg)

        key = req_id or None
        if key and key in CACHE:
            ts, cached = CACHE[key]
            if time.time() - ts < CACHE_TTL:
                return self._json(200, {**cached, "cached": True})

        out = translate(text, scene, max_seg)
        if key:
            out["request_id"] = key
            CACHE[key] = (time.time(), out)
        # 模拟真实网络/计算的一点延迟，便于宿主看 loading 态
        time.sleep(0.03)
        return self._json(200, out)


    def _animation(self, text: str, scene: str, max_seg: float):
        """文字 → 片段 → MMS-Player 动画。动画不可用时照样返回片段，前端退成纯字幕。"""
        out = translate(text, scene, max_seg)
        try:
            if BRIDGE is None:
                raise MmsError("mms_unavailable", "服务启动时没有配置 MMS-Player")
            out["animation"] = BRIDGE.realize(out["segments"])
        except MmsError as e:
            out["animation"] = None
            out["animation_error"] = {"code": e.code, "message": e.message}
        return self._json(200, out)


def main():
    global BRIDGE
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--blender-exe", default=None, help="Blender 4.2 LTS 可执行文件（默认读环境变量 BLENDER_EXE）")
    ap.add_argument("--mms-player-dir", default=None, help="MMS-Player 目录（默认 MMS_PLAYER_DIR 或 <仓库>/vendor/MMS-Player-main）")
    ap.add_argument("--mms-dict-dir", default=None, help="kp2gloria.py 生成的词典（默认 whr-algorithm/mms/dictionary）")
    ap.add_argument("--mms-out-dir", default=None, help="合成结果缓存（默认 whr-algorithm/mms/out）")
    args = ap.parse_args()
    BRIDGE = MmsBridge(blender_exe=args.blender_exe, mms_player_dir=args.mms_player_dir,
                       dictionary_dir=args.mms_dict_dir, out_dir=args.mms_out_dir)

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"[OK] 服务已启动 / listening on {args.host}:{args.port}", flush=True)
    print(f"  宿主演示 : http://{args.host}:{args.port}/host-demo/", flush=True)
    print(f"  播放器   : http://{args.host}:{args.port}/player/skeleton-demo.html", flush=True)
    print(f"  接口自检 : http://{args.host}:{args.port}/v1/health", flush=True)
    st = BRIDGE.status()
    if st["available"]:
        print(f"  课程学习 : http://{args.host}:{args.port}/host-demo/course.html"
              f"（数字人主讲，MMS-Player 词典 {len(st['glosses'])} 个词条）", flush=True)
        print(f"  句子试播 : http://{args.host}:{args.port}/player/mms-demo.html", flush=True)
    else:
        print("  数字人   : 不可用 —— " + "；".join(st["problems"]), flush=True)
    print("  Ctrl+C 停止", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")


if __name__ == "__main__":
    main()
