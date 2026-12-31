'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { safeUnlink } = require('./utils');

/**
 * 2段パイプライン（先読み並列合成＋常駐再生ワーカー＋OBSブラウザソースSSE配信）と
 * レイテンシ計測（1秒以内目標トラッキング）を管理するクラス
 */
class AudioPlayer {
  /**
   * @param {Object} options
   * @param {string} options.pluginDir
   * @param {import('./config').ConfigManager} options.configManager
   * @param {import('./tts-client').TtsClient} options.ttsClient
   * @param {import('./server-manager').ServerManager} [options.serverManager]
   * @param {import('./utils').RingLogger} options.logger
   */
  constructor({ pluginDir, configManager, ttsClient, serverManager = null, logger }) {
    this.pluginDir = pluginDir;
    this.configManager = configManager;
    this.ttsClient = ttsClient;
    this.serverManager = serverManager;
    this.logger = logger;
    this.playScriptPath = path.join(pluginDir, 'scripts', 'play_wav.ps1');

    // 2段パイプライン：pendingQueue → (合成) → readyQueue → (再生)
    this.pendingQueue = [];
    this.readyQueue = [];
    this.synthesizing = false;
    this.playing = false;
    this.sseClients = new Set();

    // レイテンシ計測履歴（直近20件）
    this.latencyHistory = [];
    this.maxHistory = 20;

    // 常駐PowerShell再生ワーカー
    this._psWorker = null;
    this._psBuffer = '';
    this._psPendingResolve = null;
    this._destroyed = false;
  }

  /**
   * 常駐 PowerShell 再生ワーカーを事前起動し、初回コメント時の起動遅延（300〜600ms）を解消する
   */
  prewarm() {
    const cfg = this.configManager.get();
    if (process.platform !== 'win32') return;
    if (cfg.playbackTarget === 'pc' || cfg.playbackTarget === 'both') {
      this._ensureWorker();
    }
  }

  addSseClient(res) {
    this.sseClients.add(res);
    res.on('close', () => {
      this.sseClients.delete(res);
    });
  }

  getQueueInfo() {
    return {
      pending: this.pendingQueue.length + this.readyQueue.length,
      pendingSynth: this.pendingQueue.length,
      readyToPlay: this.readyQueue.length,
      processing: this.synthesizing || this.playing,
      browserClients: this.sseClients.size,
    };
  }

  /**
   * 直近のレイテンシ統計を返す
   */
  getLatencyStats() {
    const targetMs = Number(this.configManager.get().latencyTargetMs) || 1000;
    const count = this.latencyHistory.length;
    if (count === 0) {
      return {
        targetMs,
        count: 0,
        last: null,
        avgTotalMs: null,
        avgSynthMs: null,
        withinTargetRate: null,
        recent: [],
      };
    }
    const last = this.latencyHistory[count - 1];
    const sumTotal = this.latencyHistory.reduce((acc, x) => acc + x.totalMs, 0);
    const sumSynth = this.latencyHistory.reduce((acc, x) => acc + x.synthMs, 0);
    const okCount = this.latencyHistory.filter((x) => x.withinTarget).length;
    return {
      targetMs,
      count,
      last,
      avgTotalMs: Math.round(sumTotal / count),
      avgSynthMs: Math.round(sumSynth / count),
      withinTargetRate: Math.round((okCount / count) * 100),
      recent: this.latencyHistory.slice(-10),
    };
  }

  /**
   * レイテンシ記録を追加する（テストからも利用可能）
   */
  recordLatency({ synthMs, queueWaitMs, totalMs, text }) {
    const targetMs = Number(this.configManager.get().latencyTargetMs) || 1000;
    const entry = {
      at: new Date().toISOString(),
      text: String(text || '').slice(0, 30),
      synthMs: Math.round(synthMs),
      queueWaitMs: Math.round(queueWaitMs),
      totalMs: Math.round(totalMs),
      withinTarget: totalMs <= targetMs,
    };
    this.latencyHistory.push(entry);
    if (this.latencyHistory.length > this.maxHistory) {
      this.latencyHistory.splice(0, this.latencyHistory.length - this.maxHistory);
    }
    const badge = entry.withinTarget ? 'OK' : 'OVER';
    this.logger.info(
      `読み上げ開始レイテンシ [${badge}]: 合計 ${entry.totalMs}ms (合成 ${entry.synthMs}ms / 待機 ${entry.queueWaitMs}ms) 「${entry.text}」`
    );
    return entry;
  }

