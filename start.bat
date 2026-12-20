@echo off
chcp 65001 >nul
title AI 签到
cd /d %~dp0

where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js，请先安装 Node.js 22+：https://nodejs.org/
  pause
  exit /b 1
)

if not exist data mkdir data
set DW_STATE_DIR=%~dp0data
if "%WEB_PORT%"=="" set WEB_PORT=18090

echo AI 签到启动中，网页端 http://127.0.0.1:%WEB_PORT%
echo 浏览器将自动打开，关闭此窗口即停止服务。
start "" http://127.0.0.1:%WEB_PORT%
node src\run.mjs web
pause
