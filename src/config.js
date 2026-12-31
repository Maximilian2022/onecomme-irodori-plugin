'use strict';

const fs = require('fs');
const path = require('path');
const { deepMerge, clampNumber, ensureDir } = require('./utils');

// デフォルト設定（ゲーム＋OBS配信中前提の低負荷・1秒以内レスポンス構成）
const DEFAULT_CONFIG = {
  enabled: true,
  integrationMode: 'plugin', // 'plugin' | 'openai_tts'
  playbackTarget: 'pc', // 'pc' | 'browser' | 'both'
  fallbackToOneComme: true, // TTSサーバー停止中は、わんコメ標準の読み上げに任せる
  webPort: 18765,
  ttsHost: '127.0.0.1',
  ttsPort: 18088,
  autoStartServer: true,
  warmupOnStart: true,
  checkUpdates: true, // 起動時に GitHub で新しい版を確認する（適用は設定画面のボタンで行う）
  latencyTargetMs: 1000,
  voice: '',
  stylePreset: 'natural',
  inlineTag: '',
  styleCaption: '',
  speed: 1.0,
  volume: 0.85,
  seedEnabled: true,
  seed: 42,
  numSteps: 0, // 0 の場合はモデルデフォルト（MF: 4ステップ / RF: 40ステップ）
  chunkingEnabled: false,
  splitPlayback: true, // iGPU / CPU では句読点で区切り、できた区切りから順に再生する
  maxTextLength: 80,
  maxQueueSize: 0, // 0 = 無制限（全コメントを読み上げる）
  skipEmptyOrUrlOnly: true,
  server: {
    backend: 'auto', // 'auto' | 'wsl3' | 'irodori-server' | 'speech-cpp'
    computeDevice: 'auto', // 'auto' | 'dgpu' | 'igpu' | 'cpu'
    preferredDeviceName: '',
    hfCheckpoint: 'Aratako/Irodori-TTS-v5-Small-MF',
    codecRepo: 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder',
    speechModel: 'irodori-tts-v5-mf', // 'irodori-tts-v5-mf' | 'irodori-tts-v5-pdd4' | 'irodori-tts-v5-pdd2' | 'irodori-tts-v5'
    speechExePath: '', // 空なら <pluginDir>/runtime/speech-cpp/speech.exe
    wsl3Image: 'onecom-irodori:latest',
    wsl3ContainerName: 'onecom-irodori-tts',
    wsl3HfVolume: 'onecom-irodori-hf',
    wsl3UseGpu: 'auto', // 'auto' | 'always' | 'never'
    modelDevice: 'auto', // 'auto' | 'cuda' | 'cpu'
    codecDevice: 'cpu', // 'cpu'（超省VRAM・15.8ms高速デコード）| 'auto' | 'cuda'
    modelPrecision: 'bf16', // 'bf16' | 'fp32'
    codecPrecision: 'fp32', // codecDevice==='cpu'時は強制fp32
    sdpaCudnn: '0', // 可変長コメントのcuDNN再構築遅延を回避
    emptyCacheInterval: 5,
    preload: true,
    serverDir: '', // 空なら <pluginDir>/runtime/Irodori-TTS-Server
  },
};

// 話し方・感情スタイルプリセット
const STYLE_PRESETS = [
  {
    id: 'natural',
    label: '自然（デフォルト）',
    inlineTag: '',
    styleCaption: '',
    description: '参照音声そのままの自然なトーンで読み上げます。',
  },
  {
    id: 'cheerful',
    label: '元気・明るい',
    inlineTag: '[cheerful, animated]',
    styleCaption: '明るく元気で、楽しそうな話し方。',
    description: '配信の雑談や嬉しいコメントに合う明るいトーンです。',
  },
  {
    id: 'calm',
    label: '落ち着いた',
    inlineTag: '[calm, matter-of-fact]',
    styleCaption: '落ち着いた穏やかな話し方。',
    description: '作業配信や深夜配信に合う聞き取りやすいトーンです。',
  },
  {
    id: 'gentle',
    label: '優しい・やわらかい',
    inlineTag: '[soft, warm]',
    styleCaption: '優しくやわらかい、親しみやすい話し方。',
    description: 'お礼や挨拶などに合う温かいトーンです。',
  },
  {
    id: 'whisper',
    label: 'ささやき',
    inlineTag: '[whispering, soft]',
    styleCaption: '控えめで小さなささやき声。',
    description: 'ホラー配信やこっそり話す演出向けです。',
  },
  {
    id: 'excited',
    label: 'テンション高め',
    inlineTag: '[excited, energetic]',
    styleCaption: 'テンションが高く、勢いのある元気な話し方。',
    description: 'スパチャや盛り上がる場面向けです。',
  },
  {
    id: 'custom',
    label: 'カスタム',
    inlineTag: '',
    styleCaption: '',
    description: 'インラインタグとスタイルキャプションを自由に編集します。',
  },
];