  enqueue(text, overrides = {}) {
    const cfg = this.configManager.get();
    const cleaned = String(text || '').trim();
    if (!cleaned) return false;

    const maxQueue = Math.max(1, Number(cfg.maxQueueSize) || 5);
    while (this.pendingQueue.length + this.readyQueue.length >= maxQueue) {
      const dropped = this.pendingQueue.length > 0 ? this.pendingQueue.shift() : this.readyQueue.shift();
      this.logger.warn(`キュー上限 (${maxQueue}) 超過のため古いコメントをスキップ: ${dropped.text.slice(0, 20)}`);
    }

    this.pendingQueue.push({
      id: crypto.randomUUID(),
      text: cleaned,
      overrides,
      enqueuedAt: Date.now(),
    });

    this._kickSynth();
    return true;
  }

  clearQueue() {
    this.pendingQueue = [];
    this.readyQueue = [];
    this._sendWorkerCommand({ action: 'stop' });
    this._broadcastSse('clear', { at: Date.now() });
    this.logger.info('読み上げキューをクリアし、再生を停止しました。');
  }

  /**
   * 合成ステージ：再生中でも次の1件を裏で先読み合成して連続コメントの隙間を削減する
   */
  async _kickSynth() {
    if (this.synthesizing || this._destroyed) return;
    this.synthesizing = true;
    try {
      while (this.pendingQueue.length > 0 && !this._destroyed) {
        // 先読みは最大1件までに抑え、メモリ・GPU負荷を増やさない
        if (this.readyQueue.length >= 1) {
          await new Promise((r) => setTimeout(r, 25));
          continue;
        }
        const item = this.pendingQueue.shift();
        const cfg = this.configManager.get();
        const activeBackend = this.serverManager ? this.serverManager.activeBackend : 'irodori-server';
        const baseUrl = this.serverManager ? this.serverManager.getBaseUrl(cfg) : null;
        try {
          const result = await this.ttsClient.synthesize(item.text, cfg, item.overrides, activeBackend, baseUrl);
          if (!result || !result.buffer || result.buffer.length === 0) continue;

          this.readyQueue.push({
            ...item,
            buffer: result.buffer,
            contentType: result.contentType || 'audio/wav',
            synthMs: result.synthMs || 0,
            synthDoneAt: Date.now(),
            playbackTarget: item.overrides.playbackTarget || cfg.playbackTarget || 'pc',
            volume: item.overrides.volume !== undefined ? Number(item.overrides.volume) : Number(cfg.volume),
          });
          this._kickPlay();
        } catch (err) {
          this.logger.error(`音声合成エラー: ${err.message}`);
        }
      }
    } finally {
      this.synthesizing = false;
    }
  }

  /**
   * 再生ステージ：readyQueue から順に取り出して再生する
   */
  async _kickPlay() {
    if (this.playing || this._destroyed) return;
    this.playing = true;
    try {
      while (this.readyQueue.length > 0 && !this._destroyed) {
        const item = this.readyQueue.shift();
        const playStartAt = Date.now();
        const totalMs = playStartAt - item.enqueuedAt;
        const queueWaitMs = Math.max(0, totalMs - item.synthMs);
        this.recordLatency({
          synthMs: item.synthMs,
          queueWaitMs,
          totalMs,
          text: item.text,
        });

        const tasks = [];
        if (item.playbackTarget === 'browser' || item.playbackTarget === 'both') {
          this._broadcastSse('audio', {
            id: item.id,
            text: item.text,
            audioBase64: item.buffer.toString('base64'),
            contentType: item.contentType,
            volume: item.volume,
          });
        }
        if (item.playbackTarget === 'pc' || item.playbackTarget === 'both') {
          tasks.push(this._playOnPc(item.buffer, item.volume));
        }

        if (tasks.length > 0) {
          await Promise.all(tasks);
        }
      }
    } finally {
      this.playing = false;
    }
  }

