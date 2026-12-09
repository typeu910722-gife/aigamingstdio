@echo off
chcp 65001 >nul
cd /d %~dp0
rem 用 Cloudflare Tunnel 把工作室開到 aigamingstudio.yzprojecttw.com
rem 權杖放在 .env 的 CLOUDFLARE_TUNNEL_TOKEN=（在 Cloudflare 建立 Tunnel 時取得）
set TOKEN=
for /f "usebackq tokens=1,* delims==" %%a in (".env") do if "%%a"=="CLOUDFLARE_TUNNEL_TOKEN" set TOKEN=%%b
if "%TOKEN%"=="" (
  echo 找不到 CLOUDFLARE_TUNNEL_TOKEN，請先依 README 的「對外網址」步驟把權杖填進 .env
  pause
  exit /b 1
)
where cloudflared >nul 2>nul || (
  echo 尚未安裝 cloudflared，請先執行：winget install --id Cloudflare.cloudflared
  pause
  exit /b 1
)
echo 對外網址連線中…（這個視窗開著時，外部才連得到）
cloudflared tunnel --no-autoupdate run --token %TOKEN%
pause
