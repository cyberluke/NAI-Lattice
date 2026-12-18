@echo off
pwsh.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0kagura-capture-linker.ps1" %*
exit /b %ERRORLEVEL%
