'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { ensureDir, safeUnlink, privateText } = require('./utils');
const { ruleVoices } = require('./voice-rules');
const { selectVulkanDevice } = require('./hardware-detector');
const { detectSacBlockError, detectSacExitCode, resolveWslcPath } = require('./sac-detector');
const { containerRuntime, isContainerBackend, startDockerDesktop } = require('./container-runtime');
const { isFixedStepModel, isPddCheckpoint, resolveModelSetup, resolveWsl3Image, WSL3_BGM_MODEL_DIR } = require('./config');
const { isCudaGpu } = require('./hardware-detector');

// ログが途絶えてから起動失敗とみなすまでの時間（モデル取得中は長めに待つ）
const BOOT_IDLE_LIMIT_MS = 5 * 60 * 1000;
const DOWNLOAD_IDLE_LIMIT_MS = 30 * 60 * 1000;

const VOICE_AUDIO_EXTS = new Set(['.flac', '.mp3', '.m4a', '.ogg', '.opus', '.aac', '.webm']);

// 起動時に先に読み込む声の上限（人ごとの声が多いときに、起動直後のコメントを待たせないため）
const MAX_PREPARED_VOICES = 10;

/**
 * Irodori-TTS 推論バックエンド（WSL 3 / Docker Desktop / Irodori-TTS-Server / speech.cpp）の
 * ライフサイクル・自動起動・確実な自動停止・起動進捗・ウォームアップ・SAC検知を管理するクラス
 */
class ServerManager extends EventEmitter {
  constructor({
    pluginDir,
    configManager,
    logger,
    hardwareDetector = null,
    sacDetector = null,
    ttsClient = null,
  }) {
    super();
    this.pluginDir = pluginDir;
    this.configManager = configManager;
    this.logger = logger;
    this.hardwareDetector = hardwareDetector;
    this.sacDetector = sacDetector;
    this.ttsClient = ttsClient;

    this.runtimeDir = path.join(pluginDir, 'runtime');
    this.voicesDir = path.join(pluginDir, 'voices');
    this.voiceCacheDir = path.join(this.runtimeDir, 'voice-cache');
    this.pidFile = path.join(this.runtimeDir, 'server.pid');

    this.state = 'stopped'; // 'stopped' | 'starting' | 'ready' | 'stopping' | 'error' | 'not_installed'
    this.bootPhase = 'idle'; // 'idle' | 'starting' | 'downloading' | 'loading' | 'warming_up' | 'ready'
    this.lastLogLine = '';
    this.lastError = '';
    this.sacBlocked = false;
    this.sacBlockDetail = null;

    this.process = null;
    this.pid = null;
    this.startedAt = null;
    this.activeBackend = 'irodori-server'; // 'wsl3' | 'docker' | 'irodori-server' | 'speech-cpp'
    this.activeContainerName = '';
    this.activeRuntime = null; // コンテナを操作するコマンド
    this.effectiveDevice = 'dgpu';
    this.deviceReason = '';
    this.fallbackUsed = false;
    this.modelSetup = null;
    this.warmedUp = false;
    this.warmupMs = null;

    this._healthTimer = null;
    this._startingPromise = null;
    this._stopCount = 0; // 環境検出中に停止された起動処理を中止するための世代番号
    this._lastActivityAt = 0;
    this._stoppingPromise = null;
    this._manualStop = false;
    this.recovering = false; // GPU エラーからの自動再起動中
    this._recoveries = [];
    if (ttsClient) ttsClient.onServerError = (body) => this._handleSynthesisError(body);
  }

  /**
   * GPU が失われるとサーバーは生きたまま合成だけ失敗し続けるので、自動で再起動する
   * @returns {boolean} 再起動するなら true（呼び出し側は復帰後に再試行できる）
   */
  _handleSynthesisError(body) {
    if (!/DEVICE_LOST/i.test(String(body || ''))) return false;
    if (this.recovering) return true;
    if (this.state !== 'ready') return false;
    const now = Date.now();
    this._recoveries = this._recoveries.filter((t) => now - t < 10 * 60 * 1000);
    if (this._recoveries.length >= 3) {
      this._setState('error', 'GPU エラーが繰り返し発生しています。サーバーを停止し、別のデバイスを選択してください。');
      return false;
    }
    this._recoveries.push(now);
    this.recovering = true;
    this.logger.warn('GPU エラー (DEVICE_LOST) を検出したため、TTS サーバーを自動で再起動します。');
    this.restart()
      .catch((err) => this.logger.error(`自動再起動に失敗しました: ${err.message}`))
      .finally(() => { this.recovering = false; });
    return true;
  }

  getServerDir(cfg = this.configManager.get()) {
    if (cfg.server && cfg.server.serverDir) {
      return path.resolve(cfg.server.serverDir);
    }
    return path.join(this.runtimeDir, 'Irodori-TTS-Server');
  }

  getSpeechExePath(cfg = this.configManager.get()) {
    if (cfg.server && cfg.server.speechExePath) {
      return path.resolve(cfg.server.speechExePath);
    }
    return path.join(this.runtimeDir, 'speech-cpp', process.platform === 'win32' ? 'speech.exe' : 'speech');
  }

  resolveIrodoriLaunch(cfg = this.configManager.get()) {
    const serverDir = this.getServerDir(cfg);
    const venvPythonWin = path.join(serverDir, '.venv', 'Scripts', 'python.exe');
    const venvPythonPosix = path.join(serverDir, '.venv', 'bin', 'python');
    const host = cfg.ttsHost || '127.0.0.1';
    const port = String(cfg.ttsPort || 18088);

    if (fs.existsSync(venvPythonWin)) {
      return {
        command: venvPythonWin,
        args: ['-m', 'irodori_openai_tts', '--host', host, '--port', port],
        cwd: serverDir,
        mode: 'venv-python',
      };
    }
    if (fs.existsSync(venvPythonPosix)) {
      return {
        command: venvPythonPosix,
        args: ['-m', 'irodori_openai_tts', '--host', host, '--port', port],
        cwd: serverDir,
        mode: 'venv-python',
      };
    }
    if (fs.existsSync(path.join(serverDir, 'pyproject.toml'))) {
      return {
        command: 'uv',
        args: ['run', '--no-sync', 'python', '-m', 'irodori_openai_tts', '--host', host, '--port', port],
        cwd: serverDir,
        mode: 'uv-fallback',
      };
    }
    return null;
  }

