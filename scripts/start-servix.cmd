@echo off
REM Servix launcher — runs the compiled server from the server/ directory.
REM Usage: scripts\start-servix.cmd
cd /d "%~dp0..\server"
if not exist "dist\index.js" (
  echo [servix] dist\index.js not found - run "npm run build" first.
  exit /b 1
)
node dist\index.js >> "logs\servix-service.log" 2>&1
