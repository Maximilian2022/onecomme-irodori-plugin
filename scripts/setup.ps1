#Requires -Version 7.0
# onecom-irodori 初心者向け自動セットアップスクリプト
# - uv チェック・導入案内
# - Aratako/Irodori-TTS-Server (Python 3.12 + CUDA 12.8 / CPU)
# - nyosegawa/speech.cpp (Windows x64 Vulkan 単一バイナリ: iGPU / dGPU / CPU超軽量推論用)
# - YouTube音声抽出＆BGM除去環境 (runtime/extractor-venv: Python 3.12 + yt-dlp + audio-separator[cpu])

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
$RuntimeDir = Join-Path $RootDir 'runtime'
$ServerDir = Join-Path $RuntimeDir 'Irodori-TTS-Server'
$SpeechDir = Join-Path $RuntimeDir 'speech-cpp'
$ExtractorVenv = Join-Path $RuntimeDir 'extractor-venv'
$VoicesDir = Join-Path $RootDir 'voices'

Write-Host "======================================================" -ForegroundColor Cyan
Write-Host "  onecom-irodori 自動セットアップ" -ForegroundColor Cyan
Write-Host "  わんコメ × Irodori-TTS ボイスクローン読み上げプラグイン" -ForegroundColor Cyan
Write-Host "======================================================" -ForegroundColor Cyan
Write-Host ""

New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
New-Item -ItemType Directory -Force -Path $VoicesDir | Out-Null

# 1. uv の確認（無ければ自動インストール）
Write-Progress -Activity "onecom-irodori セットアップ" -Status "[1/5] uv を確認中..." -PercentComplete 10
Write-Host "[1/5] uv（高速Python環境ツール）を確認中..." -ForegroundColor Yellow
$uvCmd = Get-Command uv -ErrorAction SilentlyContinue
if (-not $uvCmd) {
    Write-Host "  uv が見つからないため、公式インストーラーで導入します..." -ForegroundColor DarkYellow
    try {
        powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
        $env:PATH = "$env:USERPROFILE\.local\bin;$env:USERPROFILE\.cargo\bin;$env:PATH"
        $uvCmd = Get-Command uv -ErrorAction SilentlyContinue
    } catch {
        Write-Host "  uv の自動インストールに失敗しました: $($_.Exception.Message)" -ForegroundColor Red
        exit 1
    }
}
if (-not $uvCmd) {
    Write-Host "  uv のパスが反映されていません。ターミナルを再起動してから再度 setup.bat を実行してください。" -ForegroundColor Red
    exit 1
}
Write-Host "  OK: $(uv --version)" -ForegroundColor Green

# 2. GPU 検出（NVIDIA CUDA が使えるか自動判定）
Write-Progress -Activity "onecom-irodori セットアップ" -Status "[2/5] GPU を確認中..." -PercentComplete 25
Write-Host ""
Write-Host "[2/5] GPU を確認中..." -ForegroundColor Yellow
. (Join-Path $PSScriptRoot 'gpu-support.ps1')
$hasCuda = Test-CudaGpu
try {
    $gpuOut = & nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>$null
    if ($LASTEXITCODE -eq 0 -and $gpuOut) {
        Write-Host "  NVIDIA GPU を検出: $gpuOut" -ForegroundColor Green
        if (-not $hasCuda) { Write-Host "  この GPU は CUDA 版に対応していないため、CPU 版を導入します（speech.cpp (Vulkan) で GPU を使えます）" -ForegroundColor DarkYellow }
    }
} catch {}

$backendExtra = if ($hasCuda) { 'cu128' } else { 'cpu' }
Write-Host "  Irodori-TTS-Server バックエンド: $backendExtra" -ForegroundColor Cyan