  getInstallInfo(cfg = this.configManager.get()) {
    const serverDir = this.getServerDir(cfg);
    const venvPython = path.join(serverDir, '.venv', 'Scripts', 'python.exe');
    const extractorPython = path.join(this.runtimeDir, 'extractor-venv', 'Scripts', 'python.exe');
    const speechExePath = this.getSpeechExePath(cfg);
    const sacCached = this.sacDetector ? this.sacDetector.getCached() : null;

    const serverExists = fs.existsSync(path.join(serverDir, 'pyproject.toml'));
    const serverVenvExists = fs.existsSync(venvPython);
    const speechCppInstalled = fs.existsSync(speechExePath);
    const extractorVenvExists = fs.existsSync(extractorPython);
    const wsl3Available = sacCached ? Boolean(sacCached.wsl3.available) : Boolean(resolveWslcPath());
    const wsl3ImageBuilt = sacCached ? Boolean(sacCached.wsl3.imageBuilt) : false;
    const dockerInstalled = Boolean(sacCached?.docker?.installed);
    const dockerImageBuilt = Boolean(sacCached?.docker?.imageBuilt);

    return {
      serverDir,
      serverExists,
      serverVenvExists,
      installed: serverExists && serverVenvExists,
      speechExePath,
      speechCppInstalled,
      extractorVenvExists,
      wsl3Available,
      wsl3ImageBuilt,
      dockerInstalled,
      dockerImageBuilt,
      readyToLaunch: Boolean(
        wsl3ImageBuilt ||
        dockerImageBuilt ||
        this.resolveIrodoriLaunch(cfg) ||
        speechCppInstalled
      ),
    };
  }

  /**
   * 使う GPU に合わせて、モデルとデコーダーの組み合わせを決める
   */
  _modelSetup(cfg, hw, { useGpu, igpu = false }) {
    const gpus = ((hw || this.hardwareDetector?.getCached())?.dgpus || []).filter(isCudaGpu);
    return resolveModelSetup(cfg.server, {
      cuda: useGpu && !igpu,
      igpu: useGpu && igpu,
      memoryMiB: Math.max(0, ...gpus.map((gpu) => gpu.memoryMiB || 0)),
    });
  }

  buildEnv(cfg = this.configManager.get(), baseEnv = process.env, modelDeviceOverride = null, hw = null) {
    const env = { ...baseEnv };
    const s = cfg.server || {};
    const rawModelDevice = modelDeviceOverride || (['auto', 'cuda', 'cpu'].includes(s.modelDevice) ? s.modelDevice : 'auto');
    const { checkpoint, codecRepo, codecDevice } = this._modelSetup(cfg, hw, { useGpu: rawModelDevice === 'cuda' });
    const codecPrecision = codecDevice === 'cpu' ? 'fp32' : (s.codecPrecision || 'fp32');
    const modelPrecision = rawModelDevice === 'cpu' ? 'fp32' : (s.modelPrecision || 'bf16');

    env.PYTHONUNBUFFERED = '1';
    env.PYTHONIOENCODING = 'utf-8';
    env.IRODORI_HOST = cfg.ttsHost || '127.0.0.1';
    env.IRODORI_PORT = String(cfg.ttsPort || 18088);
    env.IRODORI_HF_CHECKPOINT = checkpoint;
    env.IRODORI_CODEC_REPO = codecRepo;
    env.IRODORI_MODEL_NAME = 'irodori-tts';
    env.IRODORI_MODEL_DEVICE = rawModelDevice;
    env.IRODORI_CODEC_DEVICE = codecDevice;
    env.IRODORI_MODEL_PRECISION = modelPrecision;
    env.IRODORI_CODEC_PRECISION = codecPrecision;
    env.IRODORI_PRELOAD = s.preload ? 'true' : 'false';
    env.IRODORI_MAX_CONCURRENT_SYNTHESIS = '1';
    env.IRODORI_MAX_BATCH_SIZE = '1';
    env.IRODORI_SDPA_CUDNN = String(s.sdpaCudnn === '1' ? '1' : '0');
    env.IRODORI_EMPTY_CACHE_INTERVAL = String(
      Number.isFinite(Number(s.emptyCacheInterval)) ? Number(s.emptyCacheInterval) : 5
    );
    env.IRODORI_VOICES_DIR = this.voicesDir;
    env.IRODORI_ALLOW_NO_REF_VOICE = 'true';
    env.IRODORI_DEFAULT_RESPONSE_FORMAT = 'wav';
    env.IRODORI_DEFAULT_CHUNKING_ENABLED = cfg.chunkingEnabled ? 'true' : 'false';

    if (Number(cfg.numSteps) > 0) {
      env.IRODORI_DEFAULT_NUM_STEPS = String(Math.round(Number(cfg.numSteps)));
    } else {
      delete env.IRODORI_DEFAULT_NUM_STEPS;
    }

    return env;
  }

