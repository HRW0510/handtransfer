# -*- coding: utf-8 -*-
"""sign-bridge · 文字→手语 的 mock 服务（零依赖，只用 Python 标准库）

用途：让进杰 / 礼靖**今天就能接**，不用等我录完视频、写完模型。
行为：按契约 contracts/api.md 返回 segments；有视频文件就 mode=sign，没有就降级。

跑：
    python mock_t2s.py                # 监听 127.0.0.1:8000
    python mock_t2s.py --port 8100
    python mock_t2s.py --host 0.0.0.0 # 手机同网段访问

自测：
    curl http://127.0.0.1:8000/v1/health
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parent          # whr-algorithm/server
REPO = ROOT.parents[1]                          # 仓库根
MEDIA = ROOT / "media"                          # whr-algorithm/server/media/<scene>/<GLOSS>.mp4
SCENES = ("course", "pm")

# 标点切句；保留标点便于展示
SENT_SPLIT = re.compile(r"(?<=[。！？；!?;])|\n+")
# 命中不了的部分按短句切，避免一整段变一张字幕卡
CHUNK_SPLIT = re.compile(r"(?<=[，,、：:])")

CACHE: dict[str, tuple[float, dict]] = {}
CACHE_TTL = 300.0


# ---------------------------------------------------------------- 词表

def load_vocab(scene: str) -> list[tuple[str, str]]:
    """返回 [(zh, GLOSS), ...]，按中文长度降序（最长匹配优先）。"""
    path = REPO / "data" / "scenarios" / scene / "vocab.csv"
    if not path.exists():
        print(f"[warn] 词表不存在：{path}", file=sys.stderr)
        return []
    rows: list[tuple[str, str]] = []
    with path.open(encoding="utf-8-sig", newline="") as fh:
        for row in csv.DictReader(fh):
            zh = (row.get("zh") or "").strip()
            gloss = (row.get("gloss") or "").strip()
            if zh and gloss:
                rows.append((zh, gloss))
    rows.sort(key=lambda x: len(x[0]), reverse=True)
    return rows


def has_media(scene: str, gloss: str) -> str | None:
    for sub in (scene, "common"):
        rel = f"/media/{sub}/{gloss}.mp4"
        if (MEDIA / sub / f"{gloss}.mp4").is_file():
            return rel
    return None


# ---------------------------------------------------------------- 切分与匹配

def _flush(segs: list[dict], buf: str, scene: str) -> None:
    """把未命中的缓冲文字收成一段；纯标点直接并到上一段，不单独成段。"""
    if not buf.strip():
        return
    if not re.search(r"[\u4e00-\u9fffA-Za-z0-9]", buf):
        # 纯标点：接在字幕段后面保留语气；接在手语段后面只会碍眼，丢掉
        if segs and segs[-1]["mode"] == "subtitle":
            segs[-1]["text"] = (segs[-1]["text"] + buf).strip()
        return
    segs.append(_subtitle(buf, scene))


def match_terms(sentence: str, vocab: list[tuple[str, str]], scene: str) -> list[dict]:
    """最长匹配扫描，返回 segments（未命中的文字合并成 subtitle 段）。"""
    segs: list[dict] = []
    buf = ""
    i = 0
    while i < len(sentence):
        hit = None
        for zh, gloss in vocab:
            if sentence.startswith(zh, i):
                hit = (zh, gloss)
                break
        if hit:
            _flush(segs, buf, scene)
            buf = ""
            zh, gloss = hit
            media = has_media(scene, gloss)
            segs.append({
                "text": zh,
                "mode": "sign" if media else "fingerspell",
                "gloss": [gloss],
                "media": media,
                "duration": round(0.6 + 0.35 * len(gloss), 2),
            })
            i += len(zh)
        else:
            buf += sentence[i]
            i += 1
    _flush(segs, buf, scene)
    return segs


def _subtitle(text: str, scene: str) -> dict:
    text = text.strip()
    return {
        "text": text,
        "mode": "subtitle",
        "gloss": [],
        "media": None,
        # 中文阅读约 4 字/秒，最少 1.2 秒
        "duration": round(max(1.2, len(text) / 4.0), 2),
    }


def translate(text: str, scene: str, max_seg: float) -> dict:
    starts = time.perf_counter()
    vocab = load_vocab(scene)
    total = len(text.strip())
    matched = 0
    segments: list[dict] = []

    for sent in SENT_SPLIT.split(text):
        if not sent or not sent.strip():
            continue
        # 太长的一句再按逗号切
        parts = [p for p in CHUNK_SPLIT.split(sent) if p and p.strip()]
        for part in parts:
            segs = match_terms(part, vocab, scene)
            for s in segs:
                if s["gloss"]:
                    matched += len(s["text"])
                # 超时长的字幕段强制再切
                while s["duration"] > max_seg and len(s["text"]) > 4:
                    cut = len(s["text"]) // 2
                    head = _subtitle(s["text"][:cut], scene)
                    rest = _subtitle(s["text"][cut:], scene)
                    segments.extend([head, rest])
                    s = None
                    break
                if s:
                    segments.append(s)

    degraded = any(s["mode"] != "sign" for s in segments)
    conf = round(matched / total, 3) if total else 0.0
    return {
        "ok": True,
        "scene": scene,
        "segments": segments,
        "confidence": conf,
        "degraded": degraded,
        "elapsed_ms": round((time.perf_counter() - starts) * 1000, 1),
    }


# ---------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    server_version = "sign-bridge-mock/0.1"

    def log_message(self, fmt, *args):  # 静音，避免刷屏
        return

    # -- 工具 --
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _json(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _err(self, code: int, err: str, msg: str):
        self._json(code, {"ok": False, "error": {"code": err, "message": msg}})

    # -- 路由 --
    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/v1/health":
            counts = {}
            for sc in SCENES:
                counts[sc] = len(load_vocab(sc))
            media = sum(1 for _ in MEDIA.rglob("*.mp4")) if MEDIA.exists() else 0
            return self._json(200, {
                "ok": True, "version": "0.1.0", "scenes": list(SCENES),
                "signs_loaded": counts, "media_ok": media,
            })
        if path.startswith("/media/"):
            return self._static(path)
        return self._err(404, "not_found", f"没有这个路径：{path}")

    def _static(self, path: str):
        rel = unquote(path[len("/media/"):])
        target = (MEDIA / rel).resolve()
        try:
            target.relative_to(MEDIA.resolve())
        except ValueError:
            return self._err(400, "bad_request", "路径越界")
        if not target.is_file():
            return self._err(404, "not_found", "没有这个媒体文件")
        ctype = "video/mp4" if target.suffix == ".mp4" else "application/octet-stream"
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "public, max-age=3600")
        self._cors()
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        path = urlparse(self.path).path
        if path != "/v1/text-to-sign":
            return self._err(404, "not_found", f"没有这个接口：{path}")
        length = int(self.headers.get("Content-Length") or 0)
        if length > 64 * 1024:
            return self._err(400, "bad_request", "请求体过大")
        raw = self.rfile.read(length) if length else b"{}"
        try:
            req = json.loads(raw.decode("utf-8"))
        except Exception:
            return self._err(400, "bad_request", "请求体不是合法 JSON")

        text = (req.get("text") or "").strip()
        scene = (req.get("scene") or "").strip()
        req_id = (req.get("request_id") or "").strip()
        max_seg = float(req.get("max_segment_sec") or 6)

        if scene not in SCENES:
            return self._err(400, "bad_request", f"scene 必须是 {' 或 '.join(SCENES)}")
        if not text:
            return self._err(422, "empty_text", "text 不能为空")
        if len(text) > 2000:
            return self._err(400, "bad_request", "text 超过 2000 字")

        key = req_id or None
        if key and key in CACHE:
            ts, cached = CACHE[key]
            if time.time() - ts < CACHE_TTL:
                return self._json(200, {**cached, "cached": True})

        out = translate(text, scene, max_seg)
        if key:
            out["request_id"] = key
            CACHE[key] = (time.time(), out)
        # 模拟真实网络/计算的一点延迟，便于宿主看 loading 态
        time.sleep(0.03)
        return self._json(200, out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    args = ap.parse_args()

    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"sign-bridge mock 已启动： http://{args.host}:{args.port}")
    print(f"  health  : http://{args.host}:{args.port}/v1/health")
    print(f"  media   : {MEDIA}")
    print("  Ctrl+C 停止")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")


if __name__ == "__main__":
    main()
