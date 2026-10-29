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
import sys

# Windows 控制台默认 GBK，打印中文/符号会 UnicodeEncodeError
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

ROOT = pathlib.Path(__file__).resolve().parents[2]
ERRORS: list[str] = []
WARNINGS: list[str] = []

# 根目录下允许存在的隐藏目录
HIDDEN_ALLOWED = {".github", ".vscode", ".gitignore", ".gitattributes", ".editorconfig"}

REQUIRED_DIRS = [
    "吴浩然-算法/speech",
    "吴浩然-算法/recognition",
    "吴浩然-算法/server",
    "吴浩然-算法/card",
    "吴浩然-算法/collect",
    "进杰-课程系统/terminal",
    "进杰-课程系统/courses",
    "进杰-课程系统/platform",
    "礼靖-项目管理/plan",
    "礼靖-项目管理/meetings",
    "礼靖-项目管理/risks",
    "晓雪-产品审核/prd",
    "晓雪-产品审核/review",
    "小慧-申报材料/申报书",
    "小慧-申报材料/证据台账",
    "contracts",
    "data/scenarios",
    "docs",
    "scripts",
    "hardware",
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
    "吴浩然-算法",
    "进杰-课程系统",
    "礼靖-项目管理",
    "晓雪-产品审核",
    "小慧-申报材料",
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
        if not rows or "term_id" not in rows[0]:
            err(f"{vocab.relative_to(ROOT)} 表头缺 term_id 列")
        elif len(rows) < 3:
            warn(f"{vocab.relative_to(ROOT)} 词条太少（{len(rows) - 1} 条）")
        scripts_dir = scen / "task-scripts"
        if not scripts_dir.is_dir() or not any(scripts_dir.glob("*.md")):
            warn(f"场景 {scen.name} 还没有任务脚本（task-scripts/*.md）")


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


def main() -> int:
    check_required()
    check_people_readme()
    check_codeowners()
    check_scenarios()
    check_big_and_forbidden()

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
