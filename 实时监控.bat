@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "NODE=node"
where node >nul 2>nul
if errorlevel 1 set "NODE=C:\Program Files\nodejs\node.exe"

echo ============================================================
echo   Bandai Mall - live price and stock window
echo.
echo   Data: all items price every ~15s, stock numbers rolling
echo   Window: http://127.0.0.1:8977/  (opens automatically)
echo ============================================================
echo.

start "Bandai live collector" /min "%NODE%" tools\mall_watch.js --port=8977 --pace=4
timeout /t 3 >nul

set "EDGE=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
if exist "%EDGE%" (
  start "" "%EDGE%" --app=http://127.0.0.1:8977/ --window-size=1720,1040 --window-position=40,30
) else (
  start "" http://127.0.0.1:8977/
)

echo Collector started. This window can be closed.
timeout /t 4 >nul
