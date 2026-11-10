#!/usr/bin/env python3
"""仓库结构与规则自检。

CI 每次 push / PR 都会跑；本地也能手动跑：

    python scripts/ci/check_structure.py

退出码 0 = 全过，1 = 有问题（每条会打印 ❌）。
只查"能自动判定的规矩"，查不了"代码写得好不好"。
"""
from __future__ import annotations

import csv
import pathlib
import re
import sys

# Windows 控制台默认 GBK，打印中文/符号会 UnicodeEncodeError
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

ROOT = pathlib.Path(__file__).resolve().parents[2]
ERRORS: list[str] = []
WARNINGS: list[str] = []

# 根目录下允许存在的隐藏目录（新增要给理由，否则下面会报错）
HIDDEN_ALLOWED = {".git", ".github", ".vscode", ".tools", ".venv", ".venv-collect", ".tmp2", ".tmp_doc"}

REQUIRED_DIRS = [
    "whr-algorithm/speech",
    "whr-algorithm/server",
    "whr-algorithm/player",
    "whr-algorithm/collect",
    "cjj-course/terminal",
    "cjj-course/courses",
    "cjj-course/platform",
    "clj-pm/plan",
    "clj-pm/meetings",
    "clj-pm/risks",
    "lxx-review/prd",
    "lxx-review/review",
    "cxh-application/proposal",
    "cxh-application/evidence-log",
    "contracts",
    "data/scenarios",
    "docs",
    "scripts",
]

REQUIRED_FILES = [
    "README.md",
    "CONTRIBUTING.md",
    "CODEOWNERS",
    "docs/团队规则.md",
    "docs/决策记录.md",
    "contracts/README.md",
    ".github/workflows/ci.yml",
]

PERSON_DIRS = [
    "whr-algorithm",
    "cjj-course",
    "clj-pm",
    "lxx-review",
    "cxh-application",
]

# 这些不该进仓库（.gitignore 挡不住"硬 add"）
FORBIDDEN_SUFFIXES = {".onnx", ".pt", ".pth", ".bin", ".mp4", ".mov", ".wav", ".env"}
MAX_FILE_MB = 5


def err(msg: str) -> None:
    ERRORS.append(msg)


def warn(msg: str) -> None:
    WARNINGS.append(msg)


def check_required() -> None:
    for d in REQUIRED_DIRS:
        if not (ROOT / d).is_dir():
            err(f"缺少目录：{d}/")
    for f in REQUIRED_FILES:
        if not (ROOT / f).is_file():
            err(f"缺少文件：{f}")


def check_people_readme() -> None:
    for p in PERSON_DIRS:
        readme = ROOT / p / "README.md"
        if not readme.is_file():
            err(f"{p}/ 缺 README.md（每个文件夹必须写清谁负责、做什么）")


def check_codeowners() -> None:
    f = ROOT / "CODEOWNERS"
    if not f.is_file():
        return
    text = f.read_text(encoding="utf-8")
    if "REPLACE-OWNER" in text:
        err("CODEOWNERS 里还有 REPLACE-OWNER 占位符，换成真实 GitHub 用户名")
    if not text.rstrip().endswith("@HRW0510"):
        warn("CODEOWNERS 最后一行应该兜底到 * @HRW0510")
    for p in PERSON_DIRS:
        if f"/{p}/" not in text:
            err(f"CODEOWNERS 没给 /{p}/ 指定 owner")


def check_scenarios() -> None:
    base = ROOT / "data" / "scenarios"
    if not base.is_dir():
        return
    for scen in sorted(x for x in base.iterdir() if x.is_dir()):
        vocab = scen / "vocab.csv"
        if not vocab.is_file():
            warn(f"场景 {scen.name} 没有 vocab.csv")
            continue
        try:
            with vocab.open(encoding="utf-8-sig", newline="") as fh:
                rows = list(csv.reader(fh))
        except UnicodeDecodeError:
            err(f"{vocab.relative_to(ROOT)} 不是 UTF-8（Excel 另存会变 GBK）")
            continue
        if not rows:
            err(f"{vocab.relative_to(ROOT)} 是空文件")
            continue
        header = [c.strip() for c in rows[0]]
        missing = {"term_id", "zh", "gloss", "pinyin", "review_status", "source"} - set(header)
        if missing:
            err(f"{vocab.relative_to(ROOT)} 表头缺列：{' '.join(sorted(missing))}"
                "（权威格式见 data/scenarios/README.md）")
            continue
        gi = header.index("gloss")
        ri = header.index("review_status")
        vi = header.index("variant_of") if "variant_of" in header else -1
        ti = header.index("term_id") if "term_id" in header else -1
        bad, bad_review, bad_variant = [], [], []
        term_ids = set()
        for row in rows[1:]:
            if ti >= 0 and len(row) > ti and row[ti].strip():
                term_ids.add(row[ti].strip())
        for row in rows[1:]:
            if len(row) <= gi:
                continue
            g = row[gi].strip()
            # gloss 允许为空：表示"收了词，但没有可靠打法"，服务端会降级成字幕
            if g and not re.fullmatch(r"[A-Z][A-Z0-9_]*", g):
                bad.append(g)
            if len(row) > ri:
                lv = row[ri].strip().upper()
                if lv not in {"L0", "L1", "L2", "L3"}:
                    bad_review.append(lv or "(空)")
            else:
                bad_review.append("(空)")
            if vi >= 0 and len(row) > vi:
                ref = row[vi].strip()
                # 变体必须指向同词表里真实存在的 term_id，且不能指向自己
                if ref and (ref not in term_ids or ref == row[ti].strip()):
                    bad_variant.append(ref)
        if bad:
            err(f"{vocab.relative_to(ROOT)} 的 gloss 必须是大写 ASCII 概念标签或留空，"
                f"不像标签的有：{', '.join(bad[:5])}（拼音请放 pinyin 列）")
        if bad_review:
            err(f"{vocab.relative_to(ROOT)} 的 review_status 只能是 L0/L1/L2/L3，"
                f"有问题的：{', '.join(bad_review[:5])}")
        if bad_variant:
            err(f"{vocab.relative_to(ROOT)} 的 variant_of 必须指向同词表里存在的"
                f"其他 term_id，有问题的：{', '.join(bad_variant[:5])}")
        if len(rows) - 1 < 20:
            warn(f"{vocab.relative_to(ROOT)} 词条偏少（{len(rows) - 1} 条）")

        scripts_dir = scen / "task-scripts"
        scripts = sorted(scripts_dir.glob("*.md")) if scripts_dir.is_dir() else []
        if not scripts:
            err(f"场景 {scen.name} 没有任务脚本（task-scripts/*.md）——"
                "下游状态机没法接，等同于场景不存在")
        elif len(scripts) < 3:
            warn(f"场景 {scen.name} 只有 {len(scripts)} 个任务脚本（目标 15–20）")


