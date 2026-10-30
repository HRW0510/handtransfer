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
BASE_POSE = {
    0: (0.50, 0.10),                       # 鼻
    1: (0.48, 0.09), 4: (0.52, 0.09),      # 眼
    7: (0.44, 0.11), 8: (0.56, 0.11),      # 耳
    9: (0.47, 0.13), 10: (0.53, 0.13),     # 嘴
    11: (0.35, 0.25), 12: (0.65, 0.25),    # 肩
    13: (0.32, 0.44), 14: (0.68, 0.44),    # 肘
    15: (0.32, 0.60), 16: (0.68, 0.60),    # 腕
    23: (0.42, 0.62), 24: (0.58, 0.62),    # 胯
    25: (0.42, 0.81), 26: (0.58, 0.81),    # 膝
    27: (0.42, 1.00), 28: (0.58, 1.00),    # 踝
}


def hand_points(wrist, angle_deg, spread_deg=52.0, length=0.15):
    """从腕点生成 21 个手部关键点（示意结构，不是解剖学的手）。"""
    pts = [(wrist[0], wrist[1])]                      # 0 = 腕（必须与姿态腕点重合）
    for f in range(5):
        a = math.radians(angle_deg + (f - 2) * (spread_deg / 4.0))
        for j in range(1, 5):
            r = length * (0.18 + 0.82 * j / 4.0)
            pts.append((wrist[0] + math.cos(a) * r, wrist[1] + math.sin(a) * r))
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
        wrist, angle = spec
        pts = hand_points(wrist, angle)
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
        elbow = (0.74, 0.34)
        wrist = (0.80 + 0.05 * math.sin(t * math.pi * 4), 0.20 + 0.02 * math.sin(t * math.pi * 4))
        frames.append(make_frame(
            {14: elbow, 16: wrist},
            right=(wrist, -70.0 + 25 * math.sin(t * math.pi * 4)),
        ))
    out["HELLO"] = (15, frames)

    # THANKS：双手从胸前一起往下压
    frames = []
    for i in range(20):
        t = i / 19.0
        y = 0.34 + 0.20 * t
        lw, rw = (0.46, y), (0.54, y)
        frames.append(make_frame(
            {13: (0.40, 0.44), 15: lw, 14: (0.60, 0.44), 16: rw},
            left=(lw, 250.0), right=(rw, -70.0),
        ))
    out["THANKS"] = (15, frames)

    # STOP：右手停在胸前，掌心朝外轻微抖
    frames = []
    for i in range(18):
        t = i / 17.0
        rw = (0.58, 0.42 + 0.01 * math.sin(t * math.pi * 2))
        frames.append(make_frame(
            {14: (0.66, 0.40), 16: rw},
            right=(rw, -80.0 + 6 * math.sin(t * math.pi * 2)),
        ))
    out["STOP"] = (15, frames)

    return out


def read_npy(path):
    import numpy as np
    arr = np.load(path)
    if arr.ndim != 2 or arr.shape[1] != DIM:
        raise SystemExit(f"{path} 维度不对：{arr.shape}，应为 (帧数, {DIM})")
    return arr.astype(float).tolist()


def export_samples(index_csv, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    if not os.path.exists(index_csv):
        raise SystemExit(f"找不到 {index_csv}，先跑 capture.py 采几个词")
    groups = {}
    with open(index_csv, encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            groups.setdefault(row["term_id"], []).append(row)
    n = 0
    for term_id, rows in groups.items():
        rows.sort(key=lambda r: r.get("recorded_at", ""))
        row = rows[-1]
        rel = row["file"].replace("\\", "/")
        path = os.path.join(SAMPLES, rel) if not os.path.isabs(rel) else rel
        if not os.path.exists(path):
            path = os.path.join(REPO, rel)
        frames = read_npy(path)
        payload = {"term_id": term_id, "gloss": row.get("gloss", term_id), "fps": 15, "frames": frames}
        dst = os.path.join(out_dir, f"{term_id}.json")
        with open(dst, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
        n += 1
        print(f"[OK] {term_id}  {len(frames)} 帧  -> {dst}")
    print(f"共导出 {n} 个词")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--demo", action="store_true", help="生成合成演示数据")
    ap.add_argument("--samples", action="store_true", help="从 collect/samples 导出")
    ap.add_argument("--out", default=OUT_DIR)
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
        export_samples(os.path.join(SAMPLES, "index.csv"), args.out)


if __name__ == "__main__":
    main()