// Irodori-TTS-Server 用モデルプリセット
const MODEL_PRESETS = [
  {
    id: 'v5-small-mf',
    label: 'Irodori-TTS v5 Small MF（推奨・4ステップ超高速）',
    hfCheckpoint: 'Aratako/Irodori-TTS-v5-Small-MF',
    description: 'MeanFlow蒸留版。4ステップで超高速生成し、配信中のGPU負荷を最小化します。',
  },
  {
    id: 'v5-small-int8',
    label: 'Irodori-TTS v5 Small INT8量子化（超省VRAM）',
    hfCheckpoint: 'Aratako/Irodori-TTS-v5-Small-Quantized/int8-weight-only',
    description: 'INT8量子化によりVRAM消費をさらに抑えるモデルです（通常RF）。',
  },
  {
    id: 'v5-small',
    label: 'Irodori-TTS v5 Small（標準RF・高品質）',
    hfCheckpoint: 'Aratako/Irodori-TTS-v5-Small',
    description: '標準のRectified Flowモデル。VoiceDesign等の全機能に対応しますがMFより重めです。',
  },
];

// speech.cpp（Vulkan iGPU / dGPU / CPU）用モデルプリセット
const SPEECH_MODEL_PRESETS = [
  {
    id: 'irodori-tts-v5-mf',
    label: 'irodori-tts-v5-mf（推奨・4ステップ・約0.13秒）',
    model: 'irodori-tts-v5-mf',
    description: 'v5-Small-MF の GGUF Q8_0 版。ボイスクローンと超低遅延を両立します。',
  },
  {
    id: 'irodori-tts-v5-pdd4',
    label: 'irodori-tts-v5-pdd4（4ステップ・高精度・約0.12秒）',
    model: 'irodori-tts-v5-pdd4',
    description: 'DeNA PDD 4ステップ蒸留版。読み精度が高く高速です。',
  },
  {
    id: 'irodori-tts-v5-pdd2',
    label: 'irodori-tts-v5-pdd2（2ステップ・最速・約0.08秒）',
    model: 'irodori-tts-v5-pdd2',
    description: '最速レスポンス重視の2ステップ蒸留版。短いコメントに最適です。',
  },
  {
    id: 'irodori-tts-v5',
    label: 'irodori-tts-v5（標準RF・最高品質）',
    model: 'irodori-tts-v5',
    description: '標準RFモデル。生成はやや遅めですが表現幅が広いです。',
  },
];

/** ステップ数を変更できない蒸留モデル（PDD）かどうか */
function isFixedStepModel(model) {
  return /-pdd\d/i.test(String(model || ''));
}

// サーバー再起動が必要な設定キー
function requiresServerRestart(prevCfg, nextCfg) {
  if (prevCfg.ttsHost !== nextCfg.ttsHost || prevCfg.ttsPort !== nextCfg.ttsPort) return true;
  if (prevCfg.numSteps !== nextCfg.numSteps) return true;
  if (prevCfg.chunkingEnabled !== nextCfg.chunkingEnabled) return true;
  const ps = prevCfg.server || {};
  const ns = nextCfg.server || {};
  const serverKeys = [
    'backend',
    'computeDevice',
    'preferredDeviceName',
    'hfCheckpoint',
    'codecRepo',
    'speechModel',
    'speechExePath',
    'wsl3Image',
    'wsl3ContainerName',
    'wsl3HfVolume',
    'wsl3UseGpu',
    'modelDevice',
    'codecDevice',
    'modelPrecision',
    'codecPrecision',
    'sdpaCudnn',
    'emptyCacheInterval',
    'preload',
    'serverDir',
  ];
  return serverKeys.some((k) => ps[k] !== ns[k]);
}

