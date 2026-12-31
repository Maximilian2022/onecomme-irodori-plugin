@echo off
setlocal EnableExtensions
set "TARGET=%~1"
if "%TARGET%"=="" (
    echo [ERROR] No script specified.
    pause
    exit /b 1
)
shift
if not exist "%TARGET%" (
    echo [ERROR] Script not found: "%TARGET%"
    pause
    exit /b 1
)

call :find_pwsh
if defined PWSH goto :run_target

echo ======================================================
echo   PowerShell 7 (pwsh) was not found.
echo   Starting automatic installation...
echo ======================================================

where winget >nul 2>&1
if %ERRORLEVEL% EQU 0 (
    echo [1/2] Installing PowerShell 7 via winget...
    winget install --id Microsoft.PowerShell --source winget --accept-package-agreements --accept-source-agreements
    call :find_pwsh
    if defined PWSH goto :run_target
    echo [WARN] winget installation did not provide pwsh. Trying direct MSI download...
)

echo [2/2] Downloading official Microsoft PowerShell 7 MSI installer...
set "PS7_MSI=%TEMP%\PowerShell-7-setup.msi"
set "PS5_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS5_EXE%" set "PS5_EXE=powershell.exe"

"%PS5_EXE%" -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop';" ^
  "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;" ^
  "$arch=if($env:PROCESSOR_ARCHITECTURE -eq 'ARM64'){'win-arm64.msi'}else{'win-x64.msi'};" ^
  "Write-Host ('Fetching latest release info for ' + $arch + '...');" ^
  "$rel=Invoke-RestMethod -Uri 'https://api.github.com/repos/PowerShell/PowerShell/releases/latest' -Headers @{'User-Agent'='onecom-irodori-bootstrap'};" ^
  "$asset=$rel.assets | Where-Object { $_.name -match ('-' + [regex]::Escape($arch) + '$') } | Select-Object -First 1;" ^
  "if(-not $asset){ throw ('MSI asset not found: ' + $arch) };" ^
  "Write-Host ('Downloading: ' + $asset.name);" ^
  "Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $env:PS7_MSI"

if exist "%PS7_MSI%" (
    echo Installing PowerShell 7 (passive progress UI)...
    msiexec.exe /i "%PS7_MSI%" /passive REGISTER_MANIFEST=1
    del /f /q "%PS7_MSI%" >nul 2>&1
    call :find_pwsh
    if defined PWSH goto :run_target
)

echo.
echo [ERROR] Could not automatically install PowerShell 7.
echo Please install it manually from: https://aka.ms/powershell
echo Then run this file again.
pause
exit /b 1

:run_target
"%PWSH%" -NoProfile -ExecutionPolicy Bypass -File "%TARGET%" %1 %2 %3 %4 %5 %6 %7 %8 %9
set "EXITCODE=%ERRORLEVEL%"
echo.
if %EXITCODE% NEQ 0 (
    echo [ERROR] Script exited with code %EXITCODE%.
)
pause
exit /b %EXITCODE%

:find_pwsh
set "PWSH="
for /f "delims=" %%I in ('where pwsh 2^>nul') do (
    if not defined PWSH set "PWSH=%%I"
)
if not defined PWSH if exist "%ProgramFiles%\PowerShell\7\pwsh.exe" set "PWSH=%ProgramFiles%\PowerShell\7\pwsh.exe"
if not defined PWSH if exist "%SystemDrive%\Program Files\PowerShell\7\pwsh.exe" set "PWSH=%SystemDrive%\Program Files\PowerShell\7\pwsh.exe"
if not defined PWSH if exist "%LOCALAPPDATA%\Microsoft\PowerShell\7\pwsh.exe" set "PWSH=%LOCALAPPDATA%\Microsoft\PowerShell\7\pwsh.exe"
exit /b 0
