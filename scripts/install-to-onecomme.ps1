#Requires -Version 7.0
# わんコメ プラグイン登録スクリプト（onecom-irodori）
# ※ Node.js の fs.readdirSync(..., { withFileTypes: true }) はジャンクションで
#    isDirectory() が false を返すため、わんコメに確実に認識させるには実フォルダ配置が必須。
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

# 既存がジャンクション/シンボリックリンクなら、元ファイルを消さずにリンクのみ安全解除して実フォルダへ移行
if (Test-Path -LiteralPath $DestDir) {
    $existing = Get-Item -LiteralPath $DestDir -Force
    $isReparse = ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
    if ($isReparse) {
        Write-Host "既存のジャンクション/リンクを解除し、実フォルダ配置へ切り替えます..." -ForegroundColor Yellow
        [System.IO.Directory]::Delete($DestDir, $false)
    } else {
        Write-Host "既存の実フォルダを更新します（voices / runtime / state.json は保持します）..." -ForegroundColor Cyan
    }
}

New-Item -ItemType Directory -Force -Path $DestDir | Out-Null

# プラグイン本体ファイルをコピー
$CopyFiles = @(
    'plugin.js',
    'package.json',
    'README.md',
    'setup.bat',
    'install-to-onecomme.bat'
)
foreach ($file in $CopyFiles) {
    $srcPath = Join-Path $SrcDir $file
    if (Test-Path -LiteralPath $srcPath) {
        Copy-Item -LiteralPath $srcPath -Destination (Join-Path $DestDir $file) -Force
    }
}

# ディレクトリを最新内容で同期コピー（__pycache__ 等は除外）
$CopyDirs = @('src', 'ui', 'scripts', 'docker')
foreach ($dirName in $CopyDirs) {
    $srcSub = Join-Path $SrcDir $dirName
    $dstSub = Join-Path $DestDir $dirName
    if (Test-Path -LiteralPath $srcSub) {
        if (Test-Path -LiteralPath $dstSub) {
            Remove-Item -LiteralPath $dstSub -Recurse -Force
        }
        Copy-Item -LiteralPath $srcSub -Destination $dstSub -Recurse -Force
        Get-ChildItem -LiteralPath $dstSub -Recurse -Directory -Filter '__pycache__' -ErrorAction SilentlyContinue |
            Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# voices フォルダは存在しなければ作成（既存の録音・登録済み音声は保護）
$DestVoices = Join-Path $DestDir 'voices'
if (-not (Test-Path -LiteralPath $DestVoices)) {
    New-Item -ItemType Directory -Force -Path $DestVoices | Out-Null
}

# 配置結果の確認
$pluginJs = Join-Path $DestDir 'plugin.js'
$destItem = Get-Item -LiteralPath $DestDir -Force
$stillReparse = ($destItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
if (-not (Test-Path -LiteralPath $pluginJs) -or $stillReparse) {
    Write-Host "エラー: 実フォルダ配置の確認に失敗しました。" -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "実フォルダ配置が完了しました！" -ForegroundColor Green
Write-Host "わんコメを起動し、「…」→「連携」→「プラグイン」→「再読み込み」を押して"
Write-Host "「Irodori ボイスクローン読み上げ」を ON にしてください。"
Write-Host "設定画面: http://127.0.0.1:18765/" -ForegroundColor Cyan
Write-Host ""
Write-Host "※ プラグインを更新したときは、再度 install-to-onecomme.bat を実行してください。" -ForegroundColor DarkGray
