'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { URL } = require('url');
const { STYLE_PRESETS, MODEL_PRESETS, CODEC_PRESETS, SPEECH_MODEL_PRESETS, resolveWsl3Image } = require('./config');
const { sanitizeVoiceId, privateText } = require('./utils');
const { buildDiagnosticsReport } = require('./diagnostics');
const { ruleVoices } = require('./voice-rules');
const { version: PLUGIN_VERSION } = require('../package.json');

const MAX_JSON_BODY = 20 * 1024 * 1024;
const MAX_BINARY_BODY = 100 * 1024 * 1024;
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;

/**
 * プラグイン設定UI・OBSプレイヤー・OpenAI互換プロキシを提供するローカルHTTPサーバー
 */
class WebServer {
  constructor({
    pluginDir,
    configManager,
    serverManager,
    ttsClient,
    audioPlayer,
    youtubeExtractor,
    hardwareDetector = null,
    sacDetector = null,
    wsl3SetupManager = null,
    updater = null,
    commenters = null,
    reloadPlugin = null,
    logger,
  }) {
    this.pluginDir = pluginDir;
    this.uiDir = path.join(pluginDir, 'ui');
    this.configManager = configManager;
    this.serverManager = serverManager;
    this.ttsClient = ttsClient;
    this.audioPlayer = audioPlayer;
    this.youtubeExtractor = youtubeExtractor;
    this.hardwareDetector = hardwareDetector;
    this.sacDetector = sacDetector;
    this.wsl3SetupManager = wsl3SetupManager;
    this.updater = updater;
    this.commenters = commenters;
    this.reloadPlugin = reloadPlugin;
    this.uiSeen = false; // 設定画面が開かれているか（起動してから一度でも接続があったか）
    this.logger = logger;

    this.server = null;
    this.port = null;
    this._heartbeatTimer = null;
  }

  getBaseUrl() {
    const port = this.port || this.configManager.get().webPort || 18765;
    return `http://127.0.0.1:${port}`;
  }

  /**
   * ボイスの登録・削除・切替を稼働中のサーバーへ反映する
   * - speech-cpp: 再起動して --add-voice に反映する
   * - それ以外: 参照音声を先に変換させ、切替直後の1通目の遅延を防ぐ
   */
  _onVoicesChanged() {
    if (this.serverManager && this.serverManager.activeBackend !== 'speech-cpp') {
      this.serverManager.warmupVoice();
      return;
    }
    if (
      this.serverManager &&
      this.serverManager.activeBackend === 'speech-cpp' &&
      (this.serverManager.state === 'ready' || this.serverManager.state === 'starting')
    ) {
      this.logger.info('speech.cpp 稼働中のボイス変更を検出したため、サーバーを再起動して反映します。');
      this.serverManager.restart().catch((err) => {
        this.logger.warn(`speech.cpp 再起動エラー: ${err.message}`);
      });
    }
  }

  /**
   * セットアップの最後にモデルを準備し、終わったらサーバーを起動するための処理
   */
  _modelPrepareHooks() {
    const sm = this.serverManager;
    let wasRunning = false;
    return {
      buildPrepareArgs: (cfg, useGpu) => sm.buildWsl3RunArgs(cfg, null, useGpu, true),
      beforePrepare: async () => {
        wasRunning = ['ready', 'starting'].includes(sm.state);
        if (wasRunning) await sm.stop();
      },
      afterFinish: () => {
        if (wasRunning || this.configManager.get().autoStartServer) {
          sm.start().catch((err) => this.logger.error(`サーバー起動エラー: ${err.message}`));
        }
      },
    };
  }

