@echo off
chcp 65001 >nul
title handtransfer demo
cd /d "%~dp0"

set "PY=%~dp0.tools\python312\python.exe"
if not exist "%PY%" set "PY=%~dp0.venv\Scripts\python.exe"
if not exist "%PY%" (
    echo [X] Python not found. Run: powershell -ExecutionPolicy Bypass -File .\scripts\install-python312.ps1
    pause
    exit /b 1
)

set "PORT=8000"

start "" powershell -NoProfile -WindowStyle Hidden -Command "Start-Sleep -Seconds 2; Start-Process 'http://127.0.0.1:%PORT%/player/skeleton-demo.html'"

echo.
echo  ================================
echo   handtransfer demo server
echo  ================================
echo   preview : http://127.0.0.1:%PORT%/player/skeleton-demo.html
echo   dataset : http://127.0.0.1:%PORT%/player/skeleton-demo.html?dir=samples_dataset
echo   host    : http://127.0.0.1:%PORT%/host-demo/
echo.
echo   Close this window to stop.
echo.

"%PY%" whr-algorithm\server\mock_t2s.py --port %PORT% --host 127.0.0.1
pause
