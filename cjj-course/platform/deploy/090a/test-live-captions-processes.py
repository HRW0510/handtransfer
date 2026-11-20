"""Exercise Windows console Ctrl+C and process cleanup with WAV input (requires psutil)."""

import argparse
import ctypes
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time

import psutil


def ctrl_c(pid):
    console = ctypes.WinDLL("kernel32", use_last_error=True)
    console.FreeConsole()
    if not console.AttachConsole(pid):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        if not console.SetConsoleCtrlHandler(None, True):
            raise ctypes.WinError(ctypes.get_last_error())
        if not console.GenerateConsoleCtrlEvent(0, 0):
            raise ctypes.WinError(ctypes.get_last_error())
        time.sleep(0.3)
    finally:
        console.FreeConsole()


def observe(args, interrupt, sentinel):
    launcher = Path(__file__).with_name("start-live-captions.ps1").resolve()
    with tempfile.TemporaryDirectory() as directory:
        out_path, err_path = (Path(directory) / name for name in ("stdout", "stderr"))
        with out_path.open("wb") as out, err_path.open("wb") as err:
            startup = subprocess.STARTUPINFO()
            startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            startup.wShowWindow = subprocess.SW_HIDE
            child = subprocess.Popen(
                ["pwsh", "-NoProfile", "-File", str(launcher), "-TeacherLink", args.teacher_link,
                 "-WavPath", args.wav, "-PythonPath", args.stt_python],
                stdin=subprocess.DEVNULL, stdout=out, stderr=err,
                creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=startup,
            )
        descendants = {}
        try:
            shell = psutil.Process(child.pid)
            deadline = time.monotonic() + 10
            while child.poll() is None and time.monotonic() < deadline:
                for proc in shell.children(recursive=True):
                    descendants[proc.pid] = proc
                if "real_time_replay=true" in err_path.read_text(encoding="utf-8"):
                    break
                time.sleep(0.05)
            names = {}
            for proc in descendants.values():
                try:
                    for path in proc.cmdline():
                        name = Path(path).name
                        if name in ("local_stt.py", "relay_to_classroom.py", "live_caption_relay.py"):
                            names[proc.pid] = name
                except psutil.NoSuchProcess:
                    pass
            stopping = time.monotonic()
            if interrupt and child.poll() is None:
                ctrl_c(child.pid)
            code = child.wait(timeout=25)
            _, live = psutil.wait_procs(list(descendants.values()), timeout=3)
            return {
                "exitCode": code,
                "secondsFromReplayProbeToCleanup": round(time.monotonic() - stopping, 3),
                "pwshPid": child.pid,
                "descendants": names,
                "stillRunning": [proc.pid for proc in live],
                "unrelatedPid": sentinel.pid,
                "unrelatedAlive": sentinel.poll() is None,
                "stdout": out_path.read_text(encoding="utf-8"),
                "stderr": err_path.read_text(encoding="utf-8"),
            }
        finally:
            for proc in descendants.values():
                if proc.is_running():
                    proc.kill()
            if child.poll() is None:
                child.kill()
                child.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--teacher-link", required=True, help="already-live isolated test classroom")
    parser.add_argument("--wav", required=True)
    parser.add_argument("--stt-python", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if os.name != "nt":
        parser.error("this test exercises Windows consoles")
    sentinel = subprocess.Popen(
        [args.stt_python, "-B", "-c", "import time; time.sleep(90)"],
        creationflags=subprocess.CREATE_NO_WINDOW,
    )
    try:
        results = {}
        for label, interrupt in (("interrupt", True), ("normal", False)):
            results[label] = observe(args, interrupt, sentinel)
        args.output.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
        for label, result in results.items():
            assert result["exitCode"] == (130 if label == "interrupt" else 0), result
            assert set(result["descendants"].values()) == {
                "local_stt.py", "relay_to_classroom.py", "live_caption_relay.py",
            }, result
            assert not result["stillRunning"] and result["unrelatedAlive"], result
            assert "real_time_replay=true" in result["stderr"], result
            if label == "interrupt":
                assert result["secondsFromReplayProbeToCleanup"] < 5, result
                assert "accepted event_id=" not in result["stderr"], result
    finally:
        sentinel.terminate()
        sentinel.wait()


if __name__ == "__main__":
    main()
