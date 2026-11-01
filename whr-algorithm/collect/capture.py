"""采集脚本：摄像头 → 骨架关键点 → 存成 .npy 样本。

用法（在 D:\\handtransfer 下）：

    # 先装依赖（只需一次）
    .\\.venv\\Scripts\\python.exe -m pip install -r .\\whr-algorithm\\collect\\requirements.txt

    # 看词表和每个词已采多少条
    .\\.venv\\Scripts\\python.exe .\\whr-algorithm\\collect\\capture.py --list

    # 从第 1 个词开始，逐个录
    .\\.venv\\Scripts\\python.exe .\\whr-algorithm\\collect\\capture.py --word C001

按键：
    空格   录一条（1 秒倒计时，然后录 --seconds 秒）
    n / p  下一个 / 上一个词
    1-9    跳到第 1~9 个词
    q      退出

设计上的三个选择：
    1. 只存关键点、不存视频（隐私红线；一条样本约 15KB）
    2. 保存前做归一化（平移到两肩中点、按肩宽缩放），站远站近都能用
    3. 窗口里只显示英文 gloss —— OpenCV 的 putText 画不了中文，硬画会变成方块
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from skeleton import VEC_DIM, to_vector  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
VOCAB = ROOT / "data" / "scenarios" / "course" / "vocab.csv"
DEFAULT_SAMPLES = Path(__file__).resolve().parent / "samples"
TARGET_PER_WORD = 3  # 每个词先录 3 条；扩词表时改这里，--list 的提示会跟着变


def load_vocab(vocab_path: Path = VOCAB) -> list[dict[str, str]]:
    if not vocab_path.exists():
        sys.exit(f"[ERR] 找不到词表：{vocab_path}")
    with vocab_path.open("r", encoding="utf-8-sig", newline="") as f:
        rows = [r for r in csv.DictReader(f) if r.get("term_id")]
    if not rows:
        sys.exit(f"[ERR] 词表是空的：{vocab_path}")
    return rows


def count_samples(samples_dir: Path, term_id: str) -> int:
    d = samples_dir / term_id
    return len(list(d.glob("*.npy"))) if d.exists() else 0


def print_list(vocab: list[dict[str, str]], samples_dir: Path) -> None:
    total = 0
    for i, row in enumerate(vocab, 1):
        n = count_samples(samples_dir, row["term_id"])
        total += n
        flag = "" if n >= TARGET_PER_WORD else ("  <- 还差 %d 条" % (TARGET_PER_WORD - n))
        print(f"{i:>3}. {row['term_id']}  {row['zh']:<6} {row['gloss']:<14} {n:>3} 条{flag}")
    print(f"\n合计 {total} 条；目标 {len(vocab)} 词 × {TARGET_PER_WORD} 条 = {len(vocab) * TARGET_PER_WORD} 条")


def ask_consent(samples_dir: Path, auto_yes: bool) -> None:
    marker = samples_dir / ".consent"
    if marker.exists() or auto_yes:
        return
    print(
        "\n=== 采集前请读这段 ===\n"
        "本脚本会打开摄像头，但**只保存骨架关键点（258 个数），不保存画面、不保存视频**。\n"
        "原始画面只存在于内存里，脚本退出即消失。\n"
        "采集到的骨架会用于训练本项目的识别模型；如果你不愿意，按 Ctrl+C 退出即可。\n"
    )
    try:
        answer = input("同意并继续？输入 yes 回车：").strip().lower()
    except (EOFError, KeyboardInterrupt):
        sys.exit("\n已取消。")
    if answer != "yes":
        sys.exit("已取消（没有输入 yes）。")
    samples_dir.mkdir(parents=True, exist_ok=True)
    marker.write_text(dt.datetime.now().isoformat(timespec="seconds"), encoding="utf-8")


def save_sample(samples_dir: Path, row: dict[str, str], seq: np.ndarray, seconds: float) -> Path:
    out_dir = samples_dir / row["term_id"]
    out_dir.mkdir(parents=True, exist_ok=True)
    ts = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    n = len(list(out_dir.glob("*.npy"))) + 1
    path = out_dir / f"{row['term_id']}-{ts}-{n:02d}.npy"
    np.save(path, seq.astype(np.float32))   # 存原始坐标，归一化留到导出时按整段做

    index = samples_dir / "index.csv"
    new_file = not index.exists()
    with index.open("a", encoding="utf-8", newline="") as f:
        w = csv.writer(f)
        if new_file:
            w.writerow(["term_id", "gloss", "file", "frames", "seconds", "created_at", "fmt"])
        w.writerow([row["term_id"], row["gloss"], str(path.relative_to(samples_dir)),
                    len(seq), f"{seconds:.2f}", dt.datetime.now().isoformat(timespec="seconds"), "raw"])
    return path


def grade(frames: list[np.ndarray]) -> dict:
    """录完之后的"体检"：人进画面了吗、两只手都看见了吗、距离合不合适、动了没有。

    这些指标都是从关键点算的，不需要看画面——所以照样不存视频。
    """
    arr = np.stack(frames)                       # (T, 258)
    vis = arr[:, 3:132:4]                        # 33 个姿态点的可见度
    pose_ok = float((vis[:, 0:23] > 0.5).any(axis=1).mean())

    hand_l = np.abs(arr[:, 132:195]).sum(axis=1) > 0
    hand_r = np.abs(arr[:, 195:258]).sum(axis=1) > 0
    both = float((hand_l & hand_r).mean())

    sh_y = float(np.median(arr[:, 11 * 4 + 1]))
    hip_y = float(np.median(arr[:, 23 * 4 + 1]))
    body = abs(hip_y - sh_y)                     # 肩到胯占画面的比例，粗略当"人的大小"

    w = np.stack([arr[:, 15 * 4:15 * 4 + 2], arr[:, 16 * 4:16 * 4 + 2]], axis=1)   # 两只手腕
    motion = float(np.max(np.linalg.norm(w - w[0:1], axis=2)))

    notes = []
    level = "green"
    if pose_ok < 0.85:
        level = "red"; notes.append("人没稳定进画面（或一直被挡）")
    if both < 0.6:
        level = "red"; notes.append("有一只手大半时间没认出来（出画/被身体挡住）")
    if level != "red":
        if body < 0.15:
            level = "yellow"; notes.append("人太远，上半身只占画面 15% 以下")
        elif body > 0.55:
            level = "yellow"; notes.append("人太近，肩膀都快出画了")
        if motion < 0.03:
            level = "yellow"; notes.append("几乎没动——是不是没做完整动作？")
    if level == "green":
        notes.append("可以")

    return {"level": level, "pose_ok": pose_ok, "both": both, "body": body,
            "motion": motion, "notes": "；".join(notes)}


def save_qc(samples_dir: Path, path: Path, qc: dict) -> None:
    f = samples_dir / "qc.csv"
    new = not f.exists()
    with f.open("a", encoding="utf-8", newline="") as fh:
        w = csv.writer(fh)
        if new:
            w.writerow(["file", "level", "pose_ok", "both_hands", "body", "motion", "notes", "at"])
        w.writerow([str(path.relative_to(samples_dir)), qc["level"], f"{qc['pose_ok']:.2f}",
                    f"{qc['both']:.2f}", f"{qc['body']:.2f}", f"{qc['motion']:.2f}",
                    qc["notes"], dt.datetime.now().isoformat(timespec="seconds")])


def main() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

    ap = argparse.ArgumentParser(description="摄像头采集手语骨架样本")
    ap.add_argument("--word", default=None, help="起始词条 term_id，如 C001")
    ap.add_argument("--camera", type=int, default=0, help="摄像头编号，默认 0")
    ap.add_argument("--seconds", type=float, default=3.0, help="每条录多久，默认 3 秒")
    ap.add_argument("--samples-dir", default=str(DEFAULT_SAMPLES), help="样本输出目录")
    ap.add_argument("--vocab", default=str(VOCAB), help="词表 csv 路径，默认 course 场景")
    ap.add_argument("--list", action="store_true", help="只列出词表和已采数量")
    ap.add_argument("--yes", action="store_true", help="跳过同意提示（自己用）")
    args = ap.parse_args()

    samples_dir = Path(args.samples_dir)
    vocab = load_vocab(Path(args.vocab))

    if args.list:
        print_list(vocab, samples_dir)
        return

    idx = 0
    if args.word:
        ids = [r["term_id"] for r in vocab]
        if args.word not in ids:
            sys.exit(f"[ERR] 词表里没有 {args.word}，用 --list 看可用编号")
        idx = ids.index(args.word)

    ask_consent(samples_dir, args.yes)

    try:
        import cv2
        import mediapipe as mp
    except ImportError as e:
        sys.exit(
            f"[ERR] 缺依赖：{e}\n"
            "     装一次：.\\\\.venv\\\\Scripts\\\\python.exe -m pip install -r .\\\\whr-algorithm\\\\collect\\\\requirements.txt"
        )

    from skeleton import draw

    cap = cv2.VideoCapture(args.camera, cv2.CAP_DSHOW)
    if not cap.isOpened():
        sys.exit(f"[ERR] 打不开摄像头 {args.camera}。别的程序占用了？试试 --camera 1")
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, 1280)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 720)

    state = "idle"          # idle | countdown | recording
    t_state = 0.0
    frames: list[np.ndarray] = []
    pose_miss_frames = 0
    last_qc = None
    qc_at = 0.0
    fps_t, fps_n, fps = time.monotonic(), 0, 0.0

    if not hasattr(mp, "solutions"):
        sys.exit(
            "[ERR] 这个 mediapipe 版本没有旧版 solutions API（0.10.3x 已移除）。\n"
            f"      当前版本：{getattr(mp, '__version__', '?')}\n"
            "      修法（一条命令）：\n"
            "      .\\whr-algorithm\\speech\\.venv\\Scripts\\python.exe -m pip install \"mediapipe==0.10.21\"\n"
        )

    holistic = mp.solutions.holistic.Holistic(
        model_complexity=0,
        min_detection_confidence=0.5,
        min_tracking_confidence=0.5,
    )

    print(f"\n词表 {len(vocab)} 个；样本目录 {samples_dir}")
    print("按 [空格] 开始录，[n]/[p] 换词，[q] 退出。窗口要选中才有键盘焦点。\n")

    try:
        while True:
            ok, frame = cap.read()
            if not ok:
                print("[WARN] 读不到画面，1 秒后重试")
                time.sleep(1)
                continue

            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            res = holistic.process(rgb)
            frame = draw(frame, res)
            vec = to_vector(res)

            has_pose = bool(np.any(vec[0:132]))
            has_hand = bool(np.any(vec[132:]))
            if not has_pose and not has_hand:
                pose_miss_frames += 1
            else:
                pose_miss_frames = 0

            now = time.monotonic()
            if state == "countdown" and now - t_state > 0.9:
                state, t_state, frames = "recording", now, []
            elif state == "recording":
                frames.append(vec)
                if now - t_state >= args.seconds:
                    row = vocab[idx]
                    if len(frames) < 10:
                        print(f"[WARN] {row['term_id']} 只收到 {len(frames)} 帧，丢弃")
                    else:
                        p = save_sample(samples_dir, row, np.stack(frames), args.seconds)
                        qc = grade(frames)
                        save_qc(samples_dir, p, qc)
                        n = count_samples(samples_dir, row["term_id"])
                        tag = {"green": "✓ 绿", "yellow": "! 黄", "red": "✗ 红"}[qc["level"]]
                        print(f"[QC {tag}] {row['term_id']} {row['zh']} → {p.name}  ({len(frames)} 帧，该词共 {n} 条)")
                        print(f"     可见度 {qc['pose_ok']*100:.0f}%  双手 {qc['both']*100:.0f}%  "
                              f"上身占画面 {qc['body']*100:.0f}%  动作幅度 {qc['motion']:.2f}")
                        if qc["level"] != "green":
                            print(f"     ⚠ {qc['notes']}")
                        last_qc = qc
                        qc_at = now
                    state = "idle"

            # ---- 画面上的字（OpenCV 画不了中文，用 gloss）----
            row = vocab[idx]
            h, w = frame.shape[:2]
            cv2.rectangle(frame, (0, 0), (w, 74), (20, 20, 20), -1)
            cv2.putText(frame, f"[{idx + 1}/{len(vocab)}] {row['term_id']}  {row['gloss']}",
                        (12, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 255, 120), 2)
            cv2.putText(frame, f"saved: {count_samples(samples_dir, row['term_id'])}   fps {fps:.0f}",
                        (12, 60), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (200, 200, 200), 1)

            if state == "countdown":
                left = max(0.0, 1.0 - (now - t_state))
                cv2.putText(frame, f"{left:.1f}", (w // 2 - 30, h // 2), cv2.FONT_HERSHEY_SIMPLEX, 3.2, (0, 200, 255), 6)
            elif state == "recording":
                cv2.circle(frame, (w - 30, 30), 12, (0, 0, 255), -1)
                cv2.putText(frame, f"REC {now - t_state:.1f}/{args.seconds:.0f}", (w - 200, 68),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 255), 2)
            elif pose_miss_frames > 10:
                cv2.putText(frame, "NO PERSON - step into frame", (12, h - 20),
                            cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 0, 255), 2)

            # 录完 3 秒内把体检结果压在画面底部（OpenCV 写不了中文，这里只用英文+颜色）
            if last_qc and now - qc_at < 3.0:
                color = {"green": (80, 220, 80), "yellow": (60, 200, 255), "red": (80, 80, 255)}[last_qc["level"]]
                cv2.rectangle(frame, (0, h - 56), (w, h), (18, 18, 18), -1)
                cv2.putText(frame, f"QC {last_qc['level'].upper()}  pose {last_qc['pose_ok']*100:.0f}%  "
                                   f"hands {last_qc['both']*100:.0f}%  body {last_qc['body']*100:.0f}%  "
                                   f"move {last_qc['motion']:.2f}",
                            (12, h - 20), cv2.FONT_HERSHEY_SIMPLEX, 0.6, color, 2)

            fps_n += 1
            if now - fps_t >= 1.0:
                fps, fps_n, fps_t = fps_n / (now - fps_t), 0, now

            cv2.imshow("capture - SPACE to record", frame)
            k = cv2.waitKey(1) & 0xFF
            if k == ord("q"):
                break
            if k == ord("n"):
                idx = (idx + 1) % len(vocab)
                print(f"→ {vocab[idx]['term_id']} {vocab[idx]['zh']}")
            elif k == ord("p"):
                idx = (idx - 1) % len(vocab)
                print(f"→ {vocab[idx]['term_id']} {vocab[idx]['zh']}")
            elif ord("1") <= k <= ord("9"):
                idx = min(k - ord("1"), len(vocab) - 1)
                print(f"→ {vocab[idx]['term_id']} {vocab[idx]['zh']}")
            elif k == ord(" ") and state == "idle":
                state, t_state = "countdown", now
                print(f"录 {vocab[idx]['term_id']} {vocab[idx]['zh']} ...")
    finally:
        cap.release()
        cv2.destroyAllWindows()
        holistic.close()

    print("\n结束。检查一下：")
    print(f"  .\\\\.venv\\\\Scripts\\\\python.exe .\\\\whr-algorithm\\\\collect\\\\capture.py --list")


if __name__ == "__main__":
    main()
