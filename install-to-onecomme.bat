@echo off
call "%~dp0scripts\run-pwsh.bat" "%~dp0scripts\install-to-onecomme.ps1" %*
exit /b %ERRORLEVEL%