  _broadcastSse(eventName, data) {
    if (this.sseClients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(payload);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  _ensureWorker() {
    if (this._psWorker && !this._psWorker.killed) return this._psWorker;
    if (process.platform !== 'win32') return null;
    if (!fs.existsSync(this.playScriptPath)) {
      this.logger.warn(`再生スクリプトが見つかりません: ${this.playScriptPath}`);
      return null;
    }

    const psExe = fs.existsSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      : 'powershell.exe';

    // Mark of the Web 付き .ps1 の SAC/実行ポリシー干渉リスクを軽減するため -EncodedCommand で実行
    let psArgs;
    try {
      const scriptText = fs.readFileSync(this.playScriptPath, 'utf8').replace(/^\uFEFF/, '');
      const encoded = Buffer.from(scriptText, 'utf16le').toString('base64');
      psArgs = ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded];
    } catch {
      psArgs = ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', this.playScriptPath];
    }

    const worker = spawn(psExe, psArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this._psBuffer = '';
    worker.stdout.on('data', (chunk) => {
      this._psBuffer += chunk.toString('utf8');
      const lines = this._psBuffer.split(/\r?\n/);
      this._psBuffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === 'DONE' || trimmed.startsWith('ERROR:')) {
          if (trimmed.startsWith('ERROR:')) {
            this.logger.warn(`[Player] ${trimmed}`);
          }
          if (this._psPendingResolve) {
            const resolve = this._psPendingResolve;
            this._psPendingResolve = null;
            resolve();
          }
        }
      }
    });

    worker.stderr.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) this.logger.warn(`[Player] ${msg}`);
    });

    worker.on('exit', () => {
      this._psWorker = null;
      if (this._psPendingResolve) {
        const resolve = this._psPendingResolve;
        this._psPendingResolve = null;
        resolve();
      }
    });

    worker.on('error', (err) => {
      this.logger.warn(`再生ワーカー起動エラー: ${err.message}`);
      this._psWorker = null;
      if (this._psPendingResolve) {
        const resolve = this._psPendingResolve;
        this._psPendingResolve = null;
        resolve();
      }
    });

    this._psWorker = worker;
    return worker;
  }

  _sendWorkerCommand(cmd) {
    if (!this._psWorker || !this._psWorker.stdin || this._psWorker.stdin.destroyed) return false;
    try {
      this._psWorker.stdin.write(`${JSON.stringify(cmd)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  async _playOnPc(wavBuffer, volume = 0.85) {
    const worker = this._ensureWorker();
    if (!worker) return;

    const tmpPath = path.join(os.tmpdir(), `onecom-irodori-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
    fs.writeFileSync(tmpPath, wavBuffer);

    try {
      await new Promise((resolve) => {
        const safetyTimer = setTimeout(() => {
          if (this._psPendingResolve === wrappedResolve) {
            this._psPendingResolve = null;
            resolve();
          }
        }, 30000);

        const wrappedResolve = () => {
          clearTimeout(safetyTimer);
          resolve();
        };

        this._psPendingResolve = wrappedResolve;
        const ok = this._sendWorkerCommand({
          action: 'play',
          path: tmpPath,
          volume: Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0.85)),
        });
        if (!ok) {
          this._psPendingResolve = null;
          wrappedResolve();
        }
      });
    } finally {
      safeUnlink(tmpPath);
    }
  }

  destroy() {
    this._destroyed = true;
    this.pendingQueue = [];
    this.readyQueue = [];
    for (const res of this.sseClients) {
      try {
        res.end();
      } catch {
        // 無視
      }
    }
    this.sseClients.clear();
    if (this._psWorker) {
      this._sendWorkerCommand({ action: 'exit' });
      try {
        this._psWorker.kill();
      } catch {
        // 無視
      }
      this._psWorker = null;
    }
    if (this._psPendingResolve) {
      const resolve = this._psPendingResolve;
      this._psPendingResolve = null;
      resolve();
    }
  }
}

module.exports = { AudioPlayer };
