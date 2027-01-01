'use strict';

const fs = require('fs');
const path = require('path');
const { deepMerge, clampNumber, ensureDir } = require('./utils');
const { normalizeVoiceRules } = require('./voice-rules');

// デフォルト設定（ゲーム＋OBS配信中前提の低負荷・1秒以内レスポンス構成）
const DEFAULT_CHECKPOINT = 'Aratako/Irodori-TTS-v5-Small-MF';
const FAST_CODEC = 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder';
const STANDARD_CODEC = 'Aratako/Semantic-DACVAE-Japanese-32dim';
// デコーダーを GPU に置くと、普段は約0.3〜0.8GB、一時的に約2.7GB 多く使う。ゲームの分を残せる容量を目安にする
const CODEC_GPU_MIN_MIB = 10000;

const DEFAULT_CONFIG = {
  settingsRevision: 1, // 保存済みの設定を新しい既定値へ移したかの目印（migrateConfig）
  enabled: true,
  integrationMode: 'plugin', // 'plugin' | 'openai_tts'
  playbackTarget: 'pc', // 'pc' | 'browser' | 'both'
  fallbackToOneComme: true, // TTSサーバー停止中は、わんコメ標準の読み上げに任せる
  webPort: 18765,
  ttsHost: '127.0.0.1',
  ttsPort: 18088,
  autoStartServer: true,
  warmupOnStart: true,
  openUiOnStart: false, // わんコメの起動時に設定画面を開く
  firstGuideShown: false, // 声の未登録・未セットアップで、設定画面を自動で開いたか（1回だけ）
  checkUpdates: true, // 起動時に GitHub で新しい版を確認する
  autoUpdate: false, // 新しい版があれば、わんコメの起動時に自動で適用する（checkUpdates が ON のときだけ）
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
  autoSpeed: true, // 待ちが増えたら話速を上げ、減ったら戻す
  autoSpeedStart: 3, // 待機数がこの数に達したら上げ始める
  autoSpeedMax: 1.3, // 自動で上げる話速の上限（1.5 を超えると文末が欠けやすい）
  voiceRules: normalizeVoiceRules(null), // コメントの種類や人ごとの声と話し方
  skipEmptyOrUrlOnly: true,
  server: {
    backend: 'auto', // 'auto' | 'wsl3' | 'docker' | 'irodori-server' | 'speech-cpp'
    computeDevice: 'auto', // 'auto' | 'dgpu' | 'igpu' | 'cpu'
    preferredDeviceName: '',
    hfCheckpoint: DEFAULT_CHECKPOINT,
    codecRepo: FAST_CODEC,
    speechModel: 'irodori-tts-v5-mf', // 'irodori-tts-v5-mf' | 'irodori-tts-v5-pdd4' | 'irodori-tts-v5-pdd2' | 'irodori-tts-v5'
    speechExePath: '', // 空なら <pluginDir>/runtime/speech-cpp/speech.exe
    wsl3Image: 'onecom-irodori:latest',
    wsl3ContainerName: 'onecom-irodori-tts',
    wsl3HfVolume: 'onecom-irodori-hf',
    wsl3UseGpu: 'auto', // 'auto' | 'always' | 'never'
    modelDevice: 'auto', // 'auto' | 'cuda' | 'cpu'
    codecDevice: 'auto', // 'auto'（VRAM に余裕があれば GPU）| 'cuda' | 'cpu'（VRAM 節約）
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
    label: 'v5 Small MF（標準・4ステップ）',
    hfCheckpoint: 'Aratako/Irodori-TTS-v5-Small-MF',
    description: '4ステップで合成します。応答が速く、どの GPU でも使えます。',
  },
  {
    id: 'v5-small-pdd4',
    label: 'v5 Small PDD（4ステップ・読み間違いが少ない）',
    hfCheckpoint: 'dena-ai/Irodori-TTS-v5-Small-PDD-4step',
    description: 'DeNA による蒸留版です。配布元の評価では、MF より読み間違いが少なく、声の似かたは同程度です。初回に約5GBをダウンロードします。',
  },
  {
    id: 'v5-small-int8',
    label: 'v5 Small INT8（VRAM 節約・応答は遅め・NVIDIA 専用）',
    hfCheckpoint: 'Aratako/Irodori-TTS-v5-Small-Quantized/int8-weight-only',
    description: 'MF より VRAM を約2GB 節約します。40ステップで合成するため、応答は遅くなります（RTX 5090 で約1秒）。',
  },
  {
    id: 'v5-small',
    label: 'v5 Small（40ステップ・高性能な GPU 向け）',
    hfCheckpoint: 'Aratako/Irodori-TTS-v5-Small',
    description: '蒸留していない元のモデルです。計算量が多いため、性能の高い NVIDIA GPU でお使いください。初回に約5GBをダウンロードします。',
  },
];

