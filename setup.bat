@echo off
call "%~dp0scripts\run-pwsh.bat" "%~dp0scripts\setup.ps1" %*
exit /b %ERRORLEVEL%
