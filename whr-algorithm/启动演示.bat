@echo off
chcp 65001 >nul
REM 从仓库根目录或本目录双击都能跑（本文件在 whr-algorithm/ 下）
cd /d "%~dp0.."

set "PY=%~dp0..\.tools\python312\python.exe"
if not exist "%PY%" set "PY=%~dp0..\.venv\Scripts\python.exe"
if not exist "%PY%" (
  echo [x] 没找到 Python。先在仓库根目录跑：powershell -ExecutionPolicy Bypass -File .\scripts\install-python312.ps1
  pause
  exit /b 1
)

echo.
echo   正在启动服务，等这行出现后再点链接：
echo     [OK] 服务已启动 / listening on 127.0.0.1:8000
echo.
echo   主界面（手语演示）：http://127.0.0.1:8000/player/skeleton-demo.html
echo   宿主接入演示：  http://127.0.0.1:8000/host-demo/
echo   旧录制预览：    http://127.0.0.1:8000/player/skeleton-demo.html?dir=samples_old
echo   接口自检：      http://127.0.0.1:8000/v1/health
echo.
echo   这个窗口别关（关了服务就停）。按 Ctrl+C 停止。
echo.

"%PY%" "%~dp0server\mock_t2s.py" --port 8000 --host 127.0.0.1

echo.
echo   服务已退出。如果上面有红色报错，把报错发我。
pause
