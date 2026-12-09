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
rem 讓 Node.js 使用 Windows 系統憑證（防毒/公司網路的 HTTPS 掃描）與系統 Proxy
set NODE_USE_ENV_PROXY=1
if not defined NO_PROXY set NO_PROXY=localhost,127.0.0.1,::1
set NODEOPT=
node --use-system-ca -e "0" >nul 2>nul && set NODEOPT=--use-system-ca
for /f "tokens=3" %%p in ('reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyEnable 2^>nul ^| find "0x1"') do (
  for /f "tokens=3" %%s in ('reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyServer 2^>nul ^| find "ProxyServer"') do (
    echo %%s| find "=" >nul || if not defined HTTPS_PROXY set HTTPS_PROXY=http://%%s
  )
)
start "" http://localhost:5180
node %NODEOPT% server.js
pause
