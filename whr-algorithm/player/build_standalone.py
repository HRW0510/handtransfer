"""把演示页打成单文件：双击即可看，不用起服务、不用装 Python。

用法（在仓库根目录）：
    .venv\\Scripts\\python.exe .\\whr-algorithm\\player\\build_standalone.py

产物：
    whr-algorithm/player/手语演示.html   ← 这一个文件发给谁都能双击打开
"""
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent
SAMPLES = HERE / "samples"
OUT = HERE / "手语演示.html"


def rnd(o, nd=4):
    """关键点保留 4 位小数够了（1 位小数就是画面的 1/10 肩宽），省一半体积。"""
    if isinstance(o, float):
        return round(o, nd)
    if isinstance(o, list):
        return [rnd(x, nd) for x in o]
    if isinstance(o, dict):
        return {k: rnd(v, nd) for k, v in o.items()}
    return o


def main() -> int:
    html = (HERE / "skeleton-demo.html").read_text(encoding="utf-8")
    player_js = (HERE / "skeleton-player.js").read_text(encoding="utf-8")

    manifest = json.loads((SAMPLES / "manifest.json").read_text(encoding="utf-8"))
    files = {}
    for item in manifest.get("items", []):
        fp = SAMPLES / item["file"]
        files[item["file"]] = rnd(json.loads(fp.read_text(encoding="utf-8")))

    payload = json.dumps({"manifest": manifest, "files": files}, ensure_ascii=False,
                         separators=(",", ":"))
    # 防止 JSON 里出现 </script> 把标签提前闭合
    payload = payload.replace("</", "<\\/")

    html = html.replace(
        '<script src="./skeleton-player.js"></script>',
        "<script>\n/* ---- skeleton-player.js 已内联 ---- */\n" + player_js + "\n</script>",
    )
    assert "window.__EMBEDDED__=" not in html
    html = html.replace(
        "<script>",
        '<script>window.__EMBEDDED__=' + payload + ";</script>\n<script>",
        1,
    )
    # 单文件版提示：不用再指着本地服务
    html = html.replace(
        "这里播的是关键点序列，不是真人视频。数据来自 collect/export_skeleton.py。",
        "这里播的是关键点序列，不是真人视频。单文件离线版：双击本文件即可，不需要启动服务。",
    )

    OUT.write_text(html, encoding="utf-8")
    size_kb = OUT.stat().st_size / 1024
    print(f"[OK] {OUT}")
    print(f"     内嵌 {len(files)} 个动作，{size_kb:.0f} KB —— 双击就能看，不用起服务")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
