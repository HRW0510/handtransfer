"""export_skeleton.py —— 关键点序列导出（npy → JSON，或生成合成演示）

两个用途：
  1) --demo     不接摄像头也能看到动画效果（合成数据，仅用于验证渲染链路）
  2) --samples  把 collect/samples 里采集到的 .npy 转成播放器要的 JSON

输出目录：whr-algorithm/player/samples/<term_id>.json
格式见 contracts/keypoints.md

v2：手从「腕点」长出来（v1 里手的位置和手臂的腕点对不上，看起来是飘着的）
"""
import argparse
import csv
import json
import math
import os

POSE_N = 33
HAND_N = 21
POSE_LEN = POSE_N * 4
HAND_LEN = HAND_N * 3
DIM = POSE_LEN + HAND_LEN * 2

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
SAMPLES = os.path.join(HERE, "samples")
OUT_DIR = os.path.join(os.path.dirname(HERE), "player", "samples")

# 一个站姿（合成用）。坐标是任意单位，渲染器会自动缩放到画布。
# 比例按真人来：肩宽 0.22、胯宽 0.18、身高 0.98（之前肩 0.30 太宽，画出来像个方盒子）。
BASE_POSE = {
    0: (0.500, 0.075),                      # 鼻
    1: (0.487, 0.068), 4: (0.513, 0.068),   # 眼
    7: (0.462, 0.078), 8: (0.538, 0.078),   # 耳
    9: (0.487, 0.092), 10: (0.513, 0.092),  # 嘴
    11: (0.390, 0.195), 12: (0.610, 0.195), # 肩（到下巴只留半个头，不然像长颈鹿）
    13: (0.372, 0.355), 14: (0.628, 0.355), # 肘
    15: (0.368, 0.505), 16: (0.632, 0.505), # 腕
    23: (0.410, 0.495), 24: (0.590, 0.495), # 胯
    25: (0.418, 0.735), 26: (0.582, 0.735), # 膝
    27: (0.420, 0.945), 28: (0.580, 0.945), # 踝
}

# 一只手的标准形状（单位：腕到中指尖 = 1），按 MediaPipe 的 21 点顺序排好
_HAND_LOCAL = [
    (0.00, 0.00),                                             # 0 腕
    (0.18, -0.20), (0.34, -0.30), (0.46, -0.36), (0.55, -0.40),   # 1-4 拇指
    (0.56, 0.22), (0.78, 0.20), (0.92, 0.18), (1.00, 0.17),       # 5-8 食指
    (0.58, 0.05), (0.83, 0.05), (1.00, 0.05), (1.10, 0.05),       # 9-12 中指
    (0.56, -0.11), (0.79, -0.13), (0.94, -0.14), (1.02, -0.15),   # 13-16 无名指
    (0.51, -0.26), (0.70, -0.30), (0.82, -0.32), (0.88, -0.33),   # 17-20 小指
]


def hand_points(wrist, angle_deg, length=0.105, flip=False):
    """从腕点生成 21 个手部关键点。

    之前是"五根手指都从腕点扇形展开"，画出来像耙子；现在按真实结构：
    腕 → 掌骨 → 四根手指各自的掌指关节 → 指节 → 指尖，拇指另起一列。
    """
    a = math.radians(angle_deg)
    ca, sa = math.cos(a), math.sin(a)
    pts = []
    for lx, ly in _HAND_LOCAL:
        if flip:
            ly = -ly
        x = lx * length
        y = ly * length
        pts.append((wrist[0] + x * ca - y * sa, wrist[1] + x * sa + y * ca))
    assert len(pts) == HAND_N
    return pts


def make_frame(pose_over=None, right=None, left=None):
    """pose_over: {点序号: (x,y)}；right/left: (腕坐标, 手掌朝向角度)"""
    pose = dict(BASE_POSE)
    if pose_over:
        pose.update(pose_over)

    f = [0.0] * DIM
    for i in range(POSE_N):
        x, y = pose.get(i, (0.5, 0.5))
        f[i * 4 + 0] = x
        f[i * 4 + 1] = y
        f[i * 4 + 2] = 0.0
        f[i * 4 + 3] = 1.0 if i in pose else 0.0

    for h, spec in enumerate((left, right)):
        if not spec:
            continue
        wrist, angle = spec[0], spec[1]
        flip = spec[2] if len(spec) > 2 else (h == 0)   # 左手默认镜像，拇指朝另一侧
        pts = hand_points(wrist, angle, flip=flip)
        base = POSE_LEN + h * HAND_LEN
        for i, (x, y) in enumerate(pts):
            f[base + i * 3 + 0] = x
            f[base + i * 3 + 1] = y
            f[base + i * 3 + 2] = 0.0
    return f


