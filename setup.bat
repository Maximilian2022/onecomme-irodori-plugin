@echo off
chcp 65001 > nul
echo onecom-irodori のセットアップを開始します...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup.ps1"
set EXITCODE=%ERRORLEVEL%
echo.
if %EXITCODE% EQU 0 (
    echo 正常に終了しました。
) else (
    echo エラーが発生しました（終了コード: %EXITCODE%）。上のメッセージを確認してください。
)
pause
exit /b %EXITCODE%