def _tracked_files() -> list[pathlib.Path]:
    """只查 git 跟踪的文件；没有 git（比如解压的副本）就退回全盘扫描。"""
    import subprocess

    try:
        out = subprocess.run(
            ["git", "ls-files", "-z"],
            cwd=ROOT,
            capture_output=True,
            check=True,
        ).stdout
    except (OSError, subprocess.CalledProcessError):
        return [p for p in ROOT.rglob("*") if p.is_file()]

    files = []
    for raw in out.split(b"\0"):
        if not raw:
            continue
        files.append(ROOT / raw.decode("utf-8"))
    return files


def check_big_and_forbidden() -> None:
    for path in _tracked_files():
        if not path.exists():
            continue
        rel = path.relative_to(ROOT)
        if path.suffix.lower() in FORBIDDEN_SUFFIXES or path.name == ".env":
            err(f"不该进仓库的文件：{rel}")
        if path.stat().st_size > MAX_FILE_MB * 1024 * 1024:
            err(f"文件超过 {MAX_FILE_MB}MB：{rel}（{path.stat().st_size / 1024 / 1024:.1f}MB）")


def check_hidden() -> None:
    """根目录下出现没登记的隐藏目录，通常是谁把本地垃圾提交上来了。"""
    for p in ROOT.iterdir():
        if p.is_dir() and p.name.startswith(".") and p.name not in HIDDEN_ALLOWED:
            err(f"根目录有未登记的隐藏目录：{p.name}/（确需保留就加进 HIDDEN_ALLOWED 并写理由）")


def check_requirements_ascii() -> None:
    """requirements*.txt 必须纯 ASCII。

    pip 解析依赖文件时用**系统编码**（中文 Windows 是 cp936），
    写中文注释会在 parse 阶段就 UnicodeDecodeError，连下载都开始不了。
    """
    for path in _tracked_files():
        if not path.name.startswith("requirements") or path.suffix.lower() != ".txt":
            continue
        if not path.exists():
            continue
        data = path.read_bytes()
        bad = [(i, b) for i, b in enumerate(data) if b >= 0x80]
        if not bad:
            continue
        pos, byte = bad[0]
        line_no = data[:pos].count(b"\n") + 1
        rel = path.relative_to(ROOT)
        err(f"{rel} 必须纯 ASCII：第 {line_no} 行有非 ASCII 字节 0x{byte:02x}"
            "（pip 按 cp936 解析，中文会让它 UnicodeDecodeError；中文说明写到 README 里）")


def check_ascii_paths() -> None:
    """`docs/` 与 `data/` 之外的路径，目录名必须是 ASCII。

    mediapipe 的 C++ 层按系统代码页（cp936）解析路径，目录带中文就报
    FileNotFoundError（文件其实在）。同类坑还有 CMake / FFmpeg / 部分 CI 缓存。
    """
    for path in _tracked_files():
        rel = path.relative_to(ROOT)
        posix = rel.as_posix()
        if posix.startswith("docs/") or posix.startswith("data/"):
            continue
        for part in rel.parts[:-1]:
            if any(ord(ch) > 127 for ch in part):
                err(f"目录名必须是 ASCII：{posix}（非 ASCII 目录 {part}/ 会让 "
                    "mediapipe 等 C++ 工具找不到文件；人名用拼音首字母）")
                break


def main() -> int:
    check_required()
    check_people_readme()
    check_codeowners()
    check_hidden()
    check_scenarios()
    check_big_and_forbidden()
    check_requirements_ascii()
    check_ascii_paths()

    for w in WARNINGS:
        print(f"[WARN] {w}")
    for e in ERRORS:
        print(f"[FAIL] {e}")

    if ERRORS:
        print(f"\n共 {len(ERRORS)} 个问题，{len(WARNINGS)} 个提醒。")
        return 1
    print(f"[OK] 结构自检通过（{len(WARNINGS)} 个提醒）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
