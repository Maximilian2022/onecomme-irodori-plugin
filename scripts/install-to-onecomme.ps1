#Requires -Version 7.0
# わんコメ プラグイン登録＆ワンストップセットアップスクリプト（onecom-irodori）
# ※ Node.js の fs.readdirSync(..., { withFileTypes: true }) はジャンクションで
#    isDirectory() が false を返すため、わんコメに確実に認識させるには実フォルダ配置が必須。
param(
    [ValidateSet('ask', 'wsl3', 'native', 'both', 'skip')]
    [string]$SetupMode = 'ask',
    # WSL 3 で使う GPU。igpu はゲーム用 GPU を使わない Intel iGPU 版
    [ValidateSet('ask', 'auto', 'igpu')]
    [string]$Wsl3Device = 'ask'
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
$Wsl3HfVolume = 'onecom-irodori-hf'
$Wsl3ImageBuilt = $false
$Wsl3ImageOutdated = $false

# 保存済みの設定から、使っている版（NVIDIA/CPU 版 or Intel iGPU 版）を判断する
$StatePath = Join-Path $DestDir 'state.json'
$SavedDevice = ''
$UsesDocker = $false
if (Test-Path -LiteralPath $StatePath) {
    try {
        $savedServer = (Get-Content -LiteralPath $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable)['server']
        if ($savedServer) {
            $SavedDevice = [string]$savedServer['computeDevice']
            $UsesDocker = $savedServer['backend'] -eq 'docker'
        }
    } catch {}
}

function Get-Wsl3Variant {
    param([bool]$UseIgpu)
    if ($UseIgpu) { return @{ Image = 'onecom-irodori:igpu'; Dockerfile = 'docker\Dockerfile.wsl3-igpu' } }
    return @{ Image = 'onecom-irodori:latest'; Dockerfile = 'docker\Dockerfile.wsl3' }
}

if ($HasWsl3) {
    try {
        $variant = Get-Wsl3Variant -UseIgpu ($SavedDevice -eq 'igpu')
        $imgOut = & $WslcPath image inspect $variant.Image 2>$null
        if ($LASTEXITCODE -eq 0 -and $imgOut) {
            $Wsl3ImageBuilt = $true
            # イメージの LABEL と、新しい Dockerfile が求める版を比べる（ラベルのない古いイメージは 0）
            $labels = (($imgOut -join "`n") | ConvertFrom-Json -AsHashtable -NoEnumerate)[0]['Config']['Labels']
            $currentRev = if ($labels) { [int]$labels['onecom-irodori.revision'] } else { 0 }
            $dockerText = Get-Content -LiteralPath (Join-Path $DestDir $variant.Dockerfile) -Raw
            if ($dockerText -match '(?m)^LABEL onecom-irodori\.revision="(\d+)"') {
                $Wsl3ImageOutdated = $currentRev -lt [int]$Matches[1]
            }
        }
    } catch {}
}

# Docker Desktop を選んでいる人には、WSL 3 のイメージの作り直しをすすめない（Docker 側は設定画面で案内する）
if ($UsesDocker) { $Wsl3ImageOutdated = $false }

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
Write-Host "  WSL 3 イメージ    : $(if (-not $Wsl3ImageBuilt) { '未構築' } elseif ($Wsl3ImageOutdated) { '作り直しが必要（古い版）' } else { '構築済み（最新）' })"
Write-Host "  ネイティブ環境    : $(if ($HasNative) { 'セットアップ済み' } else { '未セットアップ' })"
Write-Host "----------------------" -ForegroundColor Cyan
Write-Host ""

# 実行するセットアップモードを決定
$SelectedMode = $SetupMode
if ($SelectedMode -eq 'ask') {
    if ($Wsl3ImageBuilt -or $HasNative -or $UsesDocker) {
        if ($Wsl3ImageOutdated) {
            Write-Host "今回の更新では、WSL 3 コンテナイメージの作り直しが必要です。" -ForegroundColor Yellow
            Write-Host "  [Enter] 作り直す（おすすめ）"
            Write-Host "  [0] スキップ（プラグイン更新のみ。後から設定画面でも作り直せます）"
        } else {
            Write-Host "既に推論環境がセットアップされています。" -ForegroundColor Green
            Write-Host "  [Enter] スキップ（プラグイン更新のみで完了）"
        }
        Write-Host "  [1] WSL 3 コンテナを再ビルド"
        Write-Host "  [2] Windows ネイティブ環境を再セットアップ"
        Write-Host "  [3] 両方セットアップ"
        $ans = (Read-Host "選択してください").Trim()
        if (-not $ans -and $Wsl3ImageOutdated) { $ans = '1' }
        $SelectedMode = switch ($ans) {
            '1' { 'wsl3' }
            '2' { 'native' }
            '3' { 'both' }
            default { 'skip' }
        }
    } else {
        # SAC が有効だと、ネイティブ環境の Python や speech.exe は Windows に止められる
        $PreferWsl3 = $HasWsl3 -or $SacState -in @(1, 2)
        $defaultChoice = if ($PreferWsl3) { '1' } else { '2' }
        Write-Host "推論環境（Irodori-TTS）の初回セットアップを行います：" -ForegroundColor Yellow
        Write-Host "  [1] WSL 3 モード（SAC が有効でも使えます。Docker は不要です）$(if ($PreferWsl3) { '【おすすめ】' })$(if (-not $HasWsl3) { '※WSL 3 の導入から行います' })"
        Write-Host "  [2] Windows ネイティブ（dGPU CUDA + iGPU speech.cpp + ffmpeg）$(if ($SacState -eq 1) { '※SAC が有効なため、動作しない可能性があります' } elseif (-not $PreferWsl3) { '【おすすめ】' })"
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

if ($SacState -eq 1 -and $SetupMode -eq 'ask' -and $SelectedMode -in @('native', 'both')) {
    Write-Host ""
    Write-Host "Smart App Control が有効です。ネイティブ環境は、導入できても Windows に起動を止められる可能性があります。" -ForegroundColor Yellow
    if ((Read-Host "ネイティブ環境も導入しますか？ [y/N]").Trim() -notmatch '^[yY]') {
        $SelectedMode = if ($SelectedMode -eq 'both') { 'wsl3' } else { 'skip' }
    }
}

# 読み上げに必要なものが揃わないまま終わるとき、最後に案内する内容
$PendingMessage = ''

if ($SelectedMode -in @('wsl3', 'both')) {
    # 導入直後で再起動していない PC では、wslc.exe があっても動かない
    if ($HasWsl3) {
        & $WslcPath images *> $null
        $HasWsl3 = $LASTEXITCODE -eq 0
    }
    if (-not $HasWsl3) {
        Write-Host ""
        Write-Host "WSL 3 を導入します。管理者の確認画面が出たら「はい」を選んでください（数分かかります）..." -ForegroundColor Cyan
        & (Join-Path $PSScriptRoot 'install-wsl3.ps1')
        $wslExit = $LASTEXITCODE
        $HasWsl3 = $wslExit -eq 0
        if ($HasWsl3) {
            Write-Host "OK: WSL 3 の導入完了" -ForegroundColor Green
        } elseif ($wslExit -eq 2) {
            $PendingMessage = "WSL 3 を使うには Windows の再起動が必要です。再起動した後、もう一度 install-to-onecomme.bat を実行してください。"
        } else {
            $PendingMessage = "WSL 3 を導入できませんでした。もう一度 install-to-onecomme.bat を実行し、管理者の確認画面で「はい」を選んでください。"
        }
    }
}

. (Join-Path $PSScriptRoot 'gpu-support.ps1')
$HasCuda = Test-CudaGpu

# Intel iGPU がある PC では、ゲーム用 GPU を使わない iGPU 版も選べる（既定は現在の設定）
$UseIgpu = $Wsl3Device -eq 'igpu'
if ($SelectedMode -in @('wsl3', 'both') -and $HasWsl3 -and $Wsl3Device -eq 'ask') {
    $hasIntelIgpu = [bool](Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match 'Intel' -and $_.Name -notmatch 'Arc\(TM\) [AB]\d' })
    if ($hasIntelIgpu) {
        $defaultGpu = if ($SavedDevice -eq 'igpu' -or (-not $HasCuda -and (Test-ModernIntelIgpu))) { '2' } else { '1' }
        Write-Host ""
        Write-Host "WSL 3 で使う GPU を選んでください：" -ForegroundColor Yellow
        Write-Host "  [1] 自動（$(if ($HasCuda) { 'NVIDIA GPU を使用' } else { '対応する NVIDIA GPU が無いため CPU を使用' })）"
        Write-Host "  [2] Intel iGPU（ゲーム優先。ゲーム用 GPU を使いません）"
        $gpuAns = (Read-Host "選択してください [Enter=$defaultGpu]").Trim()
        if (-not $gpuAns) { $gpuAns = $defaultGpu }
        $UseIgpu = $gpuAns -eq '2'
    }
}

function Invoke-Wsl3Setup {
    param([string]$TargetDir, [bool]$UseIgpu = $false)
    $extra = if ($UseIgpu) { 'igpu' } elseif ($HasCuda) { 'cu128' } else { 'cpu' }
    $variant = Get-Wsl3Variant -UseIgpu $UseIgpu
    $Wsl3ImageName = $variant.Image

    Write-Host ""
    Write-Host "WSL 3 コンテナイメージを構築します (image=$Wsl3ImageName, backend=$extra)..." -ForegroundColor Cyan
    Write-Progress -Activity "WSL 3 自動セットアップ" -Status "ボリューム準備中..." -PercentComplete 10
    & $WslcPath volume create $Wsl3HfVolume *> $null

    Write-Progress -Activity "WSL 3 自動セットアップ" -Status "コンテナイメージをビルド中（初回は数分かかります）..." -PercentComplete 35
    $dockerfile = Join-Path $TargetDir $variant.Dockerfile
    & $WslcPath build -f $dockerfile -t $Wsl3ImageName --build-arg "IRODORI_TTS_BACKEND=$extra" --progress plain $TargetDir | Out-Host # 戻り値に出力を混ぜない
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
    if ($UseIgpu) {
        $stateObj['server']['computeDevice'] = 'igpu'
    } elseif ($stateObj['server']['computeDevice'] -eq 'igpu') {
        $stateObj['server']['computeDevice'] = 'auto'
    }
    $stateObj | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $statePath -Encoding UTF8

    # 初回起動で待たないよう、モデルのダウンロードと GPU の初回コンパイルをここで済ませる
    # （設定は src/server-manager.js の buildWsl3RunArgs と揃えること）
    Write-Host ""
    Write-Host "読み上げモデルを準備します（約5GBのダウンロード。iGPU 版は初回コンパイルに10分ほどかかります）..." -ForegroundColor Cyan
    $checkpoint = $stateObj['server']['hfCheckpoint'] ?? 'Aratako/Irodori-TTS-v5-Small-MF'
    $codecRepo = $stateObj['server']['codecRepo'] ?? 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder'
    $useGpu = $extra -ne 'cpu'
    $modelDevice = if ($UseIgpu) { 'xpu' } elseif ($useGpu) { 'auto' } else { 'cpu' }
    $prepArgs = @('run', '--rm', '--name', 'onecom-irodori-tts-setup')
    if ($useGpu) { $prepArgs += @('--gpus', 'all') }
    $prepArgs += @('-v', "$(Join-Path $TargetDir 'scripts'):/app/plugin-scripts", '-v', "${Wsl3HfVolume}:/root/.cache/huggingface")
    foreach ($pair in @(
        "IRODORI_HF_CHECKPOINT=$checkpoint", "IRODORI_CODEC_REPO=$codecRepo",
        "IRODORI_MODEL_DEVICE=$modelDevice", "IRODORI_CODEC_DEVICE=$(if ($UseIgpu) { 'xpu' } else { 'cpu' })",
        "IRODORI_MODEL_PRECISION=$(if ($useGpu) { 'bf16' } else { 'fp32' })", 'IRODORI_CODEC_PRECISION=fp32',
        'IRODORI_SDPA_CUDNN=0', "IRODORI_EMPTY_CACHE_INTERVAL=$(if ($UseIgpu) { 0 } else { 5 })",
        'AUDIO_SEPARATOR_MODEL_DIR=/root/.cache/huggingface/audio-separator-models'
    )) { $prepArgs += @('-e', $pair) }
    $prepArgs += @('--entrypoint', 'python3', $Wsl3ImageName, '/app/plugin-scripts/prepare_models.py')
    $prepareError = ''
    & $WslcPath @prepArgs 2>&1 | ForEach-Object {
        $line = "$_"
        if ($line -match '^PREPARE:(\d+):(.*)$') {
            Write-Progress -Activity "読み上げモデルの準備" -Status $Matches[2] -PercentComplete ([int]$Matches[1])
        } elseif ($line -match '^PREPARE_ERROR:(.*)$') {
            $prepareError = $Matches[1]
        }
    }
    $prepareExit = $LASTEXITCODE
    Write-Progress -Activity "読み上げモデルの準備" -Completed
    if ($prepareExit -eq 0) {
        Write-Host "OK: 読み上げモデルの準備完了" -ForegroundColor Green
    } else {
        Write-Host "警告: モデルの準備が終わりませんでした。初回起動時に続きを行います。$prepareError" -ForegroundColor Yellow
    }

    Write-Host "OK: WSL 3 セットアップ完了（自動で WSL 3 モードに設定しました）！" -ForegroundColor Green
    return $true
}

if ($SelectedMode -in @('wsl3', 'both') -and $HasWsl3) {
    if (-not (Invoke-Wsl3Setup -TargetDir $DestDir -UseIgpu $UseIgpu)) {
        $PendingMessage = "WSL 3 のセットアップが終わっていません。上のエラーを確認し、もう一度実行してください（設定画面からも実行できます）。"
    }
}

if ($SelectedMode -eq 'native' -or $SelectedMode -eq 'both') {
    Write-Host ""
    Write-Host "配置先フォルダで Windows ネイティブ環境をセットアップします..." -ForegroundColor Cyan
    $DestSetupScript = Join-Path $DestDir 'scripts\setup.ps1'
    & $DestSetupScript
}

if ($SelectedMode -eq 'skip' -and -not $Wsl3ImageBuilt -and -not $HasNative -and -not $UsesDocker) {
    $PendingMessage = "読み上げを使うには、もう一度 install-to-onecomme.bat を実行するか、設定画面（http://127.0.0.1:18765/）からセットアップしてください。"
}

Write-Host ""
if ($PendingMessage) {
    Write-Host "プラグインの登録は完了しましたが、読み上げの準備が残っています。" -ForegroundColor Yellow
    Write-Host $PendingMessage -ForegroundColor Yellow
    exit 0
}
Write-Host "======================================================" -ForegroundColor Green
Write-Host "  すべて完了しました！" -ForegroundColor Green
Write-Host "  1. わんコメを起動し（起動中なら、終了してから起動し直し）、「…」→「連携」→「プラグイン」を開く"
Write-Host "  2. 「Irodori ボイスクローン読み上げ」を ON にする"
Write-Host "  3. 設定画面を開く: http://127.0.0.1:18765/"
Write-Host "======================================================" -ForegroundColor Green