# 3. Irodori-TTS-Server の取得と仮想環境構築（Python 3.12 固定）
Write-Progress -Activity "onecom-irodori セットアップ" -Status "[3/5] Irodori-TTS-Server をセットアップ中（初回は数分かかります）..." -PercentComplete 40
Write-Host ""
Write-Host "[3/5] Irodori-TTS-Server をセットアップ中..." -ForegroundColor Yellow
if (-not (Test-Path (Join-Path $ServerDir 'pyproject.toml'))) {
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($gitCmd) {
        Write-Host "  git clone で取得しています..."
        & git clone --depth 1 https://github.com/Aratako/Irodori-TTS-Server.git $ServerDir
    } else {
        Write-Host "  git が無いため ZIP ダウンロードで取得します..."
        $zipPath = Join-Path $RuntimeDir 'irodori-server.zip'
        $extractTmp = Join-Path $RuntimeDir 'irodori-server-tmp'
        Invoke-WebRequest -Uri 'https://github.com/Aratako/Irodori-TTS-Server/archive/refs/heads/main.zip' -OutFile $zipPath
        if (Test-Path $extractTmp) { Remove-Item -Recurse -Force $extractTmp }
        Expand-Archive -Path $zipPath -DestinationPath $extractTmp -Force
        $inner = Get-ChildItem -Path $extractTmp -Directory | Select-Object -First 1
        Move-Item -Path $inner.FullName -Destination $ServerDir -Force
        Remove-Item -Recurse -Force $extractTmp, $zipPath -ErrorAction SilentlyContinue
    }
}

Push-Location $ServerDir
try {
    Write-Host "  Python 3.12 依存パッケージを同期中（初回は数分かかります）..."
    & uv sync --python 3.12 --extra $backendExtra
    if ($LASTEXITCODE -ne 0) {
        throw "uv sync に失敗しました。"
    }
    # uv.lock が固定する irodori-tts は既定の Fast Decoder 形式を読み込めない (KeyError: 'metadata') ため、
    # 動作確認済みのコミットで上書きする（docker/Dockerfile.wsl3 の IRODORI_TTS_COMMIT と揃えること）
    $irodoriTtsCommit = '9e0141e005de46ca8142876872a5cf7fa39fab81'
    & uv pip install --python (Join-Path $ServerDir '.venv\Scripts\python.exe') --no-deps --reinstall-package irodori-tts "irodori-tts @ https://github.com/Aratako/Irodori-TTS/archive/$irodoriTtsCommit.zip"
    if ($LASTEXITCODE -ne 0) {
        throw "Fast Decoder 対応版 irodori-tts の導入に失敗しました。"
    }
    Write-Host "  OK: Irodori-TTS-Server セットアップ完了" -ForegroundColor Green
} finally {
    Pop-Location
}

