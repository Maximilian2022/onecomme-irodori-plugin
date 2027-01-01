'use strict';

const path = require('path');
const { RingLogger, removeStaleAudio } = require('./src/utils');
const { DEFAULT_CONFIG, STYLE_PRESETS, ConfigManager } = require('./src/config');
const { HardwareDetector } = require('./src/hardware-detector');
const { SacDetector } = require('./src/sac-detector');
const { Wsl3SetupManager } = require('./src/wsl3-setup');
const { ServerManager } = require('./src/server-manager');
const { TtsClient } = require('./src/tts-client');
const { AudioPlayer } = require('./src/audio-player');
const { RecentCommenters, resolveVoiceOverrides } = require('./src/voice-rules');
const { YoutubeExtractor } = require('./src/youtube-extractor');
const { Updater, disarmOldBackups } = require('./src/updater');
const { WebServer } = require('./src/web-server');
const { version } = require('./package.json');

// わんコメが退避側の plugin.js を読み込む前に片付ける（v1.1.1 以前からの更新直後のみ）
disarmOldBackups(__dirname);

// ランタイムインスタンス保持
let runtime = null;
let exitHookRegistered = false;

function registerExitHooks() {
  if (exitHookRegistered) return;
  exitHookRegistered = true;

  const cleanupSync = () => {
    if (!runtime) return;
    try {
      if (runtime.audioPlayer) runtime.audioPlayer.destroy();
    } catch {
      // 無視
    }
    try {
      if (runtime.serverManager) runtime.serverManager.stopSync();
    } catch {
      // 無視
    }
  };

  process.on('exit', cleanupSync);
  process.on('SIGINT', () => {
    cleanupSync();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanupSync();
    process.exit(0);
  });
}

/**
 * プラグイン本体定義（わんコメ OnePlugin 仕様準拠）
 */