/**
 * 設定オブジェクトを正規化・バリデーションする
 * @param {Object} raw
 * @returns {Object}
 */
function normalizeConfig(raw) {
  const merged = deepMerge(DEFAULT_CONFIG, raw || {});

  merged.enabled = Boolean(merged.enabled);
  merged.integrationMode = merged.integrationMode === 'openai_tts' ? 'openai_tts' : 'plugin';
  merged.playbackTarget = ['pc', 'browser', 'both'].includes(merged.playbackTarget)
    ? merged.playbackTarget
    : 'pc';
  merged.fallbackToOneComme = Boolean(merged.fallbackToOneComme);
  merged.webPort = Math.round(clampNumber(merged.webPort, 1024, 65535, DEFAULT_CONFIG.webPort));
  merged.ttsHost = String(merged.ttsHost || DEFAULT_CONFIG.ttsHost).trim() || '127.0.0.1';
  merged.ttsPort = Math.round(clampNumber(merged.ttsPort, 1024, 65535, DEFAULT_CONFIG.ttsPort));
  merged.autoStartServer = Boolean(merged.autoStartServer);
  merged.warmupOnStart = Boolean(merged.warmupOnStart);
  merged.latencyTargetMs = Math.round(clampNumber(merged.latencyTargetMs, 200, 10000, 1000));
  merged.voice = String(merged.voice || '').trim();
  merged.stylePreset = String(merged.stylePreset || 'natural').trim();
  merged.inlineTag = String(merged.inlineTag || '').trim();
  merged.styleCaption = String(merged.styleCaption || '').trim();
  merged.speed = Number(clampNumber(merged.speed, 0.5, 2.0, 1.0).toFixed(2));
  merged.volume = Number(clampNumber(merged.volume, 0.0, 1.0, 0.85).toFixed(2));
  merged.seedEnabled = Boolean(merged.seedEnabled);
  merged.seed = Math.round(clampNumber(merged.seed, 0, 2147483647, 42));
  merged.numSteps = Math.round(clampNumber(merged.numSteps, 0, 100, 0));
  merged.chunkingEnabled = Boolean(merged.chunkingEnabled);
  merged.checkUpdates = merged.checkUpdates !== false;
  merged.splitPlayback = merged.splitPlayback !== false;
  merged.maxTextLength = Math.round(clampNumber(merged.maxTextLength, 10, 500, 80));
  merged.maxQueueSize = Math.round(clampNumber(merged.maxQueueSize, 0, 500, 0));
  merged.skipEmptyOrUrlOnly = Boolean(merged.skipEmptyOrUrlOnly);

  const s = merged.server || {};
  s.backend = ['auto', 'wsl3', 'irodori-server', 'speech-cpp'].includes(s.backend) ? s.backend : 'auto';
  s.computeDevice = ['auto', 'dgpu', 'igpu', 'cpu'].includes(s.computeDevice)
    ? s.computeDevice
    : 'auto';
  s.preferredDeviceName = String(s.preferredDeviceName || '').trim();
  s.hfCheckpoint = String(s.hfCheckpoint || DEFAULT_CONFIG.server.hfCheckpoint).trim();
  s.codecRepo = String(s.codecRepo || DEFAULT_CONFIG.server.codecRepo).trim();
  s.speechModel = String(s.speechModel || DEFAULT_CONFIG.server.speechModel).trim();
  s.speechExePath = String(s.speechExePath || '').trim();
  s.wsl3Image = String(s.wsl3Image || 'onecom-irodori:latest').trim();
  s.wsl3ContainerName = String(s.wsl3ContainerName || 'onecom-irodori-tts').trim().replace(/[^a-zA-Z0-9_.\-]/g, '-');
  s.wsl3HfVolume = String(s.wsl3HfVolume || 'onecom-irodori-hf').trim().replace(/[^a-zA-Z0-9_.\-]/g, '-');
  s.wsl3UseGpu = ['auto', 'always', 'never'].includes(s.wsl3UseGpu) ? s.wsl3UseGpu : 'auto';
  s.modelDevice = ['auto', 'cuda', 'cpu'].includes(s.modelDevice) ? s.modelDevice : 'auto';
  s.codecDevice = ['auto', 'cuda', 'cpu'].includes(s.codecDevice) ? s.codecDevice : 'cpu';
  s.modelPrecision = ['bf16', 'fp32'].includes(s.modelPrecision) ? s.modelPrecision : 'bf16';
  s.codecPrecision = ['bf16', 'fp32'].includes(s.codecPrecision) ? s.codecPrecision : 'fp32';
  // CPU環境でbf16を指定するとエラー・低速化するためfp32を強制
  if (s.codecDevice === 'cpu') {
    s.codecPrecision = 'fp32';
  }
  if (s.modelDevice === 'cpu') {
    s.modelPrecision = 'fp32';
  }
  s.sdpaCudnn = String(s.sdpaCudnn === '1' ? '1' : '0');
  s.emptyCacheInterval = Math.round(clampNumber(s.emptyCacheInterval, 0, 100, 5));
  s.preload = Boolean(s.preload);
  s.serverDir = String(s.serverDir || '').trim();
  merged.server = s;

  return merged;
}