// 音声デコーダーの選択肢
const CODEC_PRESETS = [
  {
    id: 'fast',
    label: 'Fast-Decoder（標準・24kHz）',
    codecRepo: FAST_CODEC,
    description: '軽く、どの GPU でも使えます。',
  },
  {
    id: 'standard',
    label: '標準デコーダー（48kHz・NVIDIA GPU 専用）',
    codecRepo: STANDARD_CODEC,
    description: '高い音域まで出力します。デコーダーを GPU で動かすため、VRAM を多く使います。初回に約0.4GBをダウンロードします。',
  },
];

/** 起動に専用の処理が必要な PDD モデル（Irodori-TTS-Server 用）かどうか */
function isPddCheckpoint(checkpoint) {
  return /PDD-\d+step/i.test(String(checkpoint || ''));
}

/**
 * 選ばれたモデルとデコーダーを、実際に使う GPU で動く組み合わせに決める
 * @param {Object} server cfg.server
 * @param {{ cuda?: boolean, igpu?: boolean, memoryMiB?: number }} gpu
 * @returns {{ checkpoint: string, codecRepo: string, codecDevice: string, notes: string[] }}
 */
function resolveModelSetup(server = {}, { cuda = false, igpu = false, memoryMiB = 0 } = {}) {
  const notes = [];
  let checkpoint = server.hfCheckpoint || DEFAULT_CHECKPOINT;
  let codecRepo = server.codecRepo || FAST_CODEC;
  if (!cuda && /Small-Quantized/i.test(checkpoint)) {
    checkpoint = DEFAULT_CHECKPOINT;
    notes.push('INT8 モデルは NVIDIA GPU 専用のため、v5 Small MF を使います。');
  }
  const standard = codecRepo === STANDARD_CODEC;
  let codecDevice = 'cpu';
  if (igpu) {
    codecDevice = 'xpu'; // デコーダーと電子透かしも iGPU に置くのが最速（CPU併用より0.1〜0.7秒短い）
  } else if (cuda && (server.codecDevice === 'cuda'
    || (server.codecDevice !== 'cpu' && (standard || memoryMiB >= CODEC_GPU_MIN_MIB)))) {
    codecDevice = 'cuda';
  }
  if (standard && codecDevice !== 'cuda') {
    codecRepo = FAST_CODEC;
    notes.push('標準デコーダーは NVIDIA GPU で動かすときだけ使えるため、Fast-Decoder を使います。');
  }
  return { checkpoint, codecRepo, codecDevice, notes };
}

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
/**
 * 以前の版で保存された設定を、新しい既定値へ一度だけ移す
 */
function migrateConfig(raw) {
  if (!raw || typeof raw !== 'object' || raw.settingsRevision >= 1) return raw;
  // v1.1.3 以前は既定値が CPU だった。自分で選んだ値と区別できないため、まとめて自動にする
  if (raw.server?.codecDevice !== 'cpu') return raw;
  return { ...raw, server: { ...raw.server, codecDevice: 'auto' } };
}

function normalizeConfig(raw) {
  const merged = deepMerge(DEFAULT_CONFIG, raw || {});

  merged.settingsRevision = DEFAULT_CONFIG.settingsRevision;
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
  merged.autoUpdate = merged.autoUpdate === true;
  merged.openUiOnStart = Boolean(merged.openUiOnStart);
  merged.firstGuideShown = Boolean(merged.firstGuideShown);
  merged.splitPlayback = merged.splitPlayback !== false;
  merged.maxTextLength = Math.round(clampNumber(merged.maxTextLength, 10, 500, 80));
  merged.maxQueueSize = Math.round(clampNumber(merged.maxQueueSize, 0, 500, 0));
  merged.autoSpeed = merged.autoSpeed !== false;
  merged.autoSpeedStart = Math.round(clampNumber(merged.autoSpeedStart, 1, 100, 3));
  merged.autoSpeedMax = Number(clampNumber(merged.autoSpeedMax, 1.0, 1.5, 1.3).toFixed(2));
  merged.voiceRules = normalizeVoiceRules(merged.voiceRules);
  merged.skipEmptyOrUrlOnly = Boolean(merged.skipEmptyOrUrlOnly);

  const s = merged.server || {};
  s.backend = ['auto', 'wsl3', 'docker', 'irodori-server', 'speech-cpp'].includes(s.backend) ? s.backend : 'auto';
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
  s.codecDevice = ['auto', 'cuda', 'cpu'].includes(s.codecDevice) ? s.codecDevice : 'auto';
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
 * 使用するコンテナイメージ名（WSL 3・Docker Desktop 共通）。iGPU（Intel XPU）版は PyTorch が別物なので ':igpu' タグに分ける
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
    return normalizeConfig(migrateConfig(raw));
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
  CODEC_PRESETS,
  SPEECH_MODEL_PRESETS,
  normalizeConfig,
  requiresServerRestart,
  isFixedStepModel,
  isPddCheckpoint,
  resolveModelSetup,
  resolveWsl3Image,
  WSL3_BGM_MODEL_DIR,
  ConfigManager,
};
