@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Bandai Mall - Refresh Login Token
set "NODE=%~dp0runtime\node\node.exe"
if not exist "%NODE%" (
  set "NODE=node"
  where node >nul 2>nul
  if errorlevel 1 set "NODE=C:\Program Files\nodejs\node.exe"
)
echo ============================================================
echo  Refresh WeChat mini-program login token
echo  1) local MITM proxy on :8899 (bundled runtime, no install)
echo  2) trust local helper certificate automatically (first run)
echo  3) system proxy on, you click in the mini-program
echo  4) token extracted and verified
echo ============================================================
echo.
"%NODE%" tools\refresh_login.js
echo.
pause >nul