def demo_words():
    """三组合成动作：挥手 / 双手下压 / 手停在胸前。"""
    out = {}

    # HELLO：右臂抬起，手在头侧左右摆
    frames = []
    for i in range(24):
        t = i / 23.0
        elbow = (0.700, 0.280)
        wrist = (0.755 + 0.050 * math.sin(t * math.pi * 4), 0.120 + 0.020 * math.sin(t * math.pi * 4))
        frames.append(make_frame(
            {14: elbow, 16: wrist},
            right=(wrist, -78.0 + 22 * math.sin(t * math.pi * 4), True),
        ))
    out["HELLO"] = (15, frames)

    # THANKS：双手从胸前一起往下压
    frames = []
    for i in range(20):
        t = i / 19.0
        y = 0.280 + 0.190 * t
        lw, rw = (0.450, y), (0.550, y)
        frames.append(make_frame(
            {13: (0.392, 0.350), 15: lw, 14: (0.608, 0.350), 16: rw},
            left=(lw, 250.0), right=(rw, -70.0, True),
        ))
    out["THANKS"] = (15, frames)

    # STOP：右手停在胸前，掌心朝外轻微抖
    frames = []
    for i in range(18):
        t = i / 17.0
        rw = (0.560, 0.330 + 0.012 * math.sin(t * math.pi * 2))
        frames.append(make_frame(
            {14: (0.660, 0.330), 16: rw},
            right=(rw, -92.0 + 5 * math.sin(t * math.pi * 2), True),
        ))
    out["STOP"] = (15, frames)

    return out


def read_npy(path):
    import numpy as np
    arr = np.load(path)
    if arr.ndim != 2 or arr.shape[1] != DIM:
        raise SystemExit(f"{path} 维度不对：{arr.shape}，应为 (帧数, {DIM})")
    return np.asarray(arr, dtype=np.float32)


def clean_clip(arr, fmt="norm"):
    """把采集到的关键点洗一遍：补缺口 → 整段归一化 → One-Euro 平滑。

    fmt="raw"：采集时存的是原始坐标，这里才归一化（推荐）
    fmt="norm"：老数据在采集时已逐帧归一化，补不回来了，只能平滑
    """
    from skeleton import anchor_body, normalize_clip, repair_gaps, smooth_seq

    arr = repair_gaps(arr)
    if (fmt or "norm").lower() == "raw":
        arr = normalize_clip(arr)
        arr = anchor_body(arr)   # 归一化之后再锁身体，不然漂移会被缩放放大
    return smooth_seq(arr, fps=15.0)


