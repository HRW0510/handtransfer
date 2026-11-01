@echo off
chcp 65001 >nul
REM 从仓库根目录或本目录双击都能跑（本文件在 whr-algorithm/ 下）
cd /d "%~dp0.."

set "PY=%~dp0..\.tools\python312\python.exe"
if not exist "%PY%" set "PY=%~dp0..\.venv\Scripts\python.exe"
if not exist "%PY%" (
  echo [x] Python not found. Run scripts\install-python312.ps1 in the repo root first.
  pause
  exit /b 1
)

echo.
echo   宿主接入演示:  http://127.0.0.1:8000/host-demo/
echo   播放器自检页:  http://127.0.0.1:8000/player/skeleton-demo.html
echo   接口自检:      http://127.0.0.1:8000/v1/health
echo.
echo   这个窗口别关，Ctrl+C 停止。
echo.

start "" cmd /c "timeout /t 2 >nul & start "" http://127.0.0.1:8000/host-demo/"
"%PY%" "%~dp0server\mock_t2s.py" --port 8000 --host 127.0.0.1
