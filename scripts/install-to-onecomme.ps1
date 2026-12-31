#Requires -Version 7.0
# わんコメ プラグイン登録＆ワンストップセットアップスクリプト（onecom-irodori）
# ※ Node.js の fs.readdirSync(..., { withFileTypes: true }) はジャンクションで
#    isDirectory() が false を返すため、わんコメに確実に認識させるには実フォルダ配置が必須。
param(
    [ValidateSet('ask', 'wsl3', 'native', 'both', 'skip')]
    [string]$SetupMode = 'ask'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$SrcDir = (Split-Path -Parent $PSScriptRoot).TrimEnd('\')
$PluginsDir = Join-Path $env:APPDATA 'onecomme\plugins'
$DestDir = Join-Path $PluginsDir 'onecom-irodori'

Write-Host "======================================================" -ForegroundColor Cyan
Write-Host "  わんコメ プラグイン登録 & セットアップ (onecom-irodori)" -ForegroundColor Cyan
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

Write-Host "プラグインの実フォルダ配置が完了しました！" -ForegroundColor Green
Write-Host ""

# ---- 推論環境の自動診断 ----
$WslcPath = 'C:\Program Files\WSL\wslc.exe'
$HasWsl3 = Test-Path -LiteralPath $WslcPath
$Wsl3ImageName = 'onecom-irodori:latest'
$Wsl3HfVolume = 'onecom-irodori-hf'
$Wsl3ImageBuilt = $false

if ($HasWsl3) {
    try {
        $imgOut = & $WslcPath images --format json 2>$null
        if ($LASTEXITCODE -eq 0 -and $imgOut -and ($imgOut -join "`n") -match 'onecom-irodori') {
            $Wsl3ImageBuilt = $true
        }
    } catch {}
}

$NativePython = Join-Path $DestDir 'runtime\Irodori-TTS-Server\.venv\Scripts\python.exe'
$HasNative = Test-Path -LiteralPath $NativePython

$SacState = -1
try {
    $regVal = Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -Name 'VerifiedAndReputablePolicyState' -ErrorAction SilentlyContinue
    if ($null -ne $regVal) { $SacState = [int]$regVal.VerifiedAndReputablePolicyState }
} catch {}

$SacLabel = switch ($SacState) {
    0 { 'OFF（無効）' }
    1 { 'ON（強制適用中）' }
    2 { '評価モード' }
    default { '不明' }
}

Write-Host "------ 環境診断 ------" -ForegroundColor Cyan
Write-Host "  Smart App Control : $SacLabel"
Write-Host "  WSL 3 (wslc.exe)  : $(if ($HasWsl3) { '利用可能' } else { '未導入' })"
Write-Host "  WSL 3 イメージ    : $(if ($Wsl3ImageBuilt) { '構築済み' } else { '未構築' })"
Write-Host "  ネイティブ環境    : $(if ($HasNative) { 'セットアップ済み' } else { '未セットアップ' })"
Write-Host "----------------------" -ForegroundColor Cyan
Write-Host ""

# 実行するセットアップモードを決定
$SelectedMode = $SetupMode
if ($SelectedMode -eq 'ask') {
    if ($Wsl3ImageBuilt -or $HasNative) {
        Write-Host "既に推論環境がセットアップされています。" -ForegroundColor Green
        Write-Host "  [Enter] スキップ（プラグイン更新のみで完了）"
        Write-Host "  [1] WSL 3 コンテナを再ビルド（SAC完全対応）"
        Write-Host "  [2] Windows ネイティブ環境を再セットアップ"
        Write-Host "  [3] 両方セットアップ"
        $ans = (Read-Host "選択してください [Enter=スキップ]").Trim()
        $SelectedMode = switch ($ans) {
            '1' { 'wsl3' }
            '2' { 'native' }
            '3' { 'both' }
            default { 'skip' }
        }
    } else {
        $defaultChoice = if ($HasWsl3) { '1' } else { '2' }
        Write-Host "推論環境（Irodori-TTS）の初回セットアップを行います：" -ForegroundColor Yellow
        Write-Host "  [1] WSL 3 モード（SAC完全対応・Docker不要）$(if ($HasWsl3) { '【おすすめ】' } else { '※要WSL3' })"
        Write-Host "  [2] Windows ネイティブ（dGPU CUDA + iGPU speech.cpp + ffmpeg）$(if (-not $HasWsl3) { '【おすすめ】' } else { '' })"
        Write-Host "  [3] 両方セットアップ"
        Write-Host "  [4] 後で行う（プラグイン登録のみ）"
        $ans = (Read-Host "選択してください [Enter=$defaultChoice]").Trim()
        if (-not $ans) { $ans = $defaultChoice }
        $SelectedMode = switch ($ans) {
            '1' { 'wsl3' }
            '2' { 'native' }
            '3' { 'both' }
            default { 'skip' }
        }
    }
}

function Invoke-Wsl3Setup {
    param([string]$TargetDir)
    if (-not (Test-Path -LiteralPath $WslcPath)) {
        Write-Host "警告: WSL 3 (wslc.exe) が見つかりません。管理者 PowerShell で 'wsl --update' を実行後に再試行してください。" -ForegroundColor Yellow
        return $false
    }

    $hasCuda = $false
    try {
        $null = & nvidia-smi --query-gpu=name --format=csv,noheader 2>$null
        if ($LASTEXITCODE -eq 0) { $hasCuda = $true }
    } catch {}
    $extra = if ($hasCuda) { 'cu128' } else { 'cpu' }

    Write-Host ""
    Write-Host "WSL 3 コンテナイメージを構築します (image=$Wsl3ImageName, backend=$extra)..." -ForegroundColor Cyan
    Write-Progress -Activity "WSL 3 自動セットアップ" -Status "ボリューム準備中..." -PercentComplete 10
    & $WslcPath volume create $Wsl3HfVolume *> $null

    Write-Progress -Activity "WSL 3 自動セットアップ" -Status "コンテナイメージをビルド中（初回は数分かかります）..." -PercentComplete 35
    $dockerfile = Join-Path $TargetDir 'docker\Dockerfile.wsl3'
    & $WslcPath build -f $dockerfile -t $Wsl3ImageName --build-arg "IRODORI_TTS_BACKEND=$extra" --progress plain $TargetDir
    $buildExit = $LASTEXITCODE
    Write-Progress -Activity "WSL 3 自動セットアップ" -Status "完了" -PercentComplete 100 -Completed

    if ($buildExit -ne 0) {
        Write-Host "エラー: WSL 3 イメージのビルドに失敗しました (exit code=$buildExit)。" -ForegroundColor Red
        return $false
    }

    # 配置先 state.json のバックエンドを wsl3 に設定（既存設定は保持）
    $statePath = Join-Path $TargetDir 'state.json'
    $stateObj = @{}
    if (Test-Path -LiteralPath $statePath) {
        try {
            $parsed = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable
            if ($parsed) { $stateObj = $parsed }
        } catch {}
    }
    if (-not $stateObj.ContainsKey('server') -or -not ($stateObj['server'] -is [hashtable])) {
        $stateObj['server'] = @{}
    }
    $stateObj['server']['backend'] = 'wsl3'
    $stateObj | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $statePath -Encoding UTF8

    Write-Host "OK: WSL 3 セットアップ完了（自動で WSL 3 モードに設定しました）！" -ForegroundColor Green
    return $true
}

if ($SelectedMode -eq 'wsl3' -or $SelectedMode -eq 'both') {
    $ok = Invoke-Wsl3Setup -TargetDir $DestDir
    if (-not $ok -and $SelectedMode -eq 'wsl3') {
        Write-Host "※ 後から設定画面（http://127.0.0.1:18765/）でも再実行できます。" -ForegroundColor DarkGray
    }
}

if ($SelectedMode -eq 'native' -or $SelectedMode -eq 'both') {
    Write-Host ""
    Write-Host "配置先フォルダで Windows ネイティブ環境をセットアップします..." -ForegroundColor Cyan
    $DestSetupScript = Join-Path $DestDir 'scripts\setup.ps1'
    & $DestSetupScript
}

Write-Host ""
Write-Host "======================================================" -ForegroundColor Green
Write-Host "  すべて完了しました！" -ForegroundColor Green
Write-Host "  1. わんコメを起動し、「…」→「連携」→「プラグイン」→「再読み込み」"
Write-Host "  2. 「Irodori ボイスクローン読み上げ」を ON にする"
Write-Host "  3. 設定画面を開く: http://127.0.0.1:18765/"
Write-Host "======================================================" -ForegroundColor Green