# 4. speech.cpp (Windows x64 Vulkan) バイナリの自動取得（iGPU負荷ゼロ / CPU軽量モード用）
Write-Progress -Activity "onecom-irodori セットアップ" -Status "[4/5] speech.cpp (Vulkan) をダウンロード中..." -PercentComplete 70
Write-Host ""
Write-Host "[4/5] speech.cpp（iGPU Vulkan / CPU超軽量エンジン）をセットアップ中..." -ForegroundColor Yellow
$speechExe = Join-Path $SpeechDir 'speech.exe'
if (-not (Test-Path $speechExe)) {
    try {
        New-Item -ItemType Directory -Force -Path $SpeechDir | Out-Null
        $release = Invoke-RestMethod -Uri 'https://api.github.com/repos/nyosegawa/speech.cpp/releases/latest' -Headers @{ 'User-Agent' = 'onecom-irodori-setup' }
        $asset = $release.assets | Where-Object { $_.name -match 'windows-x64-vulkan\.zip$' } | Select-Object -First 1
        if ($asset) {
            $zipFile = Join-Path $RuntimeDir $asset.name
            Write-Host "  ダウンロード中: $($asset.name) ($($release.tag_name))"
            Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zipFile
            $tmpDir = Join-Path $RuntimeDir 'speech-cpp-tmp'
            if (Test-Path $tmpDir) { Remove-Item -Recurse -Force $tmpDir }
            Expand-Archive -Path $zipFile -DestinationPath $tmpDir -Force
            $foundExe = Get-ChildItem -Path $tmpDir -Recurse -Filter 'speech.exe' | Select-Object -First 1
            if ($foundExe) {
                Copy-Item -Path (Join-Path $foundExe.Directory.FullName '*') -Destination $SpeechDir -Recurse -Force
                Write-Host "  OK: speech.cpp を導入しました ($speechExe)" -ForegroundColor Green
            } else {
                Write-Host "  警告: アーカイブ内に speech.exe が見つかりませんでした。" -ForegroundColor DarkYellow
            }
            Remove-Item -Recurse -Force $tmpDir, $zipFile -ErrorAction SilentlyContinue
        } else {
            Write-Host "  警告: Windows Vulkan バイナリが見つかりませんでした（iGPUモードは手動導入が必要）。" -ForegroundColor DarkYellow
        }
    } catch {
        Write-Host "  警告: speech.cpp の取得に失敗しました（Irodori-TTS-Server はそのまま利用可能です）: $($_.Exception.Message)" -ForegroundColor DarkYellow
    }
} else {
    Write-Host "  OK: 既に導入済みです ($speechExe)" -ForegroundColor Green
}

# 5. YouTube 音声抽出＋BGM除去用環境（GPUを消費しない CPU 版）
Write-Progress -Activity "onecom-irodori セットアップ" -Status "[5/5] YouTube 音声抽出・BGM除去環境をセットアップ中..." -PercentComplete 88
Write-Host ""
Write-Host "[5/5] YouTube 音声抽出・BGM除去環境をセットアップ中..." -ForegroundColor Yellow
$extractorPython = Join-Path $ExtractorVenv 'Scripts\python.exe'
if (-not (Test-Path $extractorPython)) {
    & uv venv --python 3.12 $ExtractorVenv
}
# diffq は非商用ライセンス (CC BY-NC 4.0) のため除外する。使用する MDX モデルには不要
$extractorOverrides = Join-Path $RuntimeDir 'extractor-overrides.txt'
Set-Content -Path $extractorOverrides -Value "diffq ; python_version < '3'" -Encoding ascii
& uv pip install --python $extractorPython --override $extractorOverrides yt-dlp "audio-separator[cpu]"
if ($LASTEXITCODE -ne 0) {
    Write-Host "  警告: extractor-venv のパッケージ導入で問題が発生しました。YouTube抽出を使わない場合は問題ありません。" -ForegroundColor DarkYellow
} else {
    Write-Host "  OK: YouTube 音声抽出・BGM除去環境の準備完了" -ForegroundColor Green
}

# 初回起動で待たないよう、モデルのダウンロードをここで済ませる
Write-Host "読み上げモデルを準備中（約5GBのダウンロード）..." -ForegroundColor Yellow
$serverPython = Join-Path $ServerDir '.venv\Scripts\python.exe'
$modelSettings = @{
    IRODORI_HF_CHECKPOINT = 'Aratako/Irodori-TTS-v5-Small-MF'
    IRODORI_CODEC_REPO = 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder'
    IRODORI_MODEL_DEVICE = if ($hasCuda) { 'cuda' } else { 'cpu' }
    IRODORI_CODEC_DEVICE = 'cpu'
    IRODORI_MODEL_PRECISION = if ($hasCuda) { 'bf16' } else { 'fp32' }
    IRODORI_CODEC_PRECISION = 'fp32'
}
try {
    foreach ($key in $modelSettings.Keys) { Set-Item "env:$key" $modelSettings[$key] }
    & $serverPython (Join-Path $PSScriptRoot 'prepare_models.py') --server-python $serverPython --extractor-python $extractorPython
    if ($LASTEXITCODE -ne 0) { throw "exit code=$LASTEXITCODE" }
    Write-Host "  OK: 読み上げモデルの準備完了" -ForegroundColor Green
} catch {
    Write-Host "  警告: モデルの準備が終わりませんでした。初回起動時に続きを行います: $($_.Exception.Message)" -ForegroundColor DarkYellow
} finally {
    foreach ($key in $modelSettings.Keys) { Remove-Item "env:$key" -ErrorAction SilentlyContinue }
}
if (Test-Path $speechExe) {
    try {
        & $speechExe pull irodori-tts-v5-mf
        if ($LASTEXITCODE -ne 0) { throw "exit code=$LASTEXITCODE" }
    } catch {
        Write-Host "  警告: speech.cpp 用モデルを取得できませんでした。iGPU / CPU で使うときに自動で取得します: $($_.Exception.Message)" -ForegroundColor DarkYellow
    }
}