const plugin = {
  name: 'Irodori ボイスクローン読み上げ',
  uid: 'com.onecom.irodori-tts',
  version,
  author: 'onecom-irodori',
  url: `http://127.0.0.1:${DEFAULT_CONFIG.webPort}/`,
  permissions: ['comments', 'filter.speech'],
  defaultState: DEFAULT_CONFIG,

  /**
   * プラグイン有効化時 / わんコメ起動時に呼ばれる
   * @param {{ dir?: string, filepath?: string, store?: Object }} context
   * @param {Object} [initialData]
   */
  async init(context = {}, initialData = null) {
    // 既に初期化済みなら一旦クリーンアップ
    if (runtime) {
      await plugin.destroy();
    }

    const pluginDir = context.dir ? path.resolve(context.dir) : __dirname;
    const logger = new RingLogger(1000, '[onecom-irodori]');
    const staleCount = removeStaleAudio(pluginDir);
    if (staleCount > 0) logger.info(`前回の終了時に残った一時音声を ${staleCount} 件削除しました。`);
    const configManager = new ConfigManager({
      pluginDir,
      store: context.store || null,
      initialData,
    });
    const hardwareDetector = new HardwareDetector();
    const sacDetector = new SacDetector();
    const wsl3SetupManager = new Wsl3SetupManager({
      pluginDir,
      configManager,
      sacDetector,
      hardwareDetector,
      logger,
    });
    const ttsClient = new TtsClient({
      voicesDir: path.join(pluginDir, 'voices'),
      logger,
    });
    const serverManager = new ServerManager({
      pluginDir,
      configManager,
      logger,
      hardwareDetector,
      sacDetector,
      ttsClient,
    });
    const audioPlayer = new AudioPlayer({
      pluginDir,
      configManager,
      ttsClient,
      serverManager,
      logger,
    });
    const youtubeExtractor = new YoutubeExtractor({
      pluginDir,
      configManager,
      sacDetector,
      logger,
    });
    const updater = new Updater({ pluginDir, logger });
    const commenters = new RecentCommenters();
    const webServer = new WebServer({
      pluginDir,
      configManager,
      serverManager,
      ttsClient,
      audioPlayer,
      youtubeExtractor,
      hardwareDetector,
      sacDetector,
      wsl3SetupManager,
      updater,
      commenters,
      logger,
    });

    runtime = {
      pluginDir,
      logger,
      configManager,
      hardwareDetector,
      sacDetector,
      wsl3SetupManager,
      ttsClient,
      serverManager,
      audioPlayer,
      youtubeExtractor,
      updater,
      commenters,
      webServer,
    };

    registerExitHooks();

    // 設定UIサーバーを起動
    try {
      const uiUrl = await webServer.start();
      plugin.url = uiUrl + '/';
    } catch (err) {
      logger.error(`設定UIサーバー起動失敗: ${err.message}`);
    }

    // PC再生ワーカーを事前起動（初回コメントの300〜600ms遅延防止）
    audioPlayer.prewarm();

    // ハードウェア検出をバックグラウンドで開始し、自動起動設定がONならTTSサーバーも起動
    const cfg = configManager.get();
    if (cfg.autoStartServer) {
      serverManager.start().catch((err) => {
        logger.error(`TTSサーバー自動起動エラー: ${err.message}`);
      });
    } else {
      hardwareDetector.detectHardware({ speechExePath: serverManager.getSpeechExePath(cfg) }).catch(() => {});
      logger.info('autoStartServer が無効のため、TTSサーバーは手動起動待ちです。');
    }

    // 新しい版の確認だけを裏で行う（失敗しても通常どおり動作し、自動では適用しない）
    if (cfg.checkUpdates) {
      updater.check().then((s) => {
        if (s.available) logger.info(`新しい版 ${s.latest} があります（現在 ${s.current}）。設定画面から更新できます。`);
      });
    }

    logger.info(`プラグイン初期化完了 (dir=${pluginDir}, mode=${cfg.integrationMode}, device=${cfg.server.computeDevice})`);
  },

  /**
   * プラグイン無効化時 / わんコメ終了時に呼ばれる
   */
  async destroy() {
    if (!runtime) return;
    const current = runtime;
    runtime = null;

    current.logger.info('プラグインを終了し、関連プロセスを停止します...');
    try {
      current.audioPlayer.destroy();
    } catch {
      // 無視
    }
    try {
      await current.webServer.stop();
    } catch {
      // 無視
    }
    try {
      current.serverManager.stopSync();
    } catch {
      // 無視
    }
  },

  /**
   * 読み上げ直前フック（わんコメ標準読み上げテキストを受け取る）
   * @param {string|Object} text
   * @param {Object|null} userData
   * @param {Object} config
   * @param {Object} [comment]
   * @returns {Promise<string|boolean>}
   */
  async filterSpeech(text, userData, config, comment) {
    if (!runtime) return text;

    // 防御的ガード：もし第1引数がオブジェクトで渡される環境でもテキストを抽出
    let speechText = '';
    if (typeof text === 'string') {
      speechText = text;
    } else if (text && typeof text === 'object' && typeof text.text === 'string') {
      speechText = text.text;
    } else {
      return text;
    }

    const cfg = runtime.configManager.get();
    if (!cfg.enabled) {
      return text;
    }

    // わんコメv9標準 OpenAI TTS 連携モードでは、テキストはそのまま本体へ渡す
    // （本体側が http://127.0.0.1:18765/v1/audio/speech へ接続する）
    if (cfg.integrationMode === 'openai_tts') {
      return text;
    }

    // プラグイン完結モード：自前キューへ投入し、本体読み上げを抑止する。
    // 起動中に届いた分もキューに積み、準備ができ次第読み上げる
    const { state } = runtime.serverManager;
    if (state === 'ready' || (state === 'starting' && !cfg.fallbackToOneComme)) {
      runtime.commenters.add(comment);
      const voices = runtime.ttsClient.listVoices();
      runtime.audioPlayer.enqueue(speechText, resolveVoiceOverrides(comment, cfg, voices, STYLE_PRESETS));
      return false;
    }

    // 起動に失敗している場合は、コメントが無言で消えないよう設定によらず本体へ任せる
    if (cfg.fallbackToOneComme || state === 'error' || state === 'not_installed') {
      return text;
    }
    return false;
  },

  /**
   * わんコメ内蔵 REST API（/api/plugins/com.onecom.irodori-tts）応答
   * @param {Object} req
   * @returns {Promise<{ code: number, response: Object }>}
   */
  async request(req) {
    if (!runtime) {
      return { code: 503, response: { error: 'プラグインが初期化されていません。' } };
    }
    const baseUrl = runtime.webServer.getBaseUrl();
    const method = String((req && req.method) || 'GET').toUpperCase();

    if (method === 'GET') {
      return {
        code: 200,
        response: {
          name: plugin.name,
          uid: plugin.uid,
          version: plugin.version,
          uiUrl: `${baseUrl}/`,
          playerUrl: `${baseUrl}/player.html`,
          openaiBaseUrl: `${baseUrl}/v1`,
          server: runtime.serverManager.getStatus(),
          latency: runtime.audioPlayer.getLatencyStats(),
          queue: runtime.audioPlayer.getQueueInfo(),
        },
      };
    }

    return {
      code: 405,
      response: { error: `未対応のメソッドです: ${method}`, uiUrl: `${baseUrl}/` },
    };
  },
};

// スタンドアロン起動モード（開発・デバッグ用: node plugin.js --standalone）
if (require.main === module && process.argv.includes('--standalone')) {
  plugin.init({ dir: __dirname }).then(() => {
    console.info(`[onecom-irodori] スタンドアロンモードで起動しました: ${plugin.url}`);
    console.info('[onecom-irodori] 終了するには Ctrl+C を押してください。');
  }).catch((err) => {
    console.error('[onecom-irodori] スタンドアロン起動エラー:', err);
    process.exit(1);
  });
}

module.exports = plugin;
