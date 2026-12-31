#Requires -Version 7.0
# わんコメ プラグイン登録スクリプト（onecom-irodori）
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$SrcDir = (Split-Path -Parent $PSScriptRoot).TrimEnd('\')
$PluginsDir = Join-Path $env:APPDATA 'onecomme\plugins'
$DestDir = Join-Path $PluginsDir 'onecom-irodori'

Write-Host "======================================================" -ForegroundColor Cyan
Write-Host "  わんコメ プラグイン登録ツール (onecom-irodori)" -ForegroundColor Cyan
Write-Host "======================================================" -ForegroundColor Cyan
Write-Host "登録元: $SrcDir"
Write-Host "登録先: $DestDir"
Write-Host ""

if (-not (Test-Path -LiteralPath $PluginsDir)) {
    New-Item -ItemType Directory -Force -Path $PluginsDir | Out-Null
}

if (Test-Path -LiteralPath $DestDir) {
    $existing = Get-Item -LiteralPath $DestDir -Force
    $isReparse = ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0

    Write-Host "既に登録先が存在します。" -ForegroundColor Yellow
    if ($isReparse) {
        Write-Host "※ ジャンクション/シンボリックリンクのため、元のプロジェクトファイルは消えません。" -ForegroundColor DarkGray
    } else {
        Write-Host "※ 通常フォルダが存在します。" -ForegroundColor DarkYellow
    }

    $answer = Read-Host "再登録するため更新しますか？ (Y/N)"
    if ($answer -notmatch '^[Yy]') {
        Write-Host "中止しました。" -ForegroundColor Yellow
        exit 1
    }

    if ($isReparse) {
        # リンク本体のみ安全に削除（中身は絶対に消さない）
        [System.IO.Directory]::Delete($DestDir, $false)
    } else {
        $children = @(Get-ChildItem -LiteralPath $DestDir -Force -ErrorAction SilentlyContinue)
        if ($children.Count -gt 0) {
            Write-Host "警告: 既存フォルダが空でないため削除できませんでした。手動でバックアップ・削除してから再実行してください。" -ForegroundColor Red
            exit 1
        }
        Remove-Item -LiteralPath $DestDir -Force
    }
}

New-Item -ItemType Junction -Path $DestDir -Target $SrcDir | Out-Null

Write-Host ""
Write-Host "登録が完了しました！" -ForegroundColor Green
Write-Host "わんコメを起動し、「…」→「連携」→「プラグイン」→「再読み込み」を押して"
Write-Host "「Irodori ボイスクローン読み上げ」を ON にしてください。"
Write-Host "設定画面: http://127.0.0.1:18765/" -ForegroundColor Cyan
