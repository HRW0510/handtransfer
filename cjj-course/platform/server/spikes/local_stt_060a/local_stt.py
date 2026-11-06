"""Local Zipformer streaming ASR and the 060B JSONL boundary."""

import argparse
import json
import math
import os
import sys
import time
import wave
from array import array
from pathlib import Path
from queue import Empty, Full, Queue


BLOCK_MS = 100
MAX_TEXT = 1000
MODEL_FILES = {
    "tokens": "tokens.txt",
    "encoder": "encoder-epoch-99-avg-1.int8.onnx",
    "decoder": "decoder-epoch-99-avg-1.onnx",
    "joiner": "joiner-epoch-99-avg-1.int8.onnx",
}


def log(message):
    print(message, file=sys.stderr, flush=True)


class Captions:
    def __init__(self, recognizer, levels, gain=1.0):
        self.recognizer = recognizer
        self.stream = recognizer.create_stream()
        self.levels = levels
        self.gain = gain
        self.started = time.perf_counter()
        self.partial = ""
        self.count = 0
        self.frames = 0
        self.audio_seconds = 0.0

    def feed(self, pcm, rate, received_at):
        received = received_at - self.started
        samples = array("h")
        samples.frombytes(pcm)
        if sys.byteorder != "little":
            samples.byteswap()
        self.frames += len(samples)
        self.audio_seconds = self.frames / rate
        if self.levels:
            rms = math.sqrt(sum(sample * sample for sample in samples) / len(samples))
            log(f"level audio_s={self.audio_seconds:.3f} elapsed_s={received:.3f} rms={rms:.1f}")
        scale = self.gain / 32768
        self.stream.accept_waveform(rate, [max(-1.0, min(1.0, sample * scale)) for sample in samples])
        self.decode()
        if self.recognizer.is_endpoint(self.stream):
            self.confirm("endpoint")
            self.recognizer.reset(self.stream)
            self.partial = ""

    def decode(self):
        while self.recognizer.is_ready(self.stream):
            self.recognizer.decode_stream(self.stream)
        result = self.recognizer.get_result(self.stream).strip()
        if result and result != self.partial:
            log(f"partial {result}")
        self.partial = result

    def confirm(self, reason):
        for offset in range(0, len(self.partial), MAX_TEXT):
            text = self.partial[offset : offset + MAX_TEXT].strip()
            if not text:
                continue
            print(json.dumps({"text": text}, ensure_ascii=False), flush=True)
            self.count += 1
            elapsed = time.perf_counter() - self.started
            log(
                f"confirmed seq={self.count} reason={reason} "
                f"audio_s={self.audio_seconds:.3f} elapsed_s={elapsed:.3f}"
            )

    def finish(self, rate, reason):
        # Supply right context for the final chunk without extending the input clock.
        self.stream.accept_waveform(rate, [0.0] * (rate * 6 // 10))
        self.stream.input_finished()
        self.decode()
        self.confirm(reason)
        log(f"done segments={self.count} audio_s={self.audio_seconds:.3f}")


def read_wave(path, recognizer, levels):
    with wave.open(str(path), "rb") as source:
        if source.getnchannels() != 1 or source.getsampwidth() != 2:
            raise ValueError("WAV must contain mono 16-bit PCM")
        rate = source.getframerate()
        log(f"wav={path} rate={rate} real_time_replay=true")
        captions = Captions(recognizer, levels)
        frames_read = 0
        while pcm := source.readframes(rate * BLOCK_MS // 1000):
            frames_read += len(pcm) // 2
            target = captions.started + frames_read / rate
            time.sleep(max(0, target - time.perf_counter()))
            captions.feed(pcm, rate, time.perf_counter())
        captions.finish(rate, "eof")


def read_mic(device_id, recognizer, levels, seconds, gain):
    import sounddevice as sd

    device = sd.query_devices(device_id, "input")
    host = sd.query_hostapis(device["hostapi"])["name"]
    rate = int(device["default_samplerate"])
    block = rate * BLOCK_MS // 1000
    chunks = Queue(maxsize=10)
    captions = Captions(recognizer, levels, gain)
    reason = "duration"
    opened = False

    def receive(pcm, frames, clock, status):
        try:
            chunks.put_nowait((bytes(pcm), time.perf_counter(), status.input_overflow))
        except Full:
            raise sd.CallbackAbort

    try:
        with sd.RawInputStream(
            device=device_id, samplerate=rate, channels=1, dtype="int16",
            blocksize=block, callback=receive,
        ) as source:
            opened = True
            deadline = math.inf if seconds is None else time.perf_counter() + seconds
            log(
                f"mic_ready device={device_id} name={device['name']} host={host} "
                f"rate={rate} input_latency_s={source.latency:.3f} gain={gain:g}"
            )
            while time.perf_counter() < deadline:
                if not source.active:
                    raise RuntimeError("microphone stream stopped or recognition fell behind")
                try:
                    pcm, received_at, overflow = chunks.get(timeout=0.2)
                except Empty:
                    continue
                if overflow:
                    log(f"input_overflow audio_s={captions.audio_seconds:.3f}")
                captions.feed(pcm, rate, received_at)
    except KeyboardInterrupt:
        reason = "stop"
    except sd.PortAudioError as exc:
        raise RuntimeError(f"cannot capture input {device_id} ({host}): {exc}") from exc
    finally:
        if opened:
            log("mic_closed")
    if opened:
        captions.finish(rate, reason)


def main():
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    sys.stderr.reconfigure(encoding="utf-8", errors="backslashreplace")
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--list-devices", action="store_true")
    mode.add_argument("--device", type=int, help="explicitly authorized input index")
    mode.add_argument("--wav", type=Path, help="mono 16-bit PCM WAV, played at real-time pace")
    parser.add_argument("--model-dir", type=Path, default=os.getenv("STT_060A_MODEL_DIR"))
    parser.add_argument("--seconds", type=int, help="optional microphone capture limit")
    parser.add_argument("--gain", type=float, default=1.0, help="microphone gain, 1 to 20")
    parser.add_argument("--levels", action="store_true", help="log block RMS for latency checks")
    args = parser.parse_args()
    if args.device is not None and args.device < 0:
        parser.error("--device requires a nonnegative input index")
    if args.seconds is not None and (args.device is None or args.seconds <= 0):
        parser.error("--seconds requires --device and a positive duration")
    if not 1 <= args.gain <= 20 or (args.device is None and args.gain != 1):
        parser.error("--gain requires --device and a multiplier from 1 to 20")

    try:
        if args.list_devices:
            import sounddevice as sd

            hosts = sd.query_hostapis()
            for device in sd.query_devices():
                if device["max_input_channels"]:
                    host = hosts[device["hostapi"]]["name"]
                    log(f"{device['index']} [{host}] {device['name']}")
            return 0

        if not args.model_dir:
            parser.error("set --model-dir or STT_060A_MODEL_DIR")
        paths = {key: str(args.model_dir / name) for key, name in MODEL_FILES.items()}
        for path in paths.values():
            if not Path(path).is_file():
                raise FileNotFoundError(path)

        import sherpa_onnx

        started = time.perf_counter()
        recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
            **paths, enable_endpoint_detection=True, provider="cpu", num_threads=2
        )
        log(f"model_dir={args.model_dir} load_s={time.perf_counter() - started:.3f}")
        if args.wav is not None:
            read_wave(args.wav, recognizer, args.levels)
        else:
            read_mic(args.device, recognizer, args.levels, args.seconds, args.gain)
        return 0
    except KeyboardInterrupt:
        return 130
    except (ImportError, OSError, RuntimeError, ValueError, wave.Error) as exc:
        log(f"{type(exc).__name__}: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
