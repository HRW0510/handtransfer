"""export_skeleton.py —— 关键点序列导出（npy → JSON，或生成合成演示）

两个用途：
  1) --demo     不接摄像头也能看到动画效果（合成数据，仅用于验证渲染链路）
  2) --samples  把 collect/samples 里采集到的 .npy 转成播放器要的 JSON

输出目录：吴浩然-算法/player/samples/<term_id>.json
格式见 contracts/keypoints.md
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
REPO = os.path.dirname(os.path.dirname(HERE))          # 仓库根
SAMPLES = os.path.join(HERE, "samples")
OUT_DIR = os.path.join(os.path.dirname(HERE), "player", "samples")


# ---------- 合成骨架（只为演示渲染，不代表真实手语） ----------

BASE_POSE = {
    0: (0.500, 0.100), 11: (0.350, 0.250), 12: (0.650, 0.250),
    13: (0.320, 0.440), 14: (0.680, 0.440),
    15: (0.320, 0.600), 16: (0.680, 0.600),
    23: (0.420, 0.620), 24: (0.580, 0.620),
    25: (0.420, 0.810), 26: (0.580, 0.810),
    27: (0.420, 1.000), 28: (0.580, 1.000),
}


def hand_points(wrist, angle_deg, spread_deg=55.0, length=0.16):
    """从腕点生成一只手的 21 个关键点（严格说是示意，不是解剖学手）。"""
    pts = [wrist]
    for f in range(5):
        a = math.radians(angle_deg + (f - 2) * (spread_deg / 4.0))
        for j in range(1, 5):
            r = length * (0.18 + 0.82 * j / 4.0)
            pts.append((wrist[0] + math.cos(a) * r, wrist[1] + math.sin(a) * r))
    return pts  # 21 个


def make_frame(right_wrist, right_angle, left_wrist=None, left_angle=200.0):
    f = [0.0] * DIM
    for i in range(POSE_N):
        x, y = BASE_POSE.get(i, (0.5, 0.5))
        f[i * 4 + 0] = x
        f[i * 4 + 1] = y
        f[i * 4 + 2] = 0.0
        # 只给关键点打可见度，其余置 0（不画）
        f[i * 4 + 3] = 1.0 if i in BASE_POSE else 0.0
    # 头部若干点补齐，让画面像个人
    for i, (dx, dy) in {1: (0.48, 0.09), 4: (0.52, 0.09), 7: (0.44, 0.11), 8: (0.56, 0.11)}.items():
        f[i * 4 + 0] = dx
        f[i * 4 + 1] = dy
        f[i * 4 + 3] = 1.0

    for h, (w, a) in enumerate(((left_wrist or (0.32, 0.60), left_angle), (right_wrist, right_angle))):
        pts = hand_points(w, a)
        base = POSE_LEN + h * HAND_LEN
        for i, (x, y) in enumerate(pts):
            f[base + i * 3 + 0] = x
            f[base + i * 3 + 1] = y
            f[base + i * 3 + 2] = 0.0
    return f


def demo_words():
    """三组合成动作：挥手 / 双手下压 / 手停在胸前。"""
    out = {}

    frames = []
    for i in range(24):
        t = i / 23.0
        x = 0.72 + 0.06 * math.sin(t * math.pi * 3)
        y = 0.34 + 0.02 * math.sin(t * math.pi * 3)
        frames.append(make_frame((x, y), -60.0 - 15 * math.sin(t * math.pi * 3)))
    out["HELLO"] = (15, frames)

    frames = []
    for i in range(20):
        t = i / 19.0
        y = 0.36 + 0.18 * t
        frames.append(make_frame((0.62, y), -70.0 + 20 * t, left_wrist=(0.38, y), left_angle=250.0 - 20 * t))
    out["THANKS"] = (15, frames)

    frames = []
    for i in range(18):
        t = i / 17.0
        frames.append(make_frame((0.55, 0.45), -50.0 + 6 * math.sin(t * math.pi * 2), left_wrist=(0.45, 0.45), left_angle=230.0))
    out["STOP"] = (15, frames)

    return out


# ---------- 真实采集 ----------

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
        row = rows[-1]  # 取最新一条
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
        print(f"[OK] {term_id}  {len(frames)} 帧  → {dst}")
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
            print(f"[OK] {term_id}  {len(frames)} 帧  → {dst}")
        print("注意：这是合成数据，只用于验证渲染，不是真实手语。")

    if args.samples:
        export_samples(os.path.join(SAMPLES, "index.csv"), args.out)


if __name__ == "__main__":
    main()
