@echo off
chcp 65001 >nul
cd /d "%~dp0whr-algorithm\player"

set "PY=%~dp0.tools\python312\python.exe"
if not exist "%PY%" set "PY=%~dp0.venv\Scripts\python.exe"
if not exist "%PY%" (
  echo [x] Python not found. Run scripts\install-python312.ps1 first.
  pause
  exit /b 1
)

echo.
echo   Demo:  http://127.0.0.1:8000/skeleton-demo.html
echo   Keep this window OPEN. Press Ctrl+C to stop.
echo.

start "" cmd /c "timeout /t 2 >nul & start "" http://127.0.0.1:8000/skeleton-demo.html"
"%PY%" -m http.server 8000 --bind 127.0.0.1
