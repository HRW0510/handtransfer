"""中文语音转文字（离线）。第一版只做一件事：wav / 麦克风 → 文字。

为什么先做这个：
    课程闭环里"老师讲课 → 聋人看懂"这一半，卡点全在 ASR 准不准。
    先证明"一段中文能转成文字"，再谈术语纠错和界面。

用法（在 whr-algorithm/speech 目录下，先激活 .venv）：
    python asr/transcribe.py --check                  # 只检查环境，不加载模型
    python asr/transcribe.py --mic 5                  # 录 5 秒麦克风并转写
    python asr/transcribe.py --file test.wav          # 转写已有 wav
    python asr/transcribe.py --file test.wav --model medium --device cuda

首次运行会自动下载模型（small 约 460MB），之后走本地缓存，全程可离线。
"""

from __future__ import annotations

import argparse
import os
import sys
import time
import wave
from datetime import datetime
from pathlib import Path

import numpy as np

# 首次运行要从 Hugging Face 下模型。国内直连经常卡死在 0%，
# 默认走 hf-mirror 镜像；想用官方源就自己设 HF_ENDPOINT。
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
# 镜像站不代理 HuggingFace 的 Xet 加速通道（cas-server.xethub.hf.co 会 401），
# 必须关掉它，退回普通 HTTP 下载。
os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

SAMPLE_RATE = 16_000
HERE = Path(__file__).resolve().parent          # .../speech/asr
SPEECH_DIR = HERE.parent                        # .../speech
OUTPUT_DIR = SPEECH_DIR / "outputs"
MODELS_DIR = SPEECH_DIR / "models"              # 本地模型（speech/scripts/fetch-model.ps1 放的）

# 课堂场景的提示词：让模型偏向"操作步骤/术语/作业"这类词，少做口语化改写
PROMPT = "以下是课堂讲解，可能涉及操作步骤、软件界面、测试、作业、截止时间。"


def say(msg: str) -> None:
    """统一输出（Windows 终端中文不乱码）。"""
    print(msg, flush=True)


def resolve_model(name: str) -> str:
    """本地有同名模型目录就用本地的，省掉联网和 HF 缓存那一堆麻烦。"""
    local = MODELS_DIR / name
    if (local / "model.bin").exists():
        return str(local)
    return name


def check_env() -> int:
    """只检查，不下载模型。第一次配环境先跑这个。"""
    say(f"Python  : {sys.version.split()[0]}  ({sys.executable})")
    if sys.version_info[:2] >= (3, 13):
        say("  ⚠ Python 3.13+ 可能装不上 ctranslate2，建议 3.11 / 3.12")

    ok = True
    for name in ("faster_whisper", "sounddevice", "numpy"):
        try:
            mod = __import__(name)
            say(f"{name:<14}: {getattr(mod, '__version__', 'ok')}")
        except Exception as exc:  # noqa: BLE001
            ok = False
            say(f"{name:<14}: ✗ 未安装（{type(exc).__name__}）")

    try:
        import ctranslate2  # noqa: PLC0415

        say(f"ctranslate2   : {ctranslate2.__version__}  cuda设备={ctranslate2.get_cuda_device_count()}")
    except Exception as exc:  # noqa: BLE001
        say(f"ctranslate2   : ✗ {type(exc).__name__}")

    say("")
    say("环境 OK，下一步：python asr/transcribe.py --mic 5" if ok else "有依赖没装上，回到 speech 目录跑：pip install -r requirements.txt")
    return 0 if ok else 1


def write_wav(path: Path, audio: np.ndarray, sr: int = SAMPLE_RATE) -> None:
    pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(sr)
        f.writeframes(pcm.tobytes())


def record(seconds: float, out: Path) -> Path:
    import sounddevice as sd  # 延迟导入：--check 时不需要麦克风

    say(f"[录音] {seconds:.0f} 秒，现在开始说话……")
    audio = sd.rec(int(seconds * SAMPLE_RATE), samplerate=SAMPLE_RATE, channels=1, dtype="float32")
    sd.wait()
    say("[录音] 结束")
    out.parent.mkdir(parents=True, exist_ok=True)
    write_wav(out, audio.reshape(-1))
    return out


def transcribe(wav_path: Path, model_size: str, device: str, compute_type: str) -> str:
    from faster_whisper import WhisperModel  # 延迟导入

    say(f"[加载] 模型 {model_size}（首次会自动下载，之后走本地缓存）")
    t_load = time.perf_counter()
    model = WhisperModel(model_size, device=device, compute_type=compute_type)
    say(f"[加载] 完成，耗时 {time.perf_counter() - t_load:.1f}s")

    t0 = time.perf_counter()
    segments, info = model.transcribe(
        str(wav_path),
        language="zh",
        vad_filter=True,          # 静音切掉，避免"嗯……啊……"被识别成字
        initial_prompt=PROMPT,
        beam_size=5,
    )

    say("")
    texts: list[str] = []
    for seg in segments:
        texts.append(seg.text.strip())
        say(f"  [{seg.start:6.2f}s → {seg.end:6.2f}s] {seg.text.strip()}")

    elapsed = time.perf_counter() - t0
    text = "".join(texts).strip()
    duration = max(float(info.duration), 1e-6)

    say("")
    say("=" * 64)
    say(text or "（没识别出内容——先确认录音不是空的，或换 --model small 再试）")
    say("=" * 64)
    say(f"音频 {duration:.1f}s ｜ 转写 {elapsed:.1f}s ｜ RTF {elapsed / duration:.2f}（<1 才算实时）")
    return text


def main() -> int:
    parser = argparse.ArgumentParser(description="中文语音转文字（离线，faster-whisper）")
    parser.add_argument("--file", type=Path, help="要转写的 wav 文件")
    parser.add_argument("--mic", type=float, metavar="秒", help="录一段麦克风再转写，例如 --mic 5")
    parser.add_argument("--model", default="small", help="tiny/base/small/medium/large-v3（默认 small）；本地 models/ 下有同名目录就优先用本地的")
    parser.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda"])
    parser.add_argument("--compute-type", default="default", help="default/int8/float16/float32")
    parser.add_argument("--check", action="store_true", help="只检查环境")
    parser.add_argument("--out", type=Path, help="转写结果另存为 txt")
    args = parser.parse_args()

    # Windows 控制台默认 GBK，中文输出会报 UnicodeEncodeError
    try:
        sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001
        pass

    if args.check:
        return check_env()

    if not args.file and not args.mic:
        parser.print_help()
        say("\n至少要给一个：--file 或 --mic")
        return 2

    wav_path = args.file
    if args.mic:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        wav_path = OUTPUT_DIR / f"mic-{stamp}.wav"
        wav_path = record(args.mic, wav_path)

    assert wav_path is not None
    if not wav_path.exists():
        say(f"找不到文件：{wav_path}")
        return 2

    model_ref = resolve_model(args.model)
    if model_ref != args.model:
        say(f"使用本地模型：{model_ref}")
    text = transcribe(wav_path, model_ref, args.device, args.compute_type)

    out = args.out
    if out is None:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        out = OUTPUT_DIR / f"transcript-{stamp}.txt"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(f"# {wav_path.name}\n{text}\n", encoding="utf-8")
    say(f"已保存：{out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