# ffmpeg チェック（無ければ runtime\bin へ自動導入を試行）
Write-Host ""
$RuntimeBinDir = Join-Path $RuntimeDir 'bin'
$localFfmpeg = Join-Path $RuntimeBinDir 'ffmpeg.exe'
$ff = Get-Command ffmpeg -ErrorAction SilentlyContinue
if ($ff) {
    Write-Host "ffmpeg 確認 OK: $($ff.Source)" -ForegroundColor Green
} elseif (Test-Path $localFfmpeg) {
    Write-Host "ffmpeg 確認 OK (ローカル): $localFfmpeg" -ForegroundColor Green
} else {
    Write-Progress -Activity "onecom-irodori セットアップ" -Status "ffmpeg を自動ダウンロード中..." -PercentComplete 95
    Write-Host "ffmpeg が見つからないため、runtime\bin へ自動導入します..." -ForegroundColor Yellow
    try {
        New-Item -ItemType Directory -Force -Path $RuntimeBinDir | Out-Null
        $ffZip = Join-Path $RuntimeDir 'ffmpeg-essentials.zip'
        $ffTmp = Join-Path $RuntimeDir 'ffmpeg-tmp'
        Invoke-WebRequest -Uri 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' -OutFile $ffZip
        if (Test-Path $ffTmp) { Remove-Item -Recurse -Force $ffTmp }
        Expand-Archive -Path $ffZip -DestinationPath $ffTmp -Force
        $foundFf = Get-ChildItem -Path $ffTmp -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
        $foundProbe = Get-ChildItem -Path $ffTmp -Recurse -Filter 'ffprobe.exe' | Select-Object -First 1
        if ($foundFf) {
            Copy-Item -Path $foundFf.FullName -Destination (Join-Path $RuntimeBinDir 'ffmpeg.exe') -Force
            if ($foundProbe) {
                Copy-Item -Path $foundProbe.FullName -Destination (Join-Path $RuntimeBinDir 'ffprobe.exe') -Force
            }
            Write-Host "  OK: ffmpeg を導入しました ($localFfmpeg)" -ForegroundColor Green
        } else {
            Write-Host "  警告: アーカイブ内に ffmpeg.exe が見つかりませんでした。" -ForegroundColor DarkYellow
        }
        Remove-Item -Recurse -Force $ffTmp, $ffZip -ErrorAction SilentlyContinue
    } catch {
        Write-Host "  警告: ffmpeg の自動導入に失敗しました（YouTube抽出を使わない場合は問題ありません）: $($_.Exception.Message)" -ForegroundColor DarkYellow
    }
}

Write-Progress -Activity "onecom-irodori セットアップ" -Status "完了！" -PercentComplete 100 -Completed
Write-Host ""
Write-Host "======================================================" -ForegroundColor Green
Write-Host "  セットアップ完了！" -ForegroundColor Green
Write-Host "  次に install-to-onecomme.bat を実行してわんコメへ登録してください。" -ForegroundColor Green
Write-Host "======================================================" -ForegroundColor Green
