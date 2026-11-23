"""V0.1 回归：对 player/mms-demo-cases.json 里的每个用例，真实走一遍
中文 → translate() 切词 → MMS 表格 → MMS-Player（Blender）合成 → 检查动画数据。

    python whr-algorithm/mms/run_cases.py --blender-exe <blender.exe> --mms-player-dir <MMS-Player>
        [--report out.json] [--fresh]

检查项（任一不过则退出码 1）：
    1. 服务端状态与用例预期一致（full / partial / empty）
    2. 有动作的片段按顺序落到预期词条；缺动作的片段数与预期一致
    3. MMS 每一行在动画时间轴上都有帧区间，且依次递增、互不重叠
    4. 每个手语词条的时间段内，手臂骨骼确实在动（相对该段首帧的最大转角 > 阈值）
    5. 缺动作的时间段（数字人回到静止姿态）内，全身骨骼不动
    6. 每个手语词条的时间段内，手臂、手掌、手指相邻两帧的转角不超过上限（防止单帧闪跳，独立验证 F02）
这些只证明工程链路成立，不证明打法正确。
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(REPO / "whr-algorithm" / "server"))

from bridge import MmsBridge, MmsError  # noqa: E402
import mock_t2s  # noqa: E402

CASES = REPO / "whr-algorithm" / "player" / "mms-demo-cases.json"
ARM_BONES = ["Bone_L_UpperArm", "Bone_L_Forearm", "Bone_L_Hand", "Bone_R_UpperArm", "Bone_R_Forearm", "Bone_R_Hand"]
MOTION_MIN_DEG = 5.0
HOLD_MAX_DEG = 0.5
# 30 fps 下相邻帧转角上限。kp2gloria 的限速是 arm 25 / hand 20 / finger 30，这里留出插值余量
STEP_MAX_DEG = 35.0


def quat_angle_deg(a, b) -> float:
    # 导出的四元数只保留 5 位小数，模长不严格为 1：先归一化，否则同一个四元数自比也有约 0.5°
    na = math.sqrt(sum(x * x for x in a)) or 1.0
    nb = math.sqrt(sum(x * x for x in b)) or 1.0
    dot = abs(sum(x * y for x, y in zip(a, b))) / (na * nb)
    return 2 * math.degrees(math.acos(min(1.0, dot)))


def max_motion(preview: dict, bones: list[str], f0: int, f1: int) -> float:
    names = preview["bones"]
    Q = preview["tracks"]["quaternion"]
    base = preview["frame_start"]
    worst = 0.0
    for name in bones:
        b = names.index(name)
        q0 = Q[f0 - base][b * 4:b * 4 + 4]
        for f in range(f0, f1 + 1):
            worst = max(worst, quat_angle_deg(q0, Q[f - base][b * 4:b * 4 + 4]))
    return worst


def max_step(preview: dict, f0: int, f1: int) -> tuple[float, str, int]:
    """[f0, f1] 内所有手臂/手/手指骨骼相邻两帧的最大转角。"""
    names = preview["bones"]
    Q = preview["tracks"]["quaternion"]
    base = preview["frame_start"]
    worst = (0.0, "", 0)
    for b, name in enumerate(names):
        if not any(k in name for k in ("Arm", "Forearm", "Hand", "Finger")):
            continue
        for f in range(f0 + 1, f1 + 1):
            a = quat_angle_deg(Q[f - 1 - base][b * 4:b * 4 + 4], Q[f - base][b * 4:b * 4 + 4])
            if a > worst[0]:
                worst = (a, name, f)
    return worst


def run_case(case: dict, bridge: MmsBridge) -> dict:
    res = mock_t2s.translate(case["text"], case["scene"], 6.0)
    out = {"id": case["id"], "text": case["text"], "status": res["status"], "coverage": res["coverage"],
           "checks": [], "ok": True}

    def check(name: str, ok: bool, detail: str = "") -> None:
        out["checks"].append({"check": name, "ok": bool(ok), "detail": detail})
        out["ok"] = out["ok"] and bool(ok)

    exp = case["expect"]
    check("status", res["status"] == exp["status"], f"{res['status']} (预期 {exp['status']})")
    t0 = time.perf_counter()
    try:
        anim = bridge.realize(res["segments"])
    except MmsError as e:
        check("realize", False, f"{e.code}: {e.message}")
        return out
    out["wall_ms"] = round((time.perf_counter() - t0) * 1000, 1)
    out["animation"] = {k: anim[k] for k in ("key", "url", "fps", "frame_count", "seconds", "cached", "render_ms")}
    rows = anim["rows"]
    out["rows"] = [{"gloss": r["gloss"], "role": r["role"], "seg": r["seg"],
                    "text": res["segments"][r["seg"]]["text"] if r["seg"] is not None else "",
                    "reason": r.get("reason"), "frames": [r["start_frame"], r["end_frame"]]} for r in rows]

    signs = [r["gloss"] for r in rows if r["role"] == "sign"]
    missing = [r for r in rows if r["role"] == "missing"]
    check("signs", signs == exp["signs"], f"{signs} (预期 {exp['signs']})")
    check("missing", len(missing) == exp["missing"], f"{len(missing)} (预期 {exp['missing']})")
    check("missing_has_reason", all(r.get("reason") for r in missing), ", ".join(str(r.get("reason")) for r in missing))
    covered = sorted(r["seg"] for r in rows if r["seg"] is not None)
    check("every_segment_played", covered == list(range(len(res["segments"]))), f"{covered}")

    order_ok = all(rows[i]["start_frame"] <= rows[i]["end_frame"] for i in range(len(rows))) and \
        all(rows[i]["end_frame"] < rows[i + 1]["start_frame"] for i in range(len(rows) - 1))
    check("timeline_order", order_ok, " ".join(f"{r['gloss']}[{r['start_frame']}-{r['end_frame']}]" for r in rows))

    preview = json.loads((bridge.out_dir / Path(anim["url"]).name).read_text(encoding="utf-8"))
    for r in rows:
        if r["role"] == "sign":
            deg = max_motion(preview, ARM_BONES, int(r["start_frame"]), int(r["end_frame"]))
            check(f"motion:{r['gloss']}", deg > MOTION_MIN_DEG, f"手臂最大转角 {deg:.1f}°")
            step, bone, at = max_step(preview, int(r["start_frame"]), int(r["end_frame"]))
            check(f"smooth:{r['gloss']}", step <= STEP_MAX_DEG, f"相邻帧最大转角 {step:.1f}°（{bone} 第 {at} 帧）")
        elif r["role"] == "missing":
            deg = max_motion(preview, preview["bones"], int(r["start_frame"]), int(r["end_frame"]))
            check(f"hold:{res['segments'][r['seg']]['text']}", deg < HOLD_MAX_DEG, f"段内全身最大转角 {deg:.3f}°")
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--blender-exe", default=None)
    ap.add_argument("--mms-player-dir", default=None)
    ap.add_argument("--mms-dict-dir", default=None)
    ap.add_argument("--mms-out-dir", default=None)
    ap.add_argument("--report", default=None, help="把结果写成 JSON")
    ap.add_argument("--fresh", action="store_true", help="忽略缓存，强制重新合成")
    args = ap.parse_args()
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    bridge = MmsBridge(blender_exe=args.blender_exe, mms_player_dir=args.mms_player_dir,
                       dictionary_dir=args.mms_dict_dir, out_dir=args.mms_out_dir)
    st = bridge.status()
    if not st["available"]:
        print("[FAIL] MMS-Player 不可用：" + "；".join(st["problems"]))
        return 1
    cases = json.loads(CASES.read_text(encoding="utf-8"))["cases"]
    if args.fresh and bridge.out_dir.is_dir():
        for p in bridge.out_dir.glob("*.preview.json"):
            p.unlink()
    results = []
    for case in cases:
        r = run_case(case, bridge)
        results.append(r)
        mark = "PASS" if r["ok"] else "FAIL"
        a = r.get("animation", {})
        print(f"[{mark}] {r['id']} 「{r['text']}」 status={r['status']} "
              f"{a.get('frame_count', '?')} 帧 / {a.get('seconds', '?')}s "
              f"{'缓存' if a.get('cached') else '合成 ' + str(round(a.get('render_ms', 0) / 1000, 1)) + 's'}")
        for c in r["checks"]:
            print(f"    {'ok ' if c['ok'] else 'BAD'} {c['check']}: {c['detail']}")
    summary = {"dictionary": json.loads((bridge.dict_dir / "index.json").read_text(encoding="utf-8")),
               "engine": {"blender_exe": bridge.blender_exe, "mms_player_dir": str(bridge.mms_dir)},
               "cases": results, "passed": sum(r["ok"] for r in results), "total": len(results)}
    if args.report:
        Path(args.report).write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n{summary['passed']}/{summary['total']} 通过")
    return 0 if summary["passed"] == summary["total"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