def export_samples(index_csv, out_dir, smooth=True):
    vm = _vocab_map()
    os.makedirs(out_dir, exist_ok=True)
    if not os.path.exists(index_csv):
        print(f"没有 {index_csv}：还没录过任何动作，跳过导出（清单会写成 0 条）")
        return
    groups = {}
    with open(index_csv, encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            tid = (row.get("term_id") or "").strip()
            if tid:
                groups.setdefault(tid, []).append(row)
    if not groups:
        print("index.csv 里没有有效记录，跳过导出（清单会写成 0 条）")
        return
    n = 0
    for term_id, rows in groups.items():
        rows.sort(key=lambda r: r.get("recorded_at", ""))
        row = rows[-1]
        rel = row["file"].replace("\\", "/")
        path = os.path.join(SAMPLES, rel) if not os.path.isabs(rel) else rel
        if not os.path.exists(path):
            path = os.path.join(REPO, rel)
        if not os.path.exists(path):
            print(f"[WARN] 跳过 {term_id}：找不到样本文件 {rel}（可能已被移走）")
            continue
        try:
            arr = read_npy(path)
        except SystemExit as exc:          # 维度不对
            print(f"[WARN] 跳过 {term_id}：{exc}")
            continue
        except Exception as exc:            # 文件损坏等
            print(f"[WARN] 跳过 {term_id}：{rel} 读不了（{exc}）")
            continue
        if smooth:
            arr = clean_clip(arr, fmt=row.get("fmt"))
        frames = arr.astype(float).tolist()
        # gloss 以词表为准：index.csv 是录制现场的日志，事后改词表（如 C001 START→HELLO）
        # 不会自动同步回 index.csv，导出时必须拿权威词表覆盖，否则 JSON 和 manifest 会带着旧标签。
        # 词表里 gloss 留空 = "收了词但没有可靠打法"，同样如实导出为空，不回退旧日志。
        v = vm.get(term_id)
        gloss = v["gloss"] if v is not None else row.get("gloss", term_id)
        payload = {"term_id": term_id, "gloss": gloss, "fps": 15, "frames": frames}
        dst = os.path.join(out_dir, f"{term_id}.json")
        with open(dst, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
        n += 1
        print(f"[OK] {term_id}  {len(frames)} 帧  -> {dst}")
    print(f"共导出 {n} 个词")


def _vocab_map():
    """term_id → {"zh", "gloss"}。中文名和 gloss 都以词表为权威来源。

    词表里没有的（自己临时录的演示动作）退回 JSON 里自带的标签。
    """
    path = os.path.join(REPO, "data", "scenarios", "course", "vocab.csv")
    out = {}
    if not os.path.exists(path):
        return out
    with open(path, encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            tid = (row.get("term_id") or "").strip()
            if tid:
                out[tid] = {
                    "zh": (row.get("zh") or "").strip(),
                    "gloss": (row.get("gloss") or "").strip(),
                }
    return out


def write_manifest(out_dir):
    """给播放器页面用的"动作清单"。

    页面不能读目录（浏览器不给），所以由导出脚本生成一份 manifest.json，
    播放器一打开就能把所有动作列进下拉框，不用去文件夹里翻。
    """
    vm = _vocab_map()
    items = []
    for name in sorted(os.listdir(out_dir)):
        if not name.endswith(".json") or name == "manifest.json":
            continue
        path = os.path.join(out_dir, name)
        try:
            with open(path, encoding="utf-8") as fh:
                d = json.load(fh)
            frames = d.get("frames") or []
            tid = d.get("term_id") or name[:-5]
            v = vm.get(tid, {})
            items.append({
                "term_id": tid,
                "zh": v.get("zh", ""),
                "named": tid in vm,
                "gloss": v.get("gloss") or d.get("gloss") or "",
                "file": name,
                "frames": len(frames),
                "fps": d.get("fps", 15),
            })
        except Exception as exc:                              # 坏文件不该让整份清单失败
            print(f"[WARN] 跳过 {name}：{exc}")
    manifest = {
        "generated_at": __import__("datetime").datetime.now().isoformat(timespec="seconds"),
        "count": len(items),
        "items": items,
    }
    dst = os.path.join(out_dir, "manifest.json")
    with open(dst, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=2)
    named = sum(1 for x in items if x["named"])
    print(f"[OK] 清单 {len(items)} 个动作（{named} 个有中文名）-> {dst}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--demo", action="store_true", help="生成合成演示数据")
    ap.add_argument("--samples", action="store_true", help="从 collect/samples 导出")
    ap.add_argument("--out", default=OUT_DIR)
    ap.add_argument("--no-smooth", action="store_true", help="不做平滑，导出原始关键点（调试用）")
    args = ap.parse_args()

    if args.demo:
        os.makedirs(args.out, exist_ok=True)
        for term_id, (fps, frames) in demo_words().items():
            payload = {"term_id": term_id, "gloss": term_id, "fps": fps, "frames": frames}
            dst = os.path.join(args.out, f"{term_id}.json")
            with open(dst, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
            print(f"[OK] {term_id}  {len(frames)} 帧  -> {dst}")
        print("注意：这是合成数据，只用于验证渲染，不是真实手语。")

    if args.samples:
        export_samples(os.path.join(SAMPLES, "index.csv"), args.out, smooth=not args.no_smooth)

    if args.demo or args.samples:
        write_manifest(args.out)


if __name__ == "__main__":
    main()
