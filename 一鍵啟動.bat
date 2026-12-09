@echo off
chcp 65001 >nul
cd /d %~dp0
title 歪計劃 AI 工作室（這個視窗要開著）

where node >nul 2>nul
if errorlevel 1 (
  echo [第一次使用] 正在安裝 Node.js，請在跳出的視窗按「是」...
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  echo.
  echo Node.js 安裝好了。請關掉這個視窗，再雙擊一次「一鍵啟動.bat」。
  pause
  exit /b
)

where claude >nul 2>nul
if errorlevel 1 (
  echo [第一次使用] 正在安裝 Claude Code...
  call npm i -g @anthropic-ai/claude-code
)
where codex >nul 2>nul
if errorlevel 1 (
  echo [第一次使用] 正在安裝 Codex...
  call npm i -g @openai/codex
)

echo.
echo  AI 工作室啟動中，瀏覽器會自動打開 http://localhost:5180
echo  用完直接關掉這個視窗即可。
echo.
start "" http://localhost:5180
node server.js
pause