  async start() {
    if (this.server) return this.getBaseUrl();
    const port = Number(this.configManager.get().webPort) || 18765;

    this.server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        this.logger.error(`HTTP処理エラー: ${err.message}`);
        if (!res.headersSent) {
          this._sendJson(res, 500, { error: err.message || '内部サーバーエラー' });
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        const addr = this.server.address();
        this.port = addr && typeof addr === 'object' ? addr.port : port;
        resolve();
      });
    });

    this._heartbeatTimer = setInterval(() => {
      for (const client of this.audioPlayer.sseClients) {
        try {
          client.write(': ping\n\n');
        } catch {
          this.audioPlayer.sseClients.delete(client);
        }
      }
    }, 15000);

    this.logger.info(`設定UIサーバーを起動しました: ${this.getBaseUrl()}/`);
    return this.getBaseUrl();
  }

  async stop() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise((resolve) => {
      srv.close(() => resolve());
      // SSE（OBSプレイヤー）は自分からは切れないため、明示的に切断する
      srv.closeAllConnections();
    });
    this.logger.info('設定UIサーバーを停止しました。');
  }

  _setCors(req, res) {
    const origin = req.headers.origin;
    if (origin && LOCAL_ORIGIN.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    } else if (!origin) {
      res.setHeader('Access-Control-Allow-Origin', 'http://127.0.0.1');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }

  /**
   * 他サイトのページからの操作（CSRF）と DNS リバインディングを拒否する。
   * 設定APIは起動コマンドも変更できるため、ローカル以外からの要求は受け付けない。
   */
  _isTrustedRequest(req, pathname) {
    const local = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;
    if (!local.test(String(req.headers.host || ''))) return false;
    // 音声合成だけの OpenAI 互換 API は、わんコメ本体の画面（独自 Origin）からも呼ばれる
    if (pathname.startsWith('/v1/')) return true;
    const origin = req.headers.origin;
    if (origin) return LOCAL_ORIGIN.test(origin);
    // 読み上げの操作は Stream Deck などから GET でも呼べるため、他サイトの画像や埋め込みからの GET も断る
    if (pathname.startsWith('/api/queue/')) return req.headers['sec-fetch-site'] !== 'cross-site';
    return req.method === 'GET' || req.headers['sec-fetch-site'] !== 'cross-site';
  }

  _sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  _sendStatic(res, filename, contentType) {
    const fullPath = path.join(this.uiDir, filename);
    if (!fs.existsSync(fullPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const content = fs.readFileSync(fullPath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });
    res.end(content);
  }

  _readBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          reject(new Error(`リクエストサイズが上限 (${Math.round(maxBytes / 1024 / 1024)}MB) を超えています。`));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  async _readJson(req) {
    const buf = await this._readBody(req, MAX_JSON_BODY);
    if (buf.length === 0) return {};
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      throw new Error('JSONの解析に失敗しました。');
    }
  }

  async _handleRequest(req, res) {
    const parsed = new URL(req.url || '/', this.getBaseUrl());
    const pathname = parsed.pathname;
    if (!this._isTrustedRequest(req, pathname)) {
      return this._sendJson(res, 403, { error: 'このPC以外、または他のサイトからのアクセスは許可されていません。' });
    }

    this._setCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 静的UIファイル
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return this._sendStatic(res, 'index.html', 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && pathname === '/app.js') {
      return this._sendStatic(res, 'app.js', 'application/javascript; charset=utf-8');
    }
    if (req.method === 'GET' && pathname === '/styles.css') {
      return this._sendStatic(res, 'styles.css', 'text/css; charset=utf-8');
    }
    if (req.method === 'GET' && pathname === '/player.html') {
      return this._sendStatic(res, 'player.html', 'text/html; charset=utf-8');
    }

    // ハードウェア検出 API
    if (req.method === 'GET' && pathname === '/api/hardware') {
      const force = parsed.searchParams.get('refresh') === '1';
      if (!this.hardwareDetector) {
        return this._sendJson(res, 200, { dgpus: [], igpus: [], vulkanDevices: [], recommended: null });
      }
      const hw = await this.hardwareDetector.detectHardware({
        speechExePath: this.serverManager.getSpeechExePath(),
        force,
      });
      return this._sendJson(res, 200, hw);
    }

    // SAC & WSL 3 診断 API
    if (req.method === 'GET' && pathname === '/api/sac') {
      const force = parsed.searchParams.get('refresh') === '1';
      if (!this.sacDetector) {
        return this._sendJson(res, 200, {
          sac: { code: null, state: 'unknown', label: '未初期化' },
          wsl3: { available: false, wslcPath: null, version: '', imageName: '', imageBuilt: false },
          recommendWsl3: false,
        });
      }
      const cfg = this.configManager.get();
      const info = await this.sacDetector.detect({
        imageName: resolveWsl3Image(cfg.server),
        docker: cfg.server.backend === 'docker',
        force,
      });
      return this._sendJson(res, 200, info);
    }

    // WSL 3 自動セットアップ API
    if (req.method === 'POST' && pathname === '/api/wsl3/setup') {
      if (!this.wsl3SetupManager) {
        return this._sendJson(res, 503, { error: 'WSL 3 セットアップ機能が初期化されていません。' });
      }
      const body = await this._readJson(req);
      try {
        const job = await this.wsl3SetupManager.startSetup({
          target: body.target === 'docker' ? 'docker' : 'wsl3',
          backendExtra: body.backendExtra || 'auto',
          autoSwitch: body.autoSwitch !== false,
          ...this._modelPrepareHooks(),
        });
        return this._sendJson(res, 202, { job });
      } catch (err) {
        return this._sendJson(res, 400, { error: err.message });
      }
    }
    if (req.method === 'GET' && pathname.startsWith('/api/wsl3/setup/')) {
      if (!this.wsl3SetupManager) return this._sendJson(res, 404, { error: '未初期化' });
      const jobId = pathname.slice('/api/wsl3/setup/'.length);
      const job = this.wsl3SetupManager.getJob(jobId);
      if (!job) return this._sendJson(res, 404, { error: 'ジョブが見つかりません。' });
      return this._sendJson(res, 200, { job });
    }
    if (req.method === 'POST' && pathname === '/api/wsl3/update-wsl') {
      if (!this.wsl3SetupManager) {
        return this._sendJson(res, 503, { error: 'WSL 3 セットアップ機能が初期化されていません。' });
      }
      const result = await this.wsl3SetupManager.runWslUpdate();
      return this._sendJson(res, result.ok ? 200 : 500, result);
    }

    // プラグイン本体の更新 API
    const updateAction = (pathname.match(/^\/api\/update\/(check|apply|rollback)$/) || [])[1];
    if (req.method === 'POST' && updateAction) {
      if (!this.updater) return this._sendJson(res, 503, { error: '更新機能が初期化されていません。' });
      // docker / scripts をビルドが読んでいる間は入れ替えない
      if (updateAction !== 'check' && this.wsl3SetupManager?.activeJobId) {
        return this._sendJson(res, 409, { error: 'セットアップの完了後にもう一度お試しください。' });
      }
      if (updateAction !== 'check' && this.youtubeExtractor?.activeJobId) {
        return this._sendJson(res, 409, { error: '声の登録が終わってから、もう一度お試しください。' });
      }
      try {
        const update = await this.updater[updateAction]();
        const reloading = Boolean(updateAction !== 'check' && update.restartRequired && this.reloadPlugin);
        if (reloading) {
          // この応答を返し終えてから読み直す（このサーバー自身も止まるため）
          res.once('close', () => setTimeout(() => {
            this.reloadPlugin().catch((err) => this.logger.error(`読み直しに失敗しました: ${err.message}`));
          }, 100));
          res.setHeader('Connection', 'close');
        }
        return this._sendJson(res, 200, { update, reloading });
      } catch (err) {
        this.logger.error(`更新エラー: ${err.message}`);
        return this._sendJson(res, 400, { error: err.message });
      }
    }

    // 環境の作り直し API（進捗は /api/wsl3/setup/:id で取得する）
    const rebuildTarget = (pathname.match(/^\/api\/rebuild\/(container|venv)$/) || [])[1];
    if (req.method === 'POST' && rebuildTarget) {
      if (!this.wsl3SetupManager) return this._sendJson(res, 503, { error: 'セットアップ機能が初期化されていません。' });
      if (this.updater?.busy) return this._sendJson(res, 409, { error: '更新の完了後にもう一度お試しください。' });
      try {
        const sm = this.serverManager;
        let wasRunning = false;
        const job = rebuildTarget === 'container'
          ? await this.wsl3SetupManager.startSetup({ target: this.configManager.get().server.backend === 'docker' ? 'docker' : 'wsl3', noCache: true, ...this._modelPrepareHooks() })
          : await this.wsl3SetupManager.startVenvRebuild({
            beforeStart: async () => {
              wasRunning = sm.activeBackend === 'irodori-server' && ['ready', 'starting'].includes(sm.state);
              if (wasRunning) await sm.stop();
            },
            afterFinish: () => {
              if (wasRunning) sm.start().catch((err) => this.logger.error(`サーバー再開エラー: ${err.message}`));
            },
          });
        return this._sendJson(res, 202, { job });
      } catch (err) {
        return this._sendJson(res, 400, { error: err.message });
      }
    }

    // ステータス・ログ・プリセット
    if (req.method === 'GET' && pathname === '/api/status') {
      if (req.headers['sec-fetch-mode']) this.uiSeen = true; // ブラウザからの接続だけに付く
      const cfg = this.configManager.get();
      const baseUrl = this.getBaseUrl();
      const hardware = this.hardwareDetector
        ? (this.hardwareDetector.getCached() || await this.hardwareDetector.detectHardware({ speechExePath: this.serverManager.getSpeechExePath() }))
        : null;
      const sac = this.sacDetector
        ? (this.sacDetector.getCached() || await this.sacDetector.detect({ imageName: resolveWsl3Image(cfg.server), docker: cfg.server.backend === 'docker' }))
        : null;
      return this._sendJson(res, 200, {
        server: this.serverManager.getStatus(),
        hardware,
        sac,
        update: this.updater ? this.updater.getStatus() : null,
        wsl3Setup: this.wsl3SetupManager ? this.wsl3SetupManager.getLatestJob() : null,
        latency: this.audioPlayer.getLatencyStats(),
        queue: this.audioPlayer.getQueueInfo(),
        config: cfg,
        presets: {
          styles: STYLE_PRESETS,
          models: MODEL_PRESETS,
          codecs: CODEC_PRESETS,
          speechModels: SPEECH_MODEL_PRESETS,
        },
        urls: {
          ui: `${baseUrl}/`,
          player: `${baseUrl}/player.html`,
          openaiBase: `${baseUrl}/v1`,
          queueToggle: `${baseUrl}/api/queue/toggle`,
          queueSkip: `${baseUrl}/api/queue/skip`,
          queueClear: `${baseUrl}/api/queue/clear`,
        },
      });
    }

    if (req.method === 'GET' && pathname === '/api/logs') {
      const limit = Number(parsed.searchParams.get('limit')) || 200;
      return this._sendJson(res, 200, { entries: this.logger.getEntries(limit) });
    }

    // 不具合の報告に添える記録
    if (req.method === 'GET' && pathname === '/api/diagnostics') {
      const report = await buildDiagnosticsReport({ ...this, version: PLUGIN_VERSION });
      const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="onecomme-irodori-log-${stamp}.txt"`,
        'Cache-Control': 'no-store',
      });
      res.end(report);
      return;
    }

    // 設定取得・更新
    if (req.method === 'GET' && pathname === '/api/config') {
      return this._sendJson(res, 200, { config: this.configManager.get() });
    }
    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await this._readJson(req);
      const prev = this.configManager.get();
      const { config, needsRestart } = this.configManager.update(body);
      const voicesChanged = config.voice !== prev.voice || String(ruleVoices(config.voiceRules)) !== String(ruleVoices(prev.voiceRules));
      if (voicesChanged && this.serverManager.activeBackend !== 'speech-cpp') {
        this.serverManager.warmupVoice();
      }
      this.logger.info(`設定を保存しました（サーバー再起動必要=${needsRestart}）`);
      return this._sendJson(res, 200, { config, needsRestart });
    }

    // サーバー制御
    if (req.method === 'POST' && pathname === '/api/server/start') {
      const status = await this.serverManager.start();
      return this._sendJson(res, 200, { server: status });
    }
    if (req.method === 'POST' && pathname === '/api/server/stop') {
      const status = await this.serverManager.stop();
      return this._sendJson(res, 200, { server: status });
    }
    if (req.method === 'POST' && pathname === '/api/server/restart') {
      const status = await this.serverManager.restart();
      return this._sendJson(res, 200, { server: status });
    }

    // ボイス一覧
    if (req.method === 'GET' && pathname === '/api/voices') {
      return this._sendJson(res, 200, {
        voices: this.ttsClient.listVoices(),
        selected: this.configManager.get().voice,
      });
    }

    // ボイスアップロード
    if (req.method === 'POST' && pathname === '/api/voices/upload') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      let voiceName = parsed.searchParams.get('name') || '';
      let ext = parsed.searchParams.get('ext') || '.wav';
      let buffer;

      if (contentType.includes('application/json')) {
        const body = await this._readJson(req);
        voiceName = body.name || voiceName || `voice_${Date.now()}`;
        ext = body.ext || ext;
        const b64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
        if (!b64) return this._sendJson(res, 400, { error: '音声データが空です。' });
        buffer = Buffer.from(b64, 'base64');
      } else {
        buffer = await this._readBody(req, MAX_BINARY_BODY);
        if (!voiceName) voiceName = `voice_${Date.now()}`;
      }

      if (buffer.length === 0) {
        return this._sendJson(res, 400, { error: '音声データが空です。' });
      }
      // BGM・雑音を除去してから登録する（進捗は /api/voices/youtube/:id で取得する）
      let warning = '';
      if (parsed.searchParams.get('clean') === '1') {
        if (this.youtubeExtractor.canExtract()) {
          try {
            const job = this.youtubeExtractor.startJob({
              inputBuffer: buffer,
              durationSec: 120,
              voiceId: voiceName,
              autoSelect: parsed.searchParams.get('select') === '1' || !this.configManager.get().voice,
              onComplete: () => this._onVoicesChanged(),
            });
            return this._sendJson(res, 202, { job });
          } catch (err) {
            return this._sendJson(res, 400, { error: err.message });
          }
        }
        warning = '雑音除去の環境が未セットアップのため、元の音声のまま登録しました。';
      }
      const saved = this.ttsClient.saveVoiceFile(voiceName, buffer, ext);
      if (parsed.searchParams.get('select') === '1' || !this.configManager.get().voice) {
        this.configManager.update({ voice: saved.id });
      }
      this.logger.info(`ボイスを登録しました: ${privateText(saved.filename)} (${saved.size} bytes)`);
      this._onVoicesChanged();
      return this._sendJson(res, 200, {
        voice: saved,
        warning,
        voices: this.ttsClient.listVoices(),
        selected: this.configManager.get().voice,
      });
    }

    // ボイス試聴配信
    if (req.method === 'GET' && pathname.startsWith('/api/voices/audio/')) {
      const rawId = decodeURIComponent(pathname.slice('/api/voices/audio/'.length));
      const found = this.ttsClient.findVoiceFile(rawId);
      if (!found) return this._sendJson(res, 404, { error: '指定されたボイスが見つかりません。' });
      const data = fs.readFileSync(found.fullPath);
      res.writeHead(200, {
        'Content-Type': found.mimeType,
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
      });
      res.end(data);
      return;
    }

    // ボイス削除
    if (req.method === 'DELETE' && pathname.startsWith('/api/voices/')) {
      const rawId = decodeURIComponent(pathname.slice('/api/voices/'.length));
      const safeId = sanitizeVoiceId(rawId);
      const deleted = this.ttsClient.deleteVoiceFile(rawId);
      if (!deleted) return this._sendJson(res, 404, { error: '指定されたボイスが見つかりません。' });
      const cfg = this.configManager.get();
      if (cfg.voice === rawId || cfg.voice === safeId) {
        const rest = this.ttsClient.listVoices();
        this.configManager.update({ voice: rest[0] ? rest[0].id : '' });
      }
      this.logger.info(`ボイスを削除しました: ${privateText(rawId)}`);
      this._onVoicesChanged();
      return this._sendJson(res, 200, {
        deleted: true,
        voices: this.ttsClient.listVoices(),
        selected: this.configManager.get().voice,
      });
    }

    // YouTube音声自動抽出
    if (req.method === 'POST' && pathname === '/api/voices/youtube') {
      const body = await this._readJson(req);
      try {
        const job = this.youtubeExtractor.startJob({
          url: body.url,
          voiceId: body.voiceId,
          startTime: body.startTime,
          durationSec: body.durationSec,
          removeBgm: body.removeBgm !== false,
          maxClipSec: body.maxClipSec,
          autoSelect: body.autoSelect !== false,
          onComplete: () => this._onVoicesChanged(),
        });
        return this._sendJson(res, 202, { job });
      } catch (err) {
        return this._sendJson(res, 400, { error: err.message });
      }
    }
    if (req.method === 'GET' && pathname.startsWith('/api/voices/youtube/')) {
      const jobId = pathname.slice('/api/voices/youtube/'.length);
      const job = this.youtubeExtractor.getJob(jobId);
      if (!job) return this._sendJson(res, 404, { error: 'ジョブが見つかりません。' });
      return this._sendJson(res, 200, { job });
    }

    // テスト読み上げ
    if (req.method === 'POST' && pathname === '/api/test-speech') {
      const body = await this._readJson(req);
      const cfg = this.configManager.get();
      const text = String(body.text || 'こんにちは！わんコメの読み上げテストです。').trim();
      const overrides = {
        skipPreprocess: true,
        voice: body.voice !== undefined ? body.voice : cfg.voice,
        styleCaption: body.styleCaption !== undefined ? body.styleCaption : cfg.styleCaption,
        inlineTag: body.inlineTag !== undefined ? body.inlineTag : cfg.inlineTag,
        speed: body.speed !== undefined ? body.speed : cfg.speed,
        seedEnabled: body.seedEnabled !== undefined ? body.seedEnabled : cfg.seedEnabled,
        seed: body.seed !== undefined ? body.seed : cfg.seed,
      };

      const server = this.serverManager ? this.serverManager.getStatus() : null;
      if (server && server.state !== 'ready' && !(await this.serverManager.checkHealth(cfg, 800))) {
        const starting = server.state === 'starting';
        const reason = server.lastError ? `（${server.lastError}）` : '';
        return this._sendJson(res, 503, {
          error: starting
            ? 'TTSサーバーを起動中です。準備が終わってからもう一度お試しください。'
            : `TTSサーバーが動いていません${reason}。画面上部の「起動」を押してください。`,
        });
      }

      if (body.playOnServer) {
        this.audioPlayer.enqueue(text, { ...overrides, playbackTarget: body.playbackTarget || cfg.playbackTarget });
        return this._sendJson(res, 200, { queued: true });
      }

      const activeBackend = this.serverManager ? this.serverManager.activeBackend : 'irodori-server';
      const baseUrl = this.serverManager ? this.serverManager.getBaseUrl(cfg) : null;
      const result = await this.ttsClient.synthesize(text, cfg, overrides, activeBackend, baseUrl);
      if (!result) return this._sendJson(res, 400, { error: 'テキストが空です。' });

      this.audioPlayer.recordLatency({
        synthMs: result.synthMs,
        queueWaitMs: 0,
        totalMs: result.synthMs,
        text: `[テスト] ${text}`,
        timing: { audioBytes: result.buffer.length, synthDoneAt: Date.now() },
      });

      res.writeHead(200, {
        'Content-Type': result.contentType || 'audio/wav',
        'Content-Length': result.buffer.length,
        'X-Synth-Ms': String(result.synthMs),
        'X-Active-Backend': activeBackend,
        'Cache-Control': 'no-store',
      });
      res.end(result.buffer);
      return;
    }

    // 読み上げの操作（Stream Deck などの外部ツールからは GET でも呼べる）
    if (['GET', 'POST'].includes(req.method) && pathname.startsWith('/api/queue/')) {
      const player = this.audioPlayer;
      const result = {
        clear: () => { player.clearQueue(); return { cleared: true }; },
        skip: () => ({ skipped: player.skip() }),
        pause: () => player.pause(),
        resume: () => player.resume(),
        toggle: () => (player.paused ? player.resume() : player.pause()),
      };
      const action = pathname.slice('/api/queue/'.length);
      if (!Object.hasOwn(result, action)) return this._sendJson(res, 404, { error: '未対応の操作です。' });
      return this._sendJson(res, 200, { ...result[action](), queue: player.getQueueInfo() });
    }

    // 最近コメントした人（声の使い分けの設定で選ぶ）
    if (req.method === 'GET' && pathname === '/api/commenters') {
      return this._sendJson(res, 200, { commenters: this.commenters ? this.commenters.list() : [] });
    }

    // OBSブラウザソース用 SSE
    if (req.method === 'GET' && pathname === '/api/player/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ connected: true, version: PLUGIN_VERSION })}\n\n`);
      this.audioPlayer.addSseClient(res);
      return;
    }

    // わんコメ v9 標準 openaiTts 互換プロキシ: GET /v1/models
    if (req.method === 'GET' && pathname === '/v1/models') {
      return this._sendJson(res, 200, {
        object: 'list',
        data: [{ id: 'irodori-tts', object: 'model', created: 0, owned_by: 'irodori-tts' }],
      });
    }

    // わんコメ v9 標準 openaiTts 互換プロキシ: POST /v1/audio/speech
    if (req.method === 'POST' && pathname === '/v1/audio/speech') {
      const body = await this._readJson(req);
      const cfg = this.configManager.get();
      const inputText = String(body.input || '').trim();
      if (!inputText) return this._sendJson(res, 400, { error: 'input が空です。' });

      const reqIrodori = body.irodori && typeof body.irodori === 'object' ? body.irodori : {};
      const overrides = {
        skipPreprocess: true,
        voice: body.voice || cfg.voice,
        speed: body.speed !== undefined ? body.speed : cfg.speed,
        responseFormat: body.response_format || 'wav',
        extraIrodori: reqIrodori,
      };
      if (reqIrodori.style_caption !== undefined) {
        overrides.styleCaption = reqIrodori.style_caption;
      } else if (body.instructions !== undefined) {
        overrides.styleCaption = body.instructions;
      }
      if (reqIrodori.seed !== undefined) {
        overrides.seedEnabled = true;
        overrides.seed = reqIrodori.seed;
      } else if (body.seed !== undefined) {
        overrides.seedEnabled = true;
        overrides.seed = body.seed;
      }
      if (reqIrodori.num_steps !== undefined) {
        overrides.numSteps = reqIrodori.num_steps;
      } else if (body.steps !== undefined) {
        overrides.numSteps = body.steps;
      }
      if (reqIrodori.chunking_enabled !== undefined) {
        overrides.chunkingEnabled = reqIrodori.chunking_enabled;
      }

      const activeBackend = this.serverManager ? this.serverManager.activeBackend : 'irodori-server';
      const baseUrl = this.serverManager ? this.serverManager.getBaseUrl(cfg) : null;
      const result = await this.ttsClient.synthesize(inputText, cfg, overrides, activeBackend, baseUrl);
      if (!result) return this._sendJson(res, 400, { error: '音声合成対象が空です。' });

      this.audioPlayer.recordLatency({
        synthMs: result.synthMs,
        queueWaitMs: 0,
        totalMs: result.synthMs,
        text: `[OpenAI互換] ${inputText}`,
        timing: { audioBytes: result.buffer.length, synthDoneAt: Date.now() },
      });

      res.writeHead(200, {
        'Content-Type': result.contentType || 'audio/wav',
        'Content-Length': result.buffer.length,
        'X-Synth-Ms': String(result.synthMs),
        'Cache-Control': 'no-store',
      });
      res.end(result.buffer);
      return;
    }

    return this._sendJson(res, 404, { error: `見つかりません: ${pathname}` });
  }
}

module.exports = { WebServer };
