'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { ensureDir, safeUnlink } = require('./utils');
const { selectVulkanDevice } = require('./hardware-detector');
const { detectSacBlockError, resolveWslcPath } = require('./sac-detector');

/**
 * 簡易コマンド文字列を配列トークンへ分割する（引用符対応・シェル不要）
 */
function splitCommandLine(cmdStr) {
  const tokens = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = regex.exec(String(cmdStr || ''))) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

/**
 * Irodori-TTS 推論バックエンド（WSL 3 / Irodori-TTS-Server / speech.cpp / カスタムNPU）の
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
    this.activeBackend = 'irodori-server'; // 'wsl3' | 'irodori-server' | 'speech-cpp' | 'custom-npu'
    this.activeContainerName = '';
    this.effectiveDevice = 'dgpu';
    this.deviceReason = '';
    this.fallbackUsed = false;
    this.externalUrl = '';
    this.warmedUp = false;
    this.warmupMs = null;

    this._healthTimer = null;
    this._stoppingPromise = null;
    this._manualStop = false;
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
      readyToLaunch: Boolean(
        wsl3ImageBuilt ||
        this.resolveIrodoriLaunch(cfg) ||
        speechCppInstalled ||
        (cfg.server && (cfg.server.npuExternalUrl || cfg.server.npuCommand))
      ),
    };
  }

  buildEnv(cfg = this.configManager.get(), baseEnv = process.env, modelDeviceOverride = null) {
    const env = { ...baseEnv };
    const s = cfg.server || {};
    const codecDevice = ['auto', 'cuda', 'cpu'].includes(s.codecDevice) ? s.codecDevice : 'cpu';
    const rawModelDevice = modelDeviceOverride || (['auto', 'cuda', 'cpu'].includes(s.modelDevice) ? s.modelDevice : 'auto');
    const codecPrecision = codecDevice === 'cpu' ? 'fp32' : (s.codecPrecision || 'fp32');
    const modelPrecision = rawModelDevice === 'cpu' ? 'fp32' : (s.modelPrecision || 'bf16');

    env.PYTHONUNBUFFERED = '1';
    env.PYTHONIOENCODING = 'utf-8';
    env.IRODORI_HOST = cfg.ttsHost || '127.0.0.1';
    env.IRODORI_PORT = String(cfg.ttsPort || 18088);
    env.IRODORI_HF_CHECKPOINT = s.hfCheckpoint || 'Aratako/Irodori-TTS-v5-Small-MF';
    env.IRODORI_CODEC_REPO = s.codecRepo || 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder';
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
   * WSL 3 (`wslc.exe`) 用の `run` 引数配列を構築する
   */
  buildWsl3RunArgs(cfg = this.configManager.get(), hw = null, useGpu = true) {
    const s = cfg.server || {};
    const containerName = s.wsl3ContainerName || 'onecom-irodori-tts';
    const imageName = s.wsl3Image || 'onecom-irodori:latest';
    const hfVolume = s.wsl3HfVolume || 'onecom-irodori-hf';
    const host = cfg.ttsHost || '127.0.0.1';
    const port = cfg.ttsPort || 18088;

    const codecDevice = ['auto', 'cuda', 'cpu'].includes(s.codecDevice) ? s.codecDevice : 'cpu';
    const modelDevice = useGpu ? (s.modelDevice === 'cpu' ? 'cpu' : 'auto') : 'cpu';
    const codecPrecision = codecDevice === 'cpu' ? 'fp32' : (s.codecPrecision || 'fp32');
    const modelPrecision = modelDevice === 'cpu' ? 'fp32' : (s.modelPrecision || 'bf16');

    const args = ['run', '--rm', '--name', containerName];
    if (useGpu) {
      args.push('--gpus', 'all');
    }
    args.push('-p', `${host}:${port}:8088`);
    args.push('-v', `${this.voicesDir}:/app/voices`);
    args.push('-v', `${hfVolume}:/root/.cache/huggingface`);

    const envPairs = {
      IRODORI_HOST: '0.0.0.0',
      IRODORI_PORT: '8088',
      IRODORI_VOICES_DIR: '/app/voices',
      IRODORI_HF_CHECKPOINT: s.hfCheckpoint || 'Aratako/Irodori-TTS-v5-Small-MF',
      IRODORI_CODEC_REPO: s.codecRepo || 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder',
      IRODORI_MODEL_NAME: 'irodori-tts',
      IRODORI_MODEL_DEVICE: modelDevice,
      IRODORI_CODEC_DEVICE: codecDevice,
      IRODORI_MODEL_PRECISION: modelPrecision,
      IRODORI_CODEC_PRECISION: codecPrecision,
      IRODORI_PRELOAD: s.preload ? 'true' : 'false',
      IRODORI_MAX_CONCURRENT_SYNTHESIS: '1',
      IRODORI_MAX_BATCH_SIZE: '1',
      IRODORI_SDPA_CUDNN: String(s.sdpaCudnn === '1' ? '1' : '0'),
      IRODORI_EMPTY_CACHE_INTERVAL: String(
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
    args.push(imageName);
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
      if (ext !== '.wav') continue;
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
            this.logger.info(`speech.cpp 参照音声キャッシュを作成中: ${id} → .voice.gguf`);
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
          this.logger.warn(`参照音声キャッシュ作成失敗のため元WAVを使用します (${id}): ${err.message}`);
          refPath = wavPath;
        }
      }

      args.push('--add-voice', `${id}=${refPath}`);
    }
    return args;
  }

  resolveExecutionPlan(cfg = this.configManager.get(), hw = null, installOverride = null, sacOverride = null) {
    const s = cfg.server || {};
    const requestedBackend = s.backend || 'auto';
    const requestedDevice = s.computeDevice || 'auto';
    const install = installOverride || this.getInstallInfo(cfg);
    const hardware = hw || { dgpus: [], igpus: [], npus: [], vulkanDevices: [] };
    const sacInfo = sacOverride || (this.sacDetector ? this.sacDetector.getCached() : null) || {
      sac: { state: 'unknown' },
      wsl3: { available: false, wslcPath: null, imageBuilt: false },
    };

    const hasDgpu = Array.isArray(hardware.dgpus) && hardware.dgpus.length > 0;
    const hasIgpu = Array.isArray(hardware.igpus) && hardware.igpus.length > 0;
    const hasNpu = Array.isArray(hardware.npus) && hardware.npus.length > 0;

    // WSL 3 コンテナモード判定（明示指定、または SAC ON + イメージ構築済みで自動優先）
    const autoPreferWsl3 =
      requestedBackend === 'auto' &&
      requestedDevice !== 'npu' &&
      requestedDevice !== 'igpu' &&
      sacInfo.sac?.state === 'on' &&
      sacInfo.wsl3?.imageBuilt;

    if (requestedBackend === 'wsl3' || autoPreferWsl3) {
      const wslcPath = sacInfo.wsl3?.wslcPath || resolveWslcPath();
      const useGpu =
        s.wsl3UseGpu === 'always'
          ? true
          : s.wsl3UseGpu === 'never' || requestedDevice === 'cpu'
            ? false
            : hasDgpu;
      const effectiveDevice = useGpu ? 'dgpu' : 'cpu';

      if (!wslcPath || !sacInfo.wsl3?.imageBuilt) {
        return {
          activeBackend: 'wsl3',
          effectiveDevice,
          fallbackUsed: false,
          containerName: s.wsl3ContainerName || 'onecom-irodori-tts',
          deviceReason: !wslcPath
            ? 'WSL 3 (wslc.exe) が見つかりません。「省負荷・GPU / NPU」タブから WSL 3 へアップデートしてください。'
            : 'WSL 3 コンテナイメージが未構築です。「省負荷・GPU / NPU」タブの「WSL 3 自動セットアップ」を実行してください。',
          externalUrl: '',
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
        deviceReason: autoPreferWsl3
          ? `Windows SAC が有効なため、WSL 3 コンテナ (${useGpu ? 'GPU' : 'CPU'}) を自動選択しました。`
          : `WSL 3 コンテナ (wslc.exe / ${useGpu ? 'NVIDIA GPUパススルー' : 'CPU'}・SAC完全対応) で起動します。`,
        externalUrl: '',
        command: wslcPath,
        args: this.buildWsl3RunArgs(cfg, hardware, useGpu),
        cwd: this.pluginDir,
        env: { ...process.env },
      };
    }

    let effectiveDevice = requestedDevice;
    let fallbackUsed = false;
    let deviceReason = '';

    // NPU選択時
    if (requestedDevice === 'npu') {
      if (s.npuExternalUrl) {
        return {
          activeBackend: 'custom-npu',
          effectiveDevice: 'npu',
          fallbackUsed: false,
          deviceReason: `外部 NPU 互換サーバー (${s.npuExternalUrl}) へ接続します。`,
          externalUrl: s.npuExternalUrl.replace(/\/+$/, ''),
          command: null,
          args: [],
          cwd: this.pluginDir,
          env: process.env,
        };
      }
      if (s.npuCommand) {
        const tokens = splitCommandLine(s.npuCommand);
        if (tokens.length > 0) {
          return {
            activeBackend: 'custom-npu',
            effectiveDevice: 'npu',
            fallbackUsed: false,
            deviceReason: `カスタム NPU ランタイム (${tokens[0]}) を起動します。`,
            externalUrl: '',
            command: tokens[0],
            args: tokens.slice(1),
            cwd: this.pluginDir,
            env: {
              ...process.env,
              IRODORI_HOST: cfg.ttsHost || '127.0.0.1',
              IRODORI_PORT: String(cfg.ttsPort || 18088),
              IRODORI_VOICES_DIR: this.voicesDir,
            },
          };
        }
      }

      const fb = s.npuFallback || 'igpu';
      fallbackUsed = true;
      const npuLabel = hasNpu ? hardware.npus[0].name : 'NPU';
      if (fb === 'igpu' && (hasIgpu || install.speechCppInstalled)) {
        effectiveDevice = 'igpu';
      } else if (fb === 'dgpu' && hasDgpu) {
        effectiveDevice = 'dgpu';
      } else {
        effectiveDevice = 'cpu';
      }
      deviceReason = `${npuLabel} を${hasNpu ? '検出しましたが' : '確認しましたが'}、Irodori-TTS の NPU ネイティブ推論は専用 OpenVINO/ONNX ランタイム未設定のため、${effectiveDevice.toUpperCase()} にフォールバックします。`;
    }

    if (effectiveDevice === 'auto') {
      if (requestedBackend === 'speech-cpp' && install.speechCppInstalled) {
        effectiveDevice = hasIgpu ? 'igpu' : (hasDgpu ? 'dgpu' : 'cpu');
        deviceReason = `speech.cpp 指定のため ${effectiveDevice.toUpperCase()} を自動選択しました。`;
      } else if (hasDgpu && install.installed) {
        effectiveDevice = 'dgpu';
        deviceReason = `dGPU (${hardware.dgpus[0].name}) と Irodori-TTS-Server を自動選択しました（Fast-Decoder CPU併用）。`;
      } else if (install.speechCppInstalled && hasIgpu) {
        effectiveDevice = 'igpu';
        deviceReason = `iGPU (${hardware.igpus[0].name}) と speech.cpp (Vulkan) を自動選択しました。`;
      } else if (install.installed) {
        effectiveDevice = hasDgpu ? 'dgpu' : 'cpu';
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
      if (requestedBackend === 'speech-cpp' && install.speechCppInstalled) {
        activeBackend = 'speech-cpp';
        deviceReason = deviceReason || `dGPU (${hasDgpu ? hardware.dgpus[0].name : 'Vulkan'}) を speech.cpp で使用します。`;
      } else if (install.installed) {
        activeBackend = 'irodori-server';
        deviceReason = deviceReason || `dGPU (${hasDgpu ? hardware.dgpus[0].name : 'CUDA'}) を Irodori-TTS-Server で使用します（Fast-Decoder は CPU 実行で省VRAM）。`;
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
          externalUrl: '',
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
      if (Number(cfg.numSteps) > 0) {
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
        externalUrl: '',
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
    const env = this.buildEnv(cfg, process.env, modelDeviceOverride);

    return {
      activeBackend: 'irodori-server',
      effectiveDevice,
      fallbackUsed,
      deviceReason,
      externalUrl: '',
      command: launch ? launch.command : null,
      args: launch ? launch.args : [],
      cwd: launch ? launch.cwd : this.getServerDir(cfg),
      env,
    };
  }

  getBaseUrl(cfg = this.configManager.get()) {
    if (this.externalUrl) return this.externalUrl;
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
      model: this.activeBackend === 'speech-cpp' ? cfg.server.speechModel : cfg.server.hfCheckpoint,
      codecRepo: this.activeBackend === 'speech-cpp' ? 'GGUF内蔵コーデック' : cfg.server.codecRepo,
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

  _stopWsl3ContainerSync(containerName) {
    const wslcPath = resolveWslcPath();
    if (!wslcPath || !containerName) return;
    try {
      execFileSync(wslcPath, ['stop', '-t', '5', containerName], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    } catch {
      // 既に停止済み
    }
    try {
      execFileSync(wslcPath, ['remove', '-f', containerName], { stdio: 'ignore', windowsHide: true, timeout: 8000 });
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

    const t0 = Date.now();
    try {
      this.logger.info('初回レスポンス高速化のためウォームアップ推論を実行中...');
      await this.ttsClient.synthesize(
        'あ',
        cfg,
        { skipPreprocess: true, timeoutMs: 120000 },
        this.activeBackend,
        this.getBaseUrl(cfg)
      );
      this.warmedUp = true;
      this.warmupMs = Date.now() - t0;
      this.bootPhase = 'ready';
      this.lastLogLine = `準備完了（ウォームアップ ${this.warmupMs}ms）`;
      this.logger.info(`ウォームアップ完了 (${this.warmupMs}ms) — 本番コメントを高速読み上げできます。`);
      this.emit('status', this.getStatus());
    } catch (err) {
      this.bootPhase = 'ready';
      this.logger.warn(`ウォームアップをスキップしました: ${err.message}`);
      this.emit('status', this.getStatus());
    }
  }

  _inspectLogLine(line) {
    this.lastLogLine = line;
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

  async start() {
    if (this.state === 'starting' || this.state === 'ready') {
      return this.getStatus();
    }
    if (this._stoppingPromise) {
      await this._stoppingPromise;
    }

    const cfg = this.configManager.get();
    ensureDir(this.runtimeDir);
    ensureDir(this.voicesDir);

    const [hw, sacInfo] = await Promise.all([
      this.hardwareDetector
        ? this.hardwareDetector.detectHardware({ speechExePath: this.getSpeechExePath(cfg) })
        : Promise.resolve(null),
      this.sacDetector
        ? this.sacDetector.detect({ imageName: cfg.server?.wsl3Image || 'onecom-irodori:latest' })
        : Promise.resolve(null),
    ]);

    const plan = this.resolveExecutionPlan(cfg, hw, null, sacInfo);

    this.activeBackend = plan.activeBackend;
    this.activeContainerName = plan.containerName || '';
    this.effectiveDevice = plan.effectiveDevice;
    this.deviceReason = plan.deviceReason;
    this.fallbackUsed = plan.fallbackUsed;
    this.externalUrl = plan.externalUrl || '';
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

    if (plan.externalUrl) {
      this._manualStop = false;
      this.bootPhase = 'starting';
      this._setState('starting');
      const ok = await this.checkHealth(cfg, 2000, plan.externalUrl);
      if (ok) {
        this.startedAt = new Date().toISOString();
        this._setState('ready');
        this.runWarmup().catch(() => {});
      } else {
        this._setState('error', `外部 NPU 互換サーバー (${plan.externalUrl}) に接続できません。`);
      }
      return this.getStatus();
    }

    if (await this.checkHealth(cfg, 800)) {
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

    if (plan.activeBackend === 'wsl3' && plan.containerName) {
      this._stopWsl3ContainerSync(plan.containerName);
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

      if (this.pid && plan.activeBackend !== 'wsl3') {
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

      this._pollHealth(cfg, Date.now());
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

  _pollHealth(cfg, startTimeMs) {
    this._clearHealthTimer();
    const maxWaitMs = 5 * 60 * 1000;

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
      if (Date.now() - startTimeMs > maxWaitMs) {
        const msg = 'サーバー起動がタイムアウトしました（5分経過）。ログを確認してください。';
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
    this._manualStop = true;
    this._clearHealthTimer();
    this.externalUrl = '';

    const containerName = this.activeBackend === 'wsl3' ? this.activeContainerName : '';
    if (!this.process && !this.pid && !containerName) {
      safeUnlink(this.pidFile);
      this._setState('stopped');
      return this.getStatus();
    }

    this._setState('stopping');
    const targetPid = this.pid || (this.process && this.process.pid);
    this._stoppingPromise = (async () => {
      if (containerName) {
        this._stopWsl3ContainerSync(containerName);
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
    this._manualStop = true;
    this._clearHealthTimer();
    this.externalUrl = '';
    if (this.activeBackend === 'wsl3' && this.activeContainerName) {
      this.logger.info(`WSL 3 コンテナ (${this.activeContainerName}) を同期停止します。`);
      this._stopWsl3ContainerSync(this.activeContainerName);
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
    await new Promise((r) => setTimeout(r, 400));
    return this.start();
  }
}

module.exports = { ServerManager, splitCommandLine };
