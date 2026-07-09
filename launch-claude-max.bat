@echo off
REM ============================================================================
REM  Claude-Max for Cursor - one-click launcher
REM  Starts the proxy (uses your Anthropic Max subscription) + an HTTPS tunnel,
REM  then copies the Cursor "Override OpenAI Base URL" to your clipboard.
REM  Put this file in the repo root (next to start.ts). Double-click to run.
REM ============================================================================
setlocal
title Claude-Max for Cursor
cd /d "%~dp0"

set "CLOUDFLARED=%USERPROFILE%\.copilot-proxy\bin\cloudflared.exe"
set "PORT=4142"
set "CFLOG=%TEMP%\claude-max-cloudflared.log"

echo(
echo   ==== Claude-Max for Cursor ====
echo   Proxy (your Anthropic Max subscription) + HTTPS tunnel.
echo(

echo   [1/3] Starting the proxy in a new window...
start "Claude-Max Proxy" cmd /k "bun run start.ts --claude-max"

echo   [2/3] Waiting for the proxy on port %PORT% ...
:waitproxy
timeout /t 1 /nobreak >nul
powershell -NoProfile -Command "try{Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://127.0.0.1:%PORT%/v1/models' | Out-Null; exit 0}catch{exit 1}"
if errorlevel 1 goto waitproxy
echo         Proxy is up.

if not exist "%CLOUDFLARED%" (
  echo(
  echo   cloudflared was not found at:
  echo     %CLOUDFLARED%
  echo   Open http://localhost:%PORT% once and click "Start Tunnel" to auto-download it,
  echo   then re-run this file.
  echo(
  pause
  exit /b 1
)

echo   [3/3] Starting the HTTPS tunnel (cloudflared, http2) in a new window...
if exist "%CFLOG%" del "%CFLOG%" >nul 2>&1
start "Cloudflare Tunnel" powershell -NoProfile -Command "& '%CLOUDFLARED%' tunnel --url http://127.0.0.1:%PORT% --protocol http2 2>&1 | Tee-Object -FilePath '%CFLOG%'"

echo   Waiting for the public URL ...
powershell -NoProfile -Command "$u=$null; for($i=0;$i -lt 60 -and -not $u;$i++){Start-Sleep -Milliseconds 750; if(Test-Path '%CFLOG%'){$m=[regex]::Match((Get-Content '%CFLOG%' -Raw -ErrorAction SilentlyContinue), 'https://[a-z0-9-]+\.trycloudflare\.com'); if($m.Success){$u=$m.Value}}}; if($u){$full=$u+'/v1'; Set-Clipboard $full; Write-Host ''; Write-Host '  ==================================================================='; Write-Host '   Cursor Base URL (already copied to your clipboard):'; Write-Host ('     '+$full); Write-Host '  ==================================================================='} else {Write-Host '  Could not auto-detect the URL - read it from the Cloudflare Tunnel window.'}"

echo(
echo   In Cursor: Settings ^> Models ^> OpenAI Compatible
echo     Override OpenAI Base URL = the URL above (must end in /v1)  [toggle ON]
echo     API Key = dummy      Model name = cus-claude-opus-4-8
echo(
echo   Keep the two new windows open. Close them to stop the proxy + tunnel.
echo(
pause
endlocal
