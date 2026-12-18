@echo off
setlocal
cd /d "%~dp0"

rem Clear Node env vars so Electron does not run in Node mode
set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="

rem Probe: if pet is already running (port 18920 responds), skip launch
curl -s -m 2 -X POST http://127.0.0.1:18920/show >nul 2>&1
if not errorlevel 1 (
  echo Pet is already running.
  timeout /t 3 >nul
  exit /b 0
)

rem Check electron binary exists
if not exist "%~dp0node_modules\electron\dist\electron.exe" (
  echo [ERROR] electron.exe not found.
  echo Please run: npm install
  pause
  exit /b 1
)

rem Launch via VBScript so Electron is fully detached from this console window.
rem (A plain "start" keeps electron attached to the console: closing this window kills the pet.)
wscript "%~dp0launch-pet.vbs"

rem Wait up to ~8s for the HTTP service to come up
set /a TRY=0
:WAITLOOP
timeout /t 1 >nul
curl -s -m 2 -X POST http://127.0.0.1:18920/show >nul 2>&1
if not errorlevel 1 goto READY
set /a TRY+=1
if %TRY% LSS 8 goto WAITLOOP

echo [WARN] Launched but no response on port 18920 yet.
echo Check the bottom-right corner of your screen.
timeout /t 3 >nul
exit /b 0

:READY
echo Started! Look at the bottom-right corner of your screen.
timeout /t 3 >nul
exit /b 0