  /**
   * WSL 3 (`wslc.exe`) と Docker Desktop で共通の `run` 引数配列を構築する
   * @param {boolean} [prepare] true なら、本番と同じ設定でモデルの事前準備だけを行う引数にする
   */
  buildWsl3RunArgs(cfg = this.configManager.get(), hw = null, useGpu = true, prepare = false) {
    const s = cfg.server || {};
    const containerName = s.wsl3ContainerName || 'onecom-irodori-tts';
    const imageName = resolveWsl3Image(s);
    const useIgpu = useGpu && s.computeDevice === 'igpu' && s.backend !== 'docker';
    const hfVolume = s.wsl3HfVolume || 'onecom-irodori-hf';
    const host = cfg.ttsHost || '127.0.0.1';
    const port = cfg.ttsPort || 18088;

    const { checkpoint, codecRepo, codecDevice } = this._modelSetup(cfg, hw, { useGpu, igpu: useIgpu });
    const pdd = isPddCheckpoint(checkpoint);
    const modelDevice = useIgpu ? 'xpu' : (useGpu ? (s.modelDevice === 'cpu' ? 'cpu' : 'auto') : 'cpu');
    const codecPrecision = codecDevice === 'cpu' ? 'fp32' : (s.codecPrecision || 'fp32');
    const modelPrecision = modelDevice === 'cpu' ? 'fp32' : (s.modelPrecision || 'bf16');

    const args = ['run', '--rm', '--name', prepare ? `${containerName}-setup` : containerName];
    if (useGpu) {
      args.push('--gpus', 'all');
    }
    if (prepare || pdd) args.push('-v', `${path.join(this.pluginDir, 'scripts')}:/app/plugin-scripts`);
    if (prepare) {
      args.push('-e', `AUDIO_SEPARATOR_MODEL_DIR=${WSL3_BGM_MODEL_DIR}`);
    } else {
      args.push('-p', `${host}:${port}:8088`);
      args.push('-v', `${this.voicesDir}:/app/voices`);
    }
    args.push('-v', `${hfVolume}:/root/.cache/huggingface`);

    const envPairs = {
      IRODORI_HOST: '0.0.0.0',
      IRODORI_PORT: '8088',
      IRODORI_VOICES_DIR: '/app/voices',
      IRODORI_HF_CHECKPOINT: checkpoint,
      IRODORI_CODEC_REPO: codecRepo,
      IRODORI_MODEL_NAME: 'irodori-tts',
      IRODORI_MODEL_DEVICE: modelDevice,
      IRODORI_CODEC_DEVICE: codecDevice,
      IRODORI_MODEL_PRECISION: modelPrecision,
      IRODORI_CODEC_PRECISION: codecPrecision,
      IRODORI_PRELOAD: s.preload ? 'true' : 'false',
      IRODORI_MAX_CONCURRENT_SYNTHESIS: '1',
      IRODORI_MAX_BATCH_SIZE: '1',
      IRODORI_SDPA_CUDNN: String(s.sdpaCudnn === '1' ? '1' : '0'),
      // iGPU (XPU) でキャッシュ解放を行うと GPU が DEVICE_LOST になり、以後すべて失敗するため常に無効
      IRODORI_EMPTY_CACHE_INTERVAL: useIgpu ? '0' : String(
        Number.isFinite(Number(s.emptyCacheInterval)) ? Number(s.emptyCacheInterval) : 5
      ),
      IRODORI_ALLOW_NO_REF_VOICE: 'true',
      IRODORI_DEFAULT_RESPONSE_FORMAT: 'wav',
      IRODORI_DEFAULT_CHUNKING_ENABLED: cfg.chunkingEnabled ? 'true' : 'false',
    };
    if (Number(cfg.numSteps) > 0) {
      envPairs.IRODORI_DEFAULT_NUM_STEPS = String(Math.round(Number(cfg.numSteps)));
    }
    for (const [k, v] of Object.entries(envPairs)) {
      args.push('-e', `${k}=${v}`);
    }
    if (prepare || pdd) args.push('--entrypoint', 'python3');
    args.push(imageName);
    if (prepare) args.push('/app/plugin-scripts/prepare_models.py');
    else if (pdd) args.push('/app/plugin-scripts/irodori_server.py', '--host', '0.0.0.0', '--port', '8088');
    return args;
  }