/**
 * 設定の永続化マネージャ（わんコメ store / スタンドアロン state.json 両対応）
 */
/**
 * 使用する WSL 3 イメージ名。iGPU（Intel XPU）版は PyTorch が別物なので ':igpu' タグに分ける
 */
function resolveWsl3Image(server = {}) {
  const image = server.wsl3Image || 'onecom-irodori:latest';
  if (server.computeDevice !== 'igpu' || !['auto', 'wsl3', undefined].includes(server.backend)) return image;
  return `${image.replace(/:[^:/]*$/, '')}:igpu`;
}

/** コンテナ内での BGM 除去モデルの保存先（読み上げモデルと同じボリューム） */
const WSL3_BGM_MODEL_DIR = '/root/.cache/huggingface/audio-separator-models';

class ConfigManager {
  constructor({ pluginDir, store = null, initialData = null }) {
    this.pluginDir = pluginDir;
    this.store = store;
    this.statePath = path.join(pluginDir, 'state.json');
    this.config = this._load(initialData);
  }

  _load(initialData) {
    let raw = {};
    if (this.store && typeof this.store.get === 'function') {
      try {
        const stored = this.store.store || (initialData && typeof initialData === 'object' ? initialData : {});
        if (stored && typeof stored === 'object') {
          raw = stored;
        }
      } catch {
        raw = initialData && typeof initialData === 'object' ? initialData : {};
      }
    } else if (fs.existsSync(this.statePath)) {
      try {
        raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      } catch {
        raw = {};
      }
    } else if (initialData && typeof initialData === 'object') {
      raw = initialData;
    }
    return normalizeConfig(raw);
  }

  get() {
    return this.config;
  }

  update(partial) {
    const prev = this.config;
    const merged = deepMerge(prev, partial || {});
    const next = normalizeConfig(merged);
    const needsRestart = requiresServerRestart(prev, next);
    this.config = next;
    this._save(next);
    return { config: next, needsRestart };
  }

  _save(cfg) {
    if (this.store && typeof this.store.set === 'function') {
      try {
        this.store.set(cfg);
        return;
      } catch {
        try {
          for (const key of Object.keys(cfg)) {
            this.store.set(key, cfg[key]);
          }
          return;
        } catch {
          // state.json へフォールバック
        }
      }
    }
    try {
      ensureDir(this.pluginDir);
      fs.writeFileSync(this.statePath, JSON.stringify(cfg, null, 2), 'utf8');
    } catch {
      // 書き込み失敗は無視
    }
  }
}

module.exports = {
  DEFAULT_CONFIG,
  STYLE_PRESETS,
  MODEL_PRESETS,
  SPEECH_MODEL_PRESETS,
  normalizeConfig,
  requiresServerRestart,
  isFixedStepModel,
  resolveWsl3Image,
  WSL3_BGM_MODEL_DIR,
  ConfigManager,
};
