@echo off
chcp 65001 > nul
set "SRC=%~dp0"
if "%SRC:~-1%"=="\" set "SRC=%SRC:~0,-1%"
set "DEST=%APPDATA%\onecomme\plugins\onecom-irodori"

echo ======================================================
echo   わんコメ プラグイン登録ツール (onecom-irodori)
echo ======================================================
echo 登録元: %SRC%
echo 登録先: %DEST%
echo.

if not exist "%APPDATA%\onecomme\plugins" (
    mkdir "%APPDATA%\onecomme\plugins"
)

if exist "%DEST%" (
    echo 既に登録先が存在します。再登録のため既存リンク/フォルダを更新しますか？
    echo ※ ジャンクションの場合、元のプロジェクトファイルは消えません。
    choice /C YN /M "続行しますか (Y/N)"
    if errorlevel 2 (
        echo 中止しました。
        pause
        exit /b 1
    )
    rmdir "%DEST%" 2>nul
    if exist "%DEST%" (
        echo 警告: 既存フォルダが空でないため削除できませんでした。手動でバックアップ・削除してから再実行してください。
        pause
        exit /b 1
    )
)

mklink /J "%DEST%" "%SRC%"
if errorlevel 1 (
    echo 登録に失敗しました。管理者権限またはパスを確認してください。
    pause
    exit /b 1
)

echo.
echo 登録が完了しました！
echo わんコメを起動し、「…」→「連携」→「プラグイン」→「再読み込み」を押して
echo 「Irodori ボイスクローン読み上げ」を ON にしてください。
echo 設定画面: http://127.0.0.1:18765/
pause