  prepareSpeechVoiceArgs(speechExe, model, voicesDir = this.voicesDir, allowExec = true) {
    if (!fs.existsSync(voicesDir)) return [];
    const args = [];
    const modelCacheDir = path.join(this.voiceCacheDir, model.replace(/[^a-zA-Z0-9._\-]/g, '_'));
    let files = [];
    try {
      files = fs.readdirSync(voicesDir, { withFileTypes: true });
    } catch {
      return [];
    }

    for (const entry of files) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (ext !== '.wav') {
        if (VOICE_AUDIO_EXTS.has(ext)) {
          this.logger.warn(`speech.cpp は WAV の参照音声のみ対応のため「${privateText(entry.name)}」は使えません。設定画面から登録し直すと WAV に変換されます。`);
        }
        continue;
      }
      const id = path.basename(entry.name, ext);
      const wavPath = path.join(voicesDir, entry.name);
      let refPath = wavPath;

      if (allowExec && speechExe && fs.existsSync(speechExe)) {
        try {
          ensureDir(modelCacheDir);
          const cachePath = path.join(modelCacheDir, `${id}.voice.gguf`);
          const wavStat = fs.statSync(wavPath);
          const needBuild = !fs.existsSync(cachePath) || fs.statSync(cachePath).mtimeMs < wavStat.mtimeMs;
          if (needBuild) {
            this.logger.info(`speech.cpp 参照音声キャッシュを作成中: ${privateText(id)} → .voice.gguf`);
            execFileSync(speechExe, ['voice', model, wavPath, cachePath], {
              timeout: 60000,
              windowsHide: true,
              stdio: 'ignore',
            });
          }
          if (fs.existsSync(cachePath)) {
            refPath = cachePath;
          }
        } catch (err) {
          this.logger.warn(`参照音声キャッシュ作成失敗のため元WAVを使用します (${privateText(id)}): ${err.message}`);
          refPath = wavPath;
        }
      }

      args.push('--add-voice', `${id}=${refPath}`);
    }
    return args;
  }

  /** Docker Desktop で動かすときの実行内容。GPU は、WSL 2 で動く Docker Desktop の NVIDIA GPU だけを使える */
  _dockerPlan(cfg, hardware, { docker, hasCuda, unsupportedDgpu }) {
    const s = cfg.server;
    const wantsIgpu = s.computeDevice === 'igpu';
    const useGpu = s.wsl3UseGpu === 'always' || (s.wsl3UseGpu !== 'never' && s.computeDevice !== 'cpu' && !wantsIgpu && hasCuda);
    const plan = {
      activeBackend: 'docker',
      effectiveDevice: useGpu ? 'dgpu' : 'cpu',
      fallbackUsed: wantsIgpu,
      containerName: s.wsl3ContainerName || 'onecom-irodori-tts',
      command: null,
      args: [],
      cwd: this.pluginDir,
      env: process.env,
    };
    const problem = !docker.installed
      ? 'Docker Desktop が見つかりません。導入するか、ほかの推論バックエンドを選んでください。'
      : !docker.running
        ? 'Docker Desktop を起動できませんでした。Docker Desktop の画面で状態を確認し、もう一度「起動」を押してください。'
        : !docker.wsl2
          ? 'Docker Desktop が WSL 2 以外で動いています。Docker Desktop の設定の「Virtual Machine Manager」で WSL 2 を選んでください。'
          : !docker.imageBuilt
            ? 'Docker Desktop のイメージがまだありません。「省負荷・GPU」タブの「Docker Desktop 環境を自動セットアップ」を実行してください。'
            : '';
    if (problem) return { ...plan, fallbackUsed: false, deviceReason: problem };

    const runtime = containerRuntime('docker', docker.dockerPath);
    return {
      ...plan,
      deviceReason: wantsIgpu
        ? 'Docker Desktop では内蔵 GPU を使えないため、CPU で起動します。内蔵 GPU を使うには、WSL 3 を選んでください。'
        : !useGpu && unsupportedDgpu && s.computeDevice !== 'cpu'
          ? `${unsupportedDgpu} は CUDA 版に対応していないため、Docker Desktop のコンテナを CPU で起動します。`
          : `Docker Desktop のコンテナ (${useGpu ? 'NVIDIA GPU' : 'CPU'}) で起動します。`,
      command: runtime.command,
      runtime,
      args: runtime.args(this.buildWsl3RunArgs(cfg, hardware, useGpu)),
      modelSetup: this._modelSetup(cfg, hardware, { useGpu }),
      env: runtime.env,
    };
  }

  resolveExecutionPlan(cfg = this.configManager.get(), hw = null, installOverride = null, sacOverride = null) {
    const s = cfg.server || {};
    const requestedBackend = s.backend || 'auto';
    const requestedDevice = s.computeDevice || 'auto';
    const install = installOverride || this.getInstallInfo(cfg);
    const hardware = hw || { dgpus: [], igpus: [], vulkanDevices: [] };
    const sacInfo = sacOverride || (this.sacDetector ? this.sacDetector.getCached() : null) || {
      sac: { state: 'unknown' },
      wsl3: { available: false, wslcPath: null, imageBuilt: false },
    };

    const hasDgpu = Array.isArray(hardware.dgpus) && hardware.dgpus.length > 0;
    const hasCuda = hasDgpu && hardware.dgpus.some(isCudaGpu);
    // AMD や GTX 10 シリーズ以前。CUDA 版は動かないため、speech.cpp (Vulkan) か CPU を使う
    const unsupportedDgpu = hasDgpu && !hasCuda ? hardware.dgpus[0].name : '';
    const hasIgpu = Array.isArray(hardware.igpus) && hardware.igpus.length > 0;

    if (requestedBackend === 'docker') {
      return this._dockerPlan(cfg, hardware, { docker: sacInfo.docker || {}, hasCuda, unsupportedDgpu });
    }

    // WSL 3 コンテナモード判定（明示指定、または SAC ON + イメージ構築済みで自動優先）
    const autoPreferWsl3 =
      requestedBackend === 'auto' &&
      sacInfo.sac?.state === 'on' &&
      // SAC 有効時は未署名の speech.exe が必ず止められるため、iGPU は未構築でも WSL 3 へ案内する
      (sacInfo.wsl3?.imageBuilt || requestedDevice === 'igpu' || unsupportedDgpu);

    if (requestedBackend === 'wsl3' || autoPreferWsl3) {
      const wslcPath = sacInfo.wsl3?.wslcPath || resolveWslcPath();
      const useGpu =
        s.wsl3UseGpu === 'always'
          ? true
          : s.wsl3UseGpu === 'never' || requestedDevice === 'cpu'
            ? false
            : (requestedDevice === 'igpu' ? hasIgpu : hasCuda);
      const effectiveDevice = useGpu ? (requestedDevice === 'igpu' ? 'igpu' : 'dgpu') : 'cpu';
      const gpuLabel = effectiveDevice === 'igpu' ? 'Intel iGPU' : 'NVIDIA GPU';

      if (!wslcPath || !sacInfo.wsl3?.imageBuilt) {
        return {
          activeBackend: 'wsl3',
          effectiveDevice,
          fallbackUsed: false,
          containerName: s.wsl3ContainerName || 'onecom-irodori-tts',
          deviceReason: !wslcPath
            ? 'WSL 3 (wslc.exe) が見つかりません。「省負荷・GPU」タブから WSL 3 へアップデートしてください。'
            : 'WSL 3 コンテナイメージが未構築です。「省負荷・GPU」タブの「WSL 3 自動セットアップ」を実行してください。',
          command: null,
          args: [],
          cwd: this.pluginDir,
          env: process.env,
        };
      }

      return {
        activeBackend: 'wsl3',
        effectiveDevice,
        fallbackUsed: false,
        containerName: s.wsl3ContainerName || 'onecom-irodori-tts',
        deviceReason: !useGpu && unsupportedDgpu && requestedDevice !== 'cpu'
          ? `${unsupportedDgpu} は CUDA 版に対応していないため、WSL 3 コンテナを CPU で起動します。`
          : autoPreferWsl3
          ? `Windows SAC が有効なため、WSL 3 コンテナ (${useGpu ? gpuLabel : 'CPU'}) を自動選択しました。`
          : `WSL 3 コンテナ (wslc.exe / ${useGpu ? gpuLabel : 'CPU'}・SAC完全対応) で起動します。`,
        command: wslcPath,
        runtime: containerRuntime('wsl3', wslcPath),
        args: this.buildWsl3RunArgs(cfg, hardware, useGpu),
        modelSetup: this._modelSetup(cfg, hardware, { useGpu, igpu: effectiveDevice === 'igpu' }),
        cwd: this.pluginDir,
        env: { ...process.env },
      };
    }

    let effectiveDevice = requestedDevice;
    let fallbackUsed = false;
    let deviceReason = '';

    if (effectiveDevice === 'auto') {
      if (requestedBackend === 'speech-cpp' && install.speechCppInstalled) {
        effectiveDevice = hasIgpu ? 'igpu' : (hasDgpu ? 'dgpu' : 'cpu');
        deviceReason = `speech.cpp 指定のため ${effectiveDevice.toUpperCase()} を自動選択しました。`;
      } else if (unsupportedDgpu && install.speechCppInstalled && requestedBackend !== 'irodori-server') {
        effectiveDevice = 'dgpu';
        deviceReason = `${unsupportedDgpu} は CUDA 版に対応していないため、speech.cpp (Vulkan) を自動選択しました。`;
      } else if (hasCuda && install.installed) {
        effectiveDevice = 'dgpu';
        deviceReason = `dGPU (${hardware.dgpus[0].name}) と Irodori-TTS-Server を自動選択しました。`;
      } else if (install.speechCppInstalled && hasIgpu) {
        effectiveDevice = 'igpu';
        deviceReason = `iGPU (${hardware.igpus[0].name}) と speech.cpp (Vulkan) を自動選択しました。`;
      } else if (install.installed) {
        effectiveDevice = hasCuda ? 'dgpu' : 'cpu';
        deviceReason = `Irodori-TTS-Server (${effectiveDevice.toUpperCase()}) を自動選択しました。`;
      } else if (install.speechCppInstalled) {
        effectiveDevice = hasDgpu ? 'dgpu' : 'cpu';
        deviceReason = `speech.cpp (${effectiveDevice.toUpperCase()}) を自動選択しました。`;
      } else {
        effectiveDevice = 'dgpu';
        deviceReason = '推論ランタイムが未セットアップです。「WSL 3 自動セットアップ」または setup.bat を実行してください。';
      }
    }

    let activeBackend = 'irodori-server';
    if (effectiveDevice === 'igpu') {
      if (requestedBackend === 'irodori-server') {
        activeBackend = 'irodori-server';
        effectiveDevice = 'cpu';
        fallbackUsed = true;
        deviceReason = deviceReason || 'Irodori-TTS-Server（PyTorch）は Windows iGPU 非対応のため CPU で動作させます。iGPU 利用時は speech.cpp を選択してください。';
      } else if (install.speechCppInstalled) {
        activeBackend = 'speech-cpp';
        deviceReason = deviceReason || `iGPU (${hasIgpu ? hardware.igpus[0].name : '内蔵GPU'}) を speech.cpp (Vulkan) で使用し、ゲーム用 dGPU の負荷を抑えます。`;
      } else if (install.installed) {
        activeBackend = 'irodori-server';
        fallbackUsed = true;
        effectiveDevice = 'cpu';
        deviceReason = 'speech.cpp が未導入のため Irodori-TTS-Server (CPU) へフォールバックします。setup.bat を実行すると iGPU Vulkan が使えます。';
      } else {
        activeBackend = 'speech-cpp';
        deviceReason = 'speech.cpp が未セットアップです。setup.bat を実行してください。';
      }
    } else if (effectiveDevice === 'dgpu') {
      const wantsServer = requestedBackend === 'irodori-server';
      if (install.speechCppInstalled && (requestedBackend === 'speech-cpp' || (unsupportedDgpu && !wantsServer))) {
        activeBackend = 'speech-cpp';
        deviceReason = deviceReason || `dGPU (${hasDgpu ? hardware.dgpus[0].name : 'Vulkan'}) を speech.cpp で使用します。`;
      } else if (install.installed && unsupportedDgpu) {
        activeBackend = 'irodori-server';
        effectiveDevice = 'cpu';
        fallbackUsed = true;
        deviceReason = `${unsupportedDgpu} は CUDA 版に対応していないため、CPU で動作させます。speech.cpp (Vulkan) なら GPU を使えます。`;
      } else if (install.installed) {
        activeBackend = 'irodori-server';
        deviceReason = deviceReason || `dGPU (${hasDgpu ? hardware.dgpus[0].name : 'CUDA'}) を Irodori-TTS-Server で使用します。`;
      } else if (install.speechCppInstalled) {
        activeBackend = 'speech-cpp';
        deviceReason = deviceReason || 'Irodori-TTS-Server 未導入のため speech.cpp (Vulkan dGPU) を使用します。';
      } else {
        activeBackend = 'irodori-server';
        deviceReason = '推論ランタイムが未セットアップです。「WSL 3 自動セットアップ」または setup.bat を実行してください。';
      }
    } else {
      if (requestedBackend !== 'irodori-server' && install.speechCppInstalled) {
        activeBackend = 'speech-cpp';
        deviceReason = deviceReason || 'CPU モード（speech.cpp 軽量推論）を使用します。';
      } else {
        activeBackend = 'irodori-server';
        deviceReason = deviceReason || 'CPU モード（Irodori-TTS-Server / fp32）を使用します。';
      }
    }

    if (activeBackend === 'speech-cpp') {
      const exePath = install.speechExePath || this.getSpeechExePath(cfg);
      if (!install.speechCppInstalled) {
        return {
          activeBackend: 'speech-cpp',
          effectiveDevice,
          fallbackUsed,
          deviceReason,
          command: null,
          args: [],
          cwd: path.dirname(exePath),
          env: process.env,
        };
      }
      const model = s.speechModel || 'irodori-tts-v5-mf';
      const args = [
        'serve',
        model,
        '--host', cfg.ttsHost || '127.0.0.1',
        '--port', String(cfg.ttsPort || 18088),
      ];
      if (effectiveDevice === 'cpu') {
        args.push('--device', 'CPU');
      } else {
        const vkDev = selectVulkanDevice(hardware.vulkanDevices, effectiveDevice, s.preferredDeviceName);
        if (vkDev) {
          args.push('--device', vkDev.id);
        }
      }
      if (Number(cfg.numSteps) > 0 && !isFixedStepModel(model)) {
        args.push('--steps', String(Math.round(Number(cfg.numSteps))));
      }
      if (cfg.warmupOnStart === false) {
        args.push('--no-warmup');
      }
      const voiceArgs = this.prepareSpeechVoiceArgs(exePath, model, this.voicesDir, !installOverride);
      args.push(...voiceArgs);

      return {
        activeBackend: 'speech-cpp',
        effectiveDevice,
        fallbackUsed,
        deviceReason,
        command: exePath,
        args,
        cwd: path.dirname(exePath),
        env: { ...process.env },
      };
    }

    const launch = installOverride
      ? (installOverride.installed ? { command: 'python', args: ['-m', 'irodori_openai_tts'], cwd: installOverride.serverDir || this.getServerDir(cfg) } : null)
      : this.resolveIrodoriLaunch(cfg);
    const modelDeviceOverride = effectiveDevice === 'cpu' ? 'cpu' : (effectiveDevice === 'dgpu' ? 'cuda' : s.modelDevice);
    const env = this.buildEnv(cfg, process.env, modelDeviceOverride, hardware);
    const modelSetup = this._modelSetup(cfg, hardware, { useGpu: effectiveDevice === 'dgpu' });
    const launchArgs = launch ? [...launch.args] : [];
    if (isPddCheckpoint(modelSetup.checkpoint) && launchArgs.includes('-m')) {
      launchArgs.splice(launchArgs.indexOf('-m'), 2, path.join(this.pluginDir, 'scripts', 'irodori_server.py'));
    }

    return {
      activeBackend: 'irodori-server',
      effectiveDevice,
      fallbackUsed,
      deviceReason,
      command: launch ? launch.command : null,
      args: launchArgs,
      modelSetup,
      cwd: launch ? launch.cwd : this.getServerDir(cfg),
      env,
    };
  }

  getBaseUrl(cfg = this.configManager.get()) {
    return `http://${cfg.ttsHost || '127.0.0.1'}:${cfg.ttsPort || 18088}`;
  }

  getStatus() {
    const cfg = this.configManager.get();
    return {
      state: this.state,
      bootPhase: this.bootPhase,
      lastLogLine: this.lastLogLine,
      pid: this.pid,
      lastError: this.lastError,
      sacBlocked: this.sacBlocked,
      sacBlockDetail: this.sacBlockDetail,
      startedAt: this.startedAt,
      baseUrl: this.getBaseUrl(cfg),
      activeBackend: this.activeBackend,
      effectiveDevice: this.effectiveDevice,
      deviceReason: this.deviceReason,
      fallbackUsed: this.fallbackUsed,
      warmedUp: this.warmedUp,
      warmupMs: this.warmupMs,
      model: this.activeBackend === 'speech-cpp' ? cfg.server.speechModel : (this.modelSetup?.checkpoint || cfg.server.hfCheckpoint),
      codecRepo: this.activeBackend === 'speech-cpp' ? 'GGUF内蔵コーデック' : (this.modelSetup?.codecRepo || cfg.server.codecRepo),
      codecDevice: this.modelSetup?.codecDevice || '',
      install: this.getInstallInfo(cfg),
      hardware: this.hardwareDetector ? this.hardwareDetector.getCached() : null,
      sac: this.sacDetector ? this.sacDetector.getCached() : null,
    };
  }

  _setState(newState, errorMessage = '') {
    this.state = newState;
    if (newState === 'stopped' || newState === 'error' || newState === 'not_installed') {
      this.bootPhase = 'idle';
    }
    if (errorMessage) {
      this.lastError = errorMessage;
    } else if (newState === 'ready' || newState === 'starting' || newState === 'stopped') {
      this.lastError = '';
    }
    this.emit('status', this.getStatus());
  }

  _clearHealthTimer() {
    if (this._healthTimer) {
      clearTimeout(this._healthTimer);
      this._healthTimer = null;
    }
  }

  /** 止めるコンテナを操作するコマンド */
  _containerRuntime() {
    if (this.activeRuntime) return this.activeRuntime;
    const wslcPath = resolveWslcPath();
    return wslcPath ? containerRuntime('wsl3', wslcPath) : null;
  }

  async _stopContainer(containerName) {
    const runtime = this._containerRuntime();
    if (!runtime || !containerName) return;
    const run = (args, timeout) => new Promise((resolve) => {
      // 既に停止済みの場合は失敗するが、そのまま次へ進む
      execFile(runtime.command, runtime.args(args), { windowsHide: true, timeout, env: runtime.env }, () => resolve());
    });
    await run(['stop', '-t', '5', containerName], 10000);
    await run(['container', 'rm', '-f', containerName], 8000);
  }

  _stopContainerSync(containerName) {
    const runtime = this._containerRuntime();
    if (!runtime || !containerName) return;
    const options = { stdio: 'ignore', windowsHide: true, env: runtime.env };
    try {
      execFileSync(runtime.command, runtime.args(['stop', '-t', '5', containerName]), { ...options, timeout: 10000 });
    } catch {
      // 既に停止済み
    }
    try {
      execFileSync(runtime.command, runtime.args(['container', 'rm', '-f', containerName]), { ...options, timeout: 8000 });
    } catch {
      // 無視
    }
  }

  _cleanupStalePid() {
    if (!fs.existsSync(this.pidFile)) return;
    try {
      const text = fs.readFileSync(this.pidFile, 'utf8').trim();
      const oldPid = Number(text);
      if (Number.isInteger(oldPid) && oldPid > 0 && oldPid !== process.pid) {
        this.logger.warn(`前回の残存サーバープロセス (PID: ${oldPid}) の停止を試みます。`);
        this._killProcessTreeSync(oldPid);
      }
    } catch {
      // 無視
    } finally {
      safeUnlink(this.pidFile);
    }
  }

  _killProcessTreeSync(pid) {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return;
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } else {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          process.kill(pid, 'SIGKILL');
        }
      }
    } catch {
      // 既に終了済み
    }
  }

  async runWarmup() {
    const cfg = this.configManager.get();
    if (!cfg.warmupOnStart || !this.ttsClient) {
      this.bootPhase = 'ready';
      this.emit('status', this.getStatus());
      return;
    }
    this.bootPhase = 'warming_up';
    this.lastLogLine = '初回1秒以内レスポンス用のウォームアップ推論を実行中...';
    this.emit('status', this.getStatus());

    // iGPU の初回だけは GPU カーネルのコンパイルに数分かかる（結果は保存され、次回以降は不要）
    const warmupTimeoutMs = this.activeBackend === 'wsl3' && this.effectiveDevice === 'igpu' ? 15 * 60000 : 120000;
    const t0 = Date.now();
    try {
      this.logger.info('初回レスポンス高速化のためウォームアップ推論を実行中...');
      await this.ttsClient.synthesize(
        'あ',
        cfg,
        { skipPreprocess: true, timeoutMs: warmupTimeoutMs },
        this.activeBackend,
        this.getBaseUrl(cfg)
      );
      this.warmedUp = true;
      this.warmupMs = Date.now() - t0;
      this.bootPhase = 'ready';
      this.lastLogLine = `準備完了（ウォームアップ ${this.warmupMs}ms）`;
      this.logger.info(`ウォームアップ完了 (${this.warmupMs}ms) — 本番コメントを高速読み上げできます。`);
      this.emit('status', this.getStatus());
      await this._prepareRuleVoices(cfg);
    } catch (err) {
      this.bootPhase = 'ready';
      this.logger.warn(`ウォームアップをスキップしました: ${err.message}`);
      this.emit('status', this.getStatus());
    }
  }

  /**
   * 使い分けで選ばれている声を先に読み込ませる（初めて使う声は、最初の1回だけ時間がかかるため）
   */
  async _prepareRuleVoices(cfg) {
    const registered = new Set(this.ttsClient.listVoices().map((v) => v.id));
    const voices = ruleVoices(cfg.voiceRules).filter((id) => registered.has(id) && id !== cfg.voice);
    for (const voice of voices.slice(0, MAX_PREPARED_VOICES)) {
      if (this.state !== 'ready') return;
      try {
        await this.ttsClient.synthesize('あ', cfg, { skipPreprocess: true, voice }, this.activeBackend, this.getBaseUrl(cfg));
      } catch (err) {
        this.logger.warn(`声「${privateText(voice)}」を準備できませんでした: ${err.message}`);
      }
    }
  }

  _inspectLogLine(line) {
    this.lastLogLine = line;
    this._lastActivityAt = Date.now();
    if (/download|fetching|downloading/i.test(line)) {
      this.bootPhase = 'downloading';
    } else if (/loading|loaded|preload|warming|compiling/i.test(line)) {
      if (this.bootPhase !== 'warming_up') {
        this.bootPhase = 'loading';
      }
    }
    const sacHit = detectSacBlockError(line);
    if (sacHit.blocked) {
      this.sacBlocked = true;
      this.sacBlockDetail = sacHit;
      this.logger.error(`${sacHit.reason} ${sacHit.recommendation}`);
    }
  }

  /**
   * 声の登録・切替直後に参照音声を変換させておく（稼働中のみ）
   */
  warmupVoice() {
    if (this.state === 'ready') this.runWarmup().catch(() => {});
  }

  /**
   * サーバーを起動する。環境検出中に重ねて呼ばれても二重起動しない
   */
  start() {
    if (!this._startingPromise) {
      const starting = this._start().catch((err) => {
        // 起動前の準備で失敗しても「停止中」のまま黙らず、理由を画面に出す
        this.logger.error(`TTSサーバー起動エラー: ${err.message}`);
        this._setState('error', `起動失敗: ${err.message}`);
        return this.getStatus();
      }).finally(() => {
        if (this._startingPromise === starting) this._startingPromise = null;
      });
      this._startingPromise = starting;
    }
    return this._startingPromise;
  }

  async _start() {
    if (this.state === 'starting' || this.state === 'ready') {
      return this.getStatus();
    }
    if (this._stoppingPromise) {
      await this._stoppingPromise;
    }
    const stopCount = this._stopCount;

    const cfg = this.configManager.get();
    ensureDir(this.runtimeDir);
    ensureDir(this.voicesDir);

    const useDocker = cfg.server?.backend === 'docker';
    const detectOptions = { imageName: resolveWsl3Image(cfg.server), docker: useDocker };
    let [hw, sacInfo] = await Promise.all([
      this.hardwareDetector
        // コンテナでは speech.exe を使わないため、SAC に止められるだけの確認をしない
        ? this.hardwareDetector.detectHardware({
          speechExePath: isContainerBackend(cfg.server?.backend) ? '' : this.getSpeechExePath(cfg),
        })
        : Promise.resolve(null),
      this.sacDetector
        // Docker Desktop は途中で終了されることがあるため、前回の結果を使わない
        ? this.sacDetector.detect({ ...detectOptions, force: useDocker })
        : Promise.resolve(null),
    ]);

    if (stopCount !== this._stopCount) return this.getStatus();

    if (useDocker && sacInfo?.docker?.installed && !sacInfo.docker.running) {
      this.logger.info('Docker Desktop を起動します...');
      this.activeBackend = 'docker';
      this.bootPhase = 'starting';
      this.lastLogLine = 'Docker Desktop の起動を待っています...';
      this._setState('starting');
      await startDockerDesktop(sacInfo.docker.dockerPath, { isCancelled: () => stopCount !== this._stopCount });
      if (stopCount !== this._stopCount) return this.getStatus();
      sacInfo = await this.sacDetector.detect({ ...detectOptions, force: true });
      if (stopCount !== this._stopCount) return this.getStatus();
    }

    const plan = this.resolveExecutionPlan(cfg, hw, null, sacInfo);
    if (isContainerBackend(plan.activeBackend) && sacInfo?.[plan.activeBackend]?.imageOutdated) {
      this.logger.warn('コンテナイメージが古い版です。設定画面の「省負荷・GPU」タブにある自動セットアップで作り直してください。');
    }

    this.activeBackend = plan.activeBackend;
    this.activeContainerName = plan.containerName || '';
    this.activeRuntime = plan.runtime || null;
    this.effectiveDevice = plan.effectiveDevice;
    this.deviceReason = plan.deviceReason;
    this.fallbackUsed = plan.fallbackUsed;
    this.modelSetup = plan.modelSetup || null;
    for (const note of plan.modelSetup?.notes || []) this.logger.warn(note);
    this.sacBlocked = false;
    this.sacBlockDetail = null;
    this.warmedUp = false;
    this.warmupMs = null;
    this.lastLogLine = '';

    if (plan.fallbackUsed) {
      this.logger.warn(plan.deviceReason);
    } else if (plan.deviceReason) {
      this.logger.info(plan.deviceReason);
    }

    const alreadyRunning = await this.checkHealth(cfg, 800);
    if (stopCount !== this._stopCount) return this.getStatus();
    if (alreadyRunning) {
      this.logger.info(`既存の TTS サーバー (${this.getBaseUrl(cfg)}) を検出しました。`);
      this.startedAt = new Date().toISOString();
      this._setState('ready');
      this.runWarmup().catch(() => {});
      return this.getStatus();
    }

    if (!plan.command) {
      const msg = plan.deviceReason || '推論サーバーが未セットアップです。「WSL 3 自動セットアップ」または setup.bat を実行してください。';
      this.logger.warn(msg);
      this._setState('not_installed', msg);
      return this.getStatus();
    }

    if (plan.runtime && plan.containerName) {
      this._stopContainerSync(plan.containerName);
    } else {
      this._cleanupStalePid();
    }

    this._manualStop = false;
    this.bootPhase = 'starting';
    this._setState('starting');

    this.logger.info(
      `TTSサーバーを起動します [backend=${plan.activeBackend}, device=${plan.effectiveDevice}]: ${plan.command} ${plan.args.join(' ')}`
    );

    try {
      const child = spawn(plan.command, plan.args, {
        cwd: plan.cwd,
        env: plan.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });

      this.process = child;
      this.pid = child.pid || null;
      this.startedAt = new Date().toISOString();

      if (this.pid && !plan.runtime) {
        try {
          fs.writeFileSync(this.pidFile, String(this.pid), 'utf8');
        } catch {
          // 無視
        }
      }

      const logOutput = (chunk, level) => {
        const text = chunk.toString('utf8').replace(/\r\n/g, '\n');
        for (const rawLine of text.split('\n')) {
          const line = rawLine.trim();
          if (!line) continue;
          this._inspectLogLine(line);
          this.emit('serverLine', line);
          if (level === 'error') {
            this.logger.warn(`[TTS] ${line}`);
          } else {
            this.logger.info(`[TTS] ${line}`);
          }
        }
      };

      child.stdout.on('data', (chunk) => logOutput(chunk, 'info'));
      child.stderr.on('data', (chunk) => logOutput(chunk, 'error'));

      child.on('error', (err) => {
        if (this.process !== child) return;
        const sacHit = detectSacBlockError(err.message);
        if (sacHit.blocked) {
          this.sacBlocked = true;
          this.sacBlockDetail = sacHit;
        }
        this.logger.error(`TTSサーバー起動失敗: ${err.message}`);
        this._clearHealthTimer();
        safeUnlink(this.pidFile);
        this.process = null;
        this.pid = null;
        this._setState('error', sacHit.blocked ? `${sacHit.reason} ${sacHit.recommendation}` : `起動失敗: ${err.message}`);
      });

      child.on('exit', (code, signal) => {
        // 停止・再起動済みの古いプロセスの終了通知で、新しいプロセスの状態を壊さない
        if (this.process !== child) return;
        const sacHit = detectSacExitCode(code);
        if (sacHit.blocked) {
          this.sacBlocked = true;
          this.sacBlockDetail = sacHit;
        }
        this._clearHealthTimer();
        safeUnlink(this.pidFile);
        this.process = null;
        this.pid = null;
        if (this._manualStop || this.state === 'stopping') {
          this.logger.info('TTSサーバーを停止しました。');
          this._setState('stopped');
        } else {
          const msg = this.sacBlocked && this.sacBlockDetail
            ? `${this.sacBlockDetail.reason} ${this.sacBlockDetail.recommendation}`
            : `TTSサーバーが予期せず終了しました (code=${code}, signal=${signal})`;
          this.logger.error(msg);
          this._setState('error', msg);
        }
      });

      this._lastActivityAt = Date.now();
      this._pollHealth(cfg);
    } catch (err) {
      const sacHit = detectSacBlockError(err.message);
      if (sacHit.blocked) {
        this.sacBlocked = true;
        this.sacBlockDetail = sacHit;
      }
      this.logger.error(`TTSサーバープロセス生成エラー: ${err.message}`);
      this._setState('error', sacHit.blocked ? `${sacHit.reason} ${sacHit.recommendation}` : err.message);
    }

    return this.getStatus();
  }

  async checkHealth(cfg = this.configManager.get(), timeoutMs = 1500, baseUrlOverride = null) {
    const base = baseUrlOverride || this.getBaseUrl(cfg);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${base}/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  _pollHealth(cfg) {
    this._clearHealthTimer();

    const tick = async () => {
      if (this._manualStop || this.state !== 'starting') return;
      const ok = await this.checkHealth(cfg, 1200);
      if (this._manualStop || this.state !== 'starting') return;
      if (ok) {
        this.logger.info(`TTSサーバーの準備が完了しました (${this.getBaseUrl(cfg)}, backend=${this.activeBackend})`);
        this._setState('ready');
        this.runWarmup().catch(() => {});
        return;
      }
      // WSL 3 の iGPU 版は、初回の GPU コンパイル中に数分間ログが止まる
      const compiling = this.activeBackend === 'wsl3' && this.effectiveDevice === 'igpu';
      const limitMs = compiling || this.bootPhase === 'downloading' ? DOWNLOAD_IDLE_LIMIT_MS : BOOT_IDLE_LIMIT_MS;
      if (Date.now() - this._lastActivityAt > limitMs) {
        const msg = `サーバー起動がタイムアウトしました（${limitMs / 60000}分間応答なし）。ログを確認してください。`;
        this.logger.error(msg);
        this._setState('error', msg);
        return;
      }
      this._healthTimer = setTimeout(tick, 500);
    };

    this._healthTimer = setTimeout(tick, 400);
  }

  async stop() {
    if (this._stoppingPromise) return this._stoppingPromise;
    this._stopCount += 1;
    this._startingPromise = null;
    this._manualStop = true;
    this._clearHealthTimer();

    const containerName = isContainerBackend(this.activeBackend) ? this.activeContainerName : '';
    if (!this.process && !this.pid && !containerName) {
      safeUnlink(this.pidFile);
      this._setState('stopped');
      return this.getStatus();
    }

    this._setState('stopping');
    const targetPid = this.pid || (this.process && this.process.pid);
    this._stoppingPromise = (async () => {
      if (containerName) {
        // 停止には数秒かかるため、わんコメの画面を止めないよう待つ
        await this._stopContainer(containerName);
        this.activeContainerName = '';
      }
      if (targetPid) {
        this._killProcessTreeSync(targetPid);
      }
      safeUnlink(this.pidFile);
      this.process = null;
      this.pid = null;
      this.startedAt = null;
      this.warmedUp = false;
      this._setState('stopped');
      return this.getStatus();
    })();

    try {
      return await this._stoppingPromise;
    } finally {
      this._stoppingPromise = null;
    }
  }

  stopSync() {
    this._stopCount += 1;
    this._startingPromise = null;
    this._manualStop = true;
    this._clearHealthTimer();
    if (isContainerBackend(this.activeBackend) && this.activeContainerName) {
      this.logger.info(`コンテナ (${this.activeContainerName}) を同期停止します。`);
      this._stopContainerSync(this.activeContainerName);
    }
    const targetPid = this.pid || (this.process && this.process.pid);
    if (targetPid) {
      this.logger.info(`TTSサーバー (PID: ${targetPid}) を同期停止します。`);
      this._killProcessTreeSync(targetPid);
    }
    safeUnlink(this.pidFile);
    this.process = null;
    this.pid = null;
    this.startedAt = null;
    this.warmedUp = false;
    this.bootPhase = 'idle';
    this.state = 'stopped';
  }

  async restart() {
    await this.stop();
    const stopCount = this._stopCount;
    await new Promise((r) => setTimeout(r, 400));
    if (stopCount !== this._stopCount) return this.getStatus(); // 待機中に停止された
    return this.start();
  }
}

module.exports = { ServerManager };
