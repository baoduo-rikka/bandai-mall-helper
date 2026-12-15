@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "NODE=%~dp0runtime\node\node.exe"
if not exist "%NODE%" (
  set "NODE=node"
  where node >nul 2>nul
  if errorlevel 1 set "NODE=C:\Program Files\nodejs\node.exe"
)
"%NODE%" tools\launch_desktop.js
if errorlevel 1 pause
