"""把**录好的视频**转成骨架样本（.npy），供 export_skeleton.py 导出成动画。

为什么需要它：capture.py 是"对着摄像头现场录"，存的是关键点；
但如果你用手机先把动作录成 mp4，就得有个东西把视频里的手"读"出来。

用法（在 D:\\handtransfer 下）：

    # 1) 单个视频（--term 指定它对应哪个词）
    .\\.venv\\Scripts\\python.exe .\\whr-algorithm\\collect\\video_to_npy.py `
        --video D:\\videos\\C001.mp4 --term C001

    # 2) 整个文件夹（文件名就是 term_id，如 C001.mp4、C002.MOV）
    .\\.venv\\Scripts\\python.exe .\\whr-algorithm\\collect\\video_to_npy.py --dir D:\\videos

    # 3) 掐头去尾（避免"准备动作"和"收手"混进去）
    ... --dir D:\\videos --trim-head 0.3 --trim-tail 0.4

    # 4) 只看看能不能识别，不写文件
    ... --dir D:\\videos --dry-run

设计上的三个选择：
    1. 只存关键点，**不保存视频本身**（跟 capture.py 一致，隐私红线）
    2. 抽到的人体丢帧（整帧没姿态也没手）会被跳过，不算进样本
    3. 保存前同样做肩宽归一化，站远站近都能用
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from capture import count_samples, load_vocab, save_sample  # noqa: E402
from skeleton import normalize_seq, to_vector  # noqa: E402

VIDEO_EXTS = {".mp4", ".mov", ".avi", ".mkv", ".m4v"}


def process_video(
    path: Path,
    row: dict[str, str],
    samples_dir: Path,
    trim_head: float,
    trim_tail: float,
    max_seconds: float | None,
    dry_run: bool,
    save_seconds: float,
) -> tuple[int, int]:
    """返回 (总帧数, 有效帧数)。"""
    import cv2
    import mediapipe as mp

    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        print(f"[ERR] 打不开 {path.name}（格式不支持？换 mp4 试试）")
        return 0, 0

    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    print(f"\n=== {path.name} ===")
    print(f"    帧数 {total}，fps {fps:.1f}，时长 {total / fps:.1f} 秒")

    head = int(trim_head * fps)
    tail = int(trim_tail * fps)
    hard_limit = int(max_seconds * fps) if max_seconds else None

    if not hasattr(mp, "solutions"):
        cap.release()
        sys.exit(
            "[ERR] mediapipe 版本没有 solutions API。\n"
            "      修：.\\.venv\\Scripts\\python.exe -m pip install \"mediapipe==0.10.21\""
        )

    holistic = mp.solutions.holistic.Holistic(
        model_complexity=0, min_detection_confidence=0.5, min_tracking_confidence=0.5
    )

    frames: list[np.ndarray] = []
    i = 0
    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                break
            i += 1
            if i <= head:
                continue
            if hard_limit and len(frames) >= hard_limit:
                break
            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            res = holistic.process(rgb)
            vec = to_vector(res)
            if not np.any(vec):
                continue  # 这帧没人，跳过
            frames.append(vec)
    finally:
        cap.release()
        holistic.close()

    # 掐尾
    if tail and len(frames) > tail + 10:
        frames = frames[:-tail]

    total_read = i
    if len(frames) < 10:
        print(f"[ERR] 只有 {len(frames)} 帧有效画面（读了 {total_read} 帧），太少。")
        print("      检查：人是否在画面里？光线够不够？视频是不是竖屏裁掉了上半身？")
        return total_read, len(frames)

    print(f"    有效帧 {len(frames)}（丢弃 {total_read - len(frames)} 帧无人）")

    if dry_run:
        print("    --dry-run，不写文件")
        return total_read, len(frames)

    seq = normalize_seq(np.stack(frames))
    secs = save_seconds if save_seconds > 0 else len(frames) / fps
    out = save_sample(samples_dir, row, seq, secs)
    n = count_samples(samples_dir, row["term_id"])
    print(f"[OK] {row['term_id']} {row['zh']} → {out.name}（该词共 {n} 条）")
    return total_read, len(frames)


def main() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    ap = argparse.ArgumentParser(description="视频 → 骨架样本（.npy）")
    ap.add_argument("--video", help="单个视频文件")
    ap.add_argument("--dir", help="视频文件夹（文件名=term_id，如 C001.mp4）")
    ap.add_argument("--term", help="--video 时必填：对应哪个词条，如 C001")
    ap.add_argument("--vocab", default=None, help="词表 csv（默认 course 场景）")
    ap.add_argument("--samples-dir", default=None, help="样本输出目录（默认 collect/samples）")
    ap.add_argument("--trim-head", type=float, default=0.0, help="掐掉开头几秒")
    ap.add_argument("--trim-tail", type=float, default=0.0, help="掐掉结尾几秒")
    ap.add_argument("--max-seconds", type=float, default=0.0, help="最多取几秒")
    ap.add_argument("--seconds", type=float, default=0.0, help="记到 index.csv 的时长（默认按帧算）")
    ap.add_argument("--dry-run", action="store_true", help="只识别不保存")
    args = ap.parse_args()

    if not args.video and not args.dir:
        ap.error("要么 --video，要么 --dir")

    from capture import DEFAULT_SAMPLES, VOCAB

    vocab = load_vocab(Path(args.vocab) if args.vocab else VOCAB)
    by_id = {r["term_id"]: r for r in vocab}
    samples_dir = Path(args.samples_dir) if args.samples_dir else DEFAULT_SAMPLES

    targets: list[tuple[Path, dict[str, str]]] = []
    if args.video:
        if not args.term:
            ap.error("--video 必须配 --term（如 --term C001）")
        if args.term not in by_id:
            sys.exit(f"[ERR] 词表里没有 {args.term}；现有：{', '.join(list(by_id)[:10])} ...")
        targets.append((Path(args.video), by_id[args.term]))
    else:
        d = Path(args.dir)
        if not d.is_dir():
            sys.exit(f"[ERR] 不是文件夹：{d}")
        for f in sorted(d.iterdir()):
            if f.suffix.lower() not in VIDEO_EXTS:
                continue
            tid = f.stem.upper()
            if tid not in by_id:
                print(f"[SKIP] {f.name}：词表里没有 {tid}")
                continue
            targets.append((f, by_id[tid]))

    if not targets:
        sys.exit("[ERR] 没有可处理的视频（文件名要是 C001.mp4 这种词条号）")

    print(f"待处理 {len(targets)} 个视频 → {samples_dir}")
    ok = 0
    for path, row in targets:
        t, v = process_video(path, row, samples_dir, args.trim_head, args.trim_tail,
                             args.max_seconds or None, args.dry_run, args.seconds)
        if v >= 10:
            ok += 1

    print(f"\n完成：{ok}/{len(targets)} 个视频转成功。")
    if not args.dry_run:
        print("下一步（导出成动画数据）：")
        print("  .\\.venv\\Scripts\\python.exe .\\whr-algorithm\\collect\\export_skeleton.py --samples")


if __name__ == "__main__":
    main()
