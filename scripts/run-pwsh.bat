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
    echo [WARN] winget installation did not provide pwsh. Trying the official ZIP package...
)

rem Recent PowerShell releases have no MSI, so extract the ZIP into the user folder (no admin rights needed).
echo [2/2] Downloading the official Microsoft PowerShell 7 package...
set "PS7_ZIP=%TEMP%\PowerShell-7-setup.zip"
set "PS7_DIR=%LOCALAPPDATA%\Microsoft\PowerShell\7"
set "PS5_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS5_EXE%" set "PS5_EXE=powershell.exe"

"%PS5_EXE%" -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue';" ^
  "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12;" ^
  "$arch=if($env:PROCESSOR_ARCHITECTURE -eq 'ARM64'){'win-arm64.zip'}else{'win-x64.zip'};" ^
  "$rel=Invoke-RestMethod -Uri 'https://api.github.com/repos/PowerShell/PowerShell/releases/latest' -Headers @{'User-Agent'='onecom-irodori-bootstrap'};" ^
  "$asset=$rel.assets | Where-Object { $_.name -match ('-' + [regex]::Escape($arch) + '$') } | Select-Object -First 1;" ^
  "if(-not $asset){ throw ('Package not found: ' + $arch) };" ^
  "Write-Host ('Downloading: ' + $asset.name + ' (about 110 MB)');" ^
  "Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $env:PS7_ZIP;" ^
  "Write-Host 'Extracting...'; $tmp=$env:PS7_DIR + '.tmp';" ^
  "if(Test-Path -LiteralPath $tmp){ Remove-Item -LiteralPath $tmp -Recurse -Force };" ^
  "Add-Type -AssemblyName System.IO.Compression.FileSystem;" ^
  "[IO.Compression.ZipFile]::ExtractToDirectory($env:PS7_ZIP, $tmp);" ^
  "if(Test-Path -LiteralPath $env:PS7_DIR){ Remove-Item -LiteralPath $env:PS7_DIR -Recurse -Force };" ^
  "Move-Item -LiteralPath $tmp -Destination $env:PS7_DIR"
del /f /q "%PS7_ZIP%" >nul 2>&1
call :find_pwsh
if defined PWSH goto :run_target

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
if not defined PWSH if exist "%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe" set "PWSH=%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe"
exit /b 0
