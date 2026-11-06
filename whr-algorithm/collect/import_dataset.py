"""从 NationalCSL-DP 数据集导入指定词，转成我们能播放的 .npy 样本。

数据集是"每个词一个文件夹、里面一串 256×256 的 JPEG 帧"，我们把它逐帧送进
MediaPipe，抽出和现场录制完全一样的 258 维关键点，再走 capture.py 同一套
save_sample / QC 流程，所以导出来的东西和真人当场录的没有任何区别。

典型用法（在仓库根目录）：

    .\\.venv\\Scripts\\python.exe .\\whr-algorithm\\collect\\import_dataset.py --words 辛苦,再见,对不起

第一次先跑 --dry-run，确认词都找得到再正式导。
"""

from __future__ import annotations

import argparse
import csv
import re
import sys
import zipfile
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from capture import grade, load_vocab, save_qc, save_sample  # noqa: E402
from skeleton import to_vector  # noqa: E402

DEFAULT_ROOT = Path(r"D:\datasets\NationalCSL-DP")


def load_gloss(root: Path) -> dict[str, str]:
    """中文词 -> 4 位 ID。词表里"辛苦1-2"这种带变体后缀的，按基础词也登记一份。"""
    path = root / "gloss.csv"
    if not path.exists():
        raise SystemExit(f"找不到词表：{path}")
    out: dict[str, str] = {}
    with path.open(encoding="utf-8", newline="") as fh:
        for row in csv.reader(fh):
            if len(row) < 3 or not re.fullmatch(r"\d{4}", row[0].strip()):
                continue
            word_id = row[0].strip()
            zh = row[1].strip()
            if not zh:
                continue
            base = re.sub(r"\d+-\d+$", "", zh).strip()
            out.setdefault(base, word_id)
            out.setdefault(zh, word_id)
    return out


def list_frames(zf: zipfile.ZipFile, prefix: str) -> list[str]:
    names = [n for n in zf.namelist() if n.startswith(prefix) and n.lower().endswith((".jpg", ".jpeg", ".png"))]
    return sorted(names)


def import_word(zf, names, row, samples_dir, seconds, max_frames, holistic, cv2, mp):
    frames = []
    for name in names[:max_frames]:
        buf = np.frombuffer(zf.read(name), dtype=np.uint8)
        img = cv2.imdecode(buf, cv2.IMREAD_COLOR)
        if img is None:
            continue
        rgb = cv2.cvtColor(img, cv2.COLOR_BGR2RGB)
        res = holistic.process(rgb)
        frames.append(to_vector(res))
    if len(frames) < 10:
        return None, f"只抽到 {len(frames)} 帧"
    seq = np.stack(frames)
    path = save_sample(samples_dir, row, seq, seconds)
    qc = grade(frames)
    save_qc(samples_dir, path, qc)
    return (path, qc, len(frames)), None


def main() -> None:
    try:  # Windows 控制台默认 GBK，打不出 ✓/✗ 会直接崩
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    ap = argparse.ArgumentParser(description="从 NationalCSL-DP 导入词级样本")
    ap.add_argument("--root", type=Path, default=DEFAULT_ROOT, help="数据集根目录")
    ap.add_argument("--signer", default="01", help="手语者编号 01-10")
    ap.add_argument("--view", default="front", choices=["front", "left"], help="视角")
    ap.add_argument("--words", default="", help="要导入的中文词，逗号分隔；留空=词表里能对上的全部")
    ap.add_argument("--fps", type=float, default=15.0, help="按多少 fps 折算时长（数据集已抽帧，仅用于写 index）")
    ap.add_argument("--max-frames", type=int, default=200, help="每个词最多取多少帧")
    ap.add_argument("--dry-run", action="store_true", help="只报告能对上的词，不处理")
    args = ap.parse_args()

    root: Path = args.root
    gloss = load_gloss(root)
    vocab = load_vocab()
    by_zh = {r["zh"]: r for r in vocab}

    wanted = [w.strip() for w in args.words.split(",") if w.strip()] or [r["zh"] for r in vocab]

    plan: list[tuple[dict, str, str]] = []
    missing: list[str] = []
    for zh in wanted:
        row = by_zh.get(zh)
        if row is None:
            print(f"[WARN] 词表里没有「{zh}」，跳过")
            continue
        word_id = gloss.get(zh)
        if word_id is None:
            missing.append(zh)
            continue
        plan.append((row, word_id, zh))

    if missing:
        print(f"[WARN] 数据集里找不到：{'、'.join(missing)}")
    if not plan:
        raise SystemExit("没有可导入的词")

    zip_path = root / f"Pics_Participant_{args.signer}.zip"
    if not zip_path.exists():
        raise SystemExit(f"找不到 {zip_path}")
    samples_dir = HERE / "samples"

    print(f"数据集：{zip_path.name}  视角：{args.view}  计划导入 {len(plan)} 个词")
    if args.dry_run:
        with zipfile.ZipFile(zip_path) as zf:
            for row, word_id, zh in plan:
                prefix = f"Participant_{args.signer}/{args.view}/{word_id}/"
                n = len(list_frames(zf, prefix))
                print(f"  {row['term_id']} {zh:<4} id={word_id}  帧数={n}")
        return

    import cv2
    import mediapipe as mp

    ok = 0
    with zipfile.ZipFile(zip_path) as zf, mp.solutions.holistic.Holistic(
        static_image_mode=True, model_complexity=0, min_detection_confidence=0.4
    ) as holistic:
        for row, word_id, zh in plan:
            prefix = f"Participant_{args.signer}/{args.view}/{word_id}/"
            names = list_frames(zf, prefix)
            if not names:
                print(f"[WARN] {zh}（{word_id}）没有帧，跳过")
                continue
            seconds = len(names) / args.fps
            result, err = import_word(zf, names, row, samples_dir, seconds, args.max_frames, holistic, cv2, mp)
            if err:
                print(f"[WARN] {zh}（{word_id}）{err}")
                continue
            path, qc, n = result
            tag = {"green": "✓ 绿", "yellow": "! 黄", "red": "✗ 红"}[qc["level"]]
            print(f"[QC {tag}] {row['term_id']} {zh} ← {path.name}（{n} 帧，{seconds:.1f}s）")
            if qc["level"] != "green":
                print(f"     ⚠ {qc['notes']}")
            ok += 1

    print(f"完成：{ok}/{len(plan)} 个词已入库 -> {samples_dir}")
    print("下一步：export_skeleton.py --samples 生成播放用的 JSON")


if __name__ == "__main__":
    main()
