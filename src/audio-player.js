'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { safeUnlink, resolvePowerShellExe, privateText } = require('./utils');
const { preprocessText, splitForPlayback } = require('./tts-client');
const { STEPS, StageCollector, splitSteps, mainStep, analyzeLatency } = require('./latency');

// 待機が1件増えるごとの話速の上げ幅（急に変わって聞こえないよう、少しずつ上げる）
const AUTO_SPEED_STEP = 0.05;

// 音声の末尾が出力バッファに残っている間に止めないための余白
const PLAYBACK_TAIL_MS = 120;

/**
 * 16bit PCM WAV に音量を適用し、再生時間を求める
 * @param {Buffer} wav
 * @param {number} volume 0.0〜1.0
 * @returns {{ buffer: Buffer, durationMs: number }}
 */
function prepareWav(wav, volume) {
  if (wav.length < 12 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE') {
    throw new Error('WAV 形式ではない音声を受信しました。');
  }
  let format = 0;
  let bits = 0;
  let byteRate = 0;
  let pos = 12;
  while (pos + 8 <= wav.length) {
    const chunkId = wav.toString('latin1', pos, pos + 4);
    const start = pos + 8;
    const size = wav.readUInt32LE(pos + 4);
    if (chunkId === 'fmt ' && start + 16 <= wav.length) {
      format = wav.readUInt16LE(start);
      byteRate = wav.readUInt32LE(start + 8);
      bits = wav.readUInt16LE(start + 14);
    } else if (chunkId === 'data' && byteRate > 0) {
      const end = Math.min(wav.length, start + size);
      const buffer = Buffer.from(wav);
      // 0xFFFE は WAVE_FORMAT_EXTENSIBLE（16bit なら中身は PCM）
      if (volume < 1 && bits === 16 && (format === 1 || format === 0xfffe)) {
        for (let i = start; i + 1 < end; i += 2) {
          buffer.writeInt16LE(Math.round(buffer.readInt16LE(i) * volume), i);
        }
      }
      return { buffer, durationMs: Math.ceil(((end - start) / byteRate) * 1000) };
    }
    pos = start + size + (size % 2);
  }
  throw new Error('WAV に音声データが含まれていません。');
}

/**
 * 待機中のコメント数に応じた話速。開始の数に達するまでは通常の話速のまま。
 * 通常の話速が上限より速いときは、それ以上は上げない
 */
function autoSpeed(waiting, cfg) {
  if (!cfg.autoSpeed || waiting < cfg.autoSpeedStart) return cfg.speed;
  const raised = cfg.speed + AUTO_SPEED_STEP * (waiting - cfg.autoSpeedStart + 2);
  return Number(Math.max(cfg.speed, Math.min(cfg.autoSpeedMax, raised)).toFixed(2));
}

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

    // レイテンシ計測履歴（直近50件）と、その内訳
    this.latencyHistory = [];
    this.maxHistory = 50;
    this.stageCollector = new StageCollector();
    if (serverManager && typeof serverManager.on === 'function') {
      serverManager.on('serverLine', (line) => this.stageCollector.add(line));
    }
    this._serverReadyAt = 0; // 合成サーバーの起動待ちが、最後に終わった時刻
    this._pausedTotalMs = 0;
    this._pausedAt = 0;

    // 常駐PowerShell再生ワーカー
    this._psWorker = null;
    this._psBuffer = '';
    this._playback = null; // 再生中の1件 { id, onStarted, finish }
    this._browserWait = null; // OBS 側で再生が終わるのを待つ処理 { finish }
    this._current = null; // 再生中のコメント（区切り再生では、その一部）
    this._synthItem = null; // 合成中のコメント
    this.paused = false;
    this._destroyed = false;
    this._generation = 0; // clearQueue のたびに増やし、合成中だった音声を破棄する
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
      paused: this.paused,
      browserClients: this.sseClients.size,
    };
  }

  /** これまでに一時停止していた時間の合計 */
  _pausedMs() {
    return this._pausedTotalMs + (this.paused ? Date.now() - this._pausedAt : 0);
  }

  /** 記録した1件の内訳を、合成サーバーのログと突き合わせて確定する（ログは音声より遅れて届くことがある） */
  _resolveSteps(entry) {
    const t = entry.timing;
    if (!t.stages && t.audioBytes) t.stages = this.stageCollector.find(t.audioBytes, t.synthDoneAt);
    const { timing, ...rest } = entry;
    const steps = splitSteps({ ...t, totalMs: entry.totalMs, synthMs: entry.synthMs });
    const main = mainStep(steps);
    return { ...rest, steps, main, mainLabel: STEPS[main] || '' };
  }

  /**
   * 直近のレイテンシ統計と、時間のかかっている工程を返す
   * @param {number} [recentCount] 1件ごとの記録を返す件数
   */
  getLatencyStats(recentCount = 10) {
    const cfg = this.configManager.get();
    const targetMs = Number(cfg.latencyTargetMs) || 1000;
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
        analysis: { initial: null, queued: null, over: null },
        stepLabels: STEPS,
      };
    }
    const entries = this.latencyHistory.map((x) => this._resolveSteps(x));
    const last = entries[count - 1];
    const sm = this.serverManager || {};
    const backend = sm.activeBackend || '';
    const model = backend === 'speech-cpp' ? cfg.server.speechModel : (sm.modelSetup?.checkpoint || cfg.server.hfCheckpoint);
    const sumTotal = this.latencyHistory.reduce((acc, x) => acc + x.totalMs, 0);
    const sumSynth = this.latencyHistory.reduce((acc, x) => acc + x.synthMs, 0);
    // 1秒目標は「待ち行列が空のときの初動」で評価する（連投の順番待ちは対象外）
    const initial = this.latencyHistory.filter((x) => !x.queued);
    const okCount = initial.filter((x) => x.withinTarget).length;
    return {
      targetMs,
      count,
      last,
      avgTotalMs: Math.round(sumTotal / count),
      avgSynthMs: Math.round(sumSynth / count),
      initialCount: initial.length,
      withinTargetRate: initial.length > 0 ? Math.round((okCount / initial.length) * 100) : null,
      recent: entries.slice(-recentCount),
      analysis: analyzeLatency(entries, {
        device: sm.effectiveDevice || '',
        codecDevice: sm.modelSetup?.codecDevice || '',
        backend,
        // 4ステップ以下のモデルは、名前に MF か PDD が入る。独自のモデルは判断できないため対象にしない
        fastModel: !/v5(?:-small)?(?:-quantized.*)?$/i.test(model),
        autoSpeed: cfg.autoSpeed,
      }),
      stepLabels: STEPS,
    };
  }

  /**
   * レイテンシ記録を追加する（テストからも利用可能）
   */
  recordLatency({ synthMs, queueWaitMs, totalMs, text, queued = false, timing = {} }) {
    const targetMs = Number(this.configManager.get().latencyTargetMs) || 1000;
    const entry = {
      at: new Date().toISOString(),
      text: String(text || '').slice(0, 30),
      chars: String(text || '').length,
      synthMs: Math.round(synthMs),
      queueWaitMs: Math.round(queueWaitMs),
      totalMs: Math.round(totalMs),
      queued: Boolean(queued),
      withinTarget: totalMs <= targetMs,
      timing,
    };
    // ログが流れて突き合わせられなくなる前に、前の記録の内訳を確定しておく
    this.latencyHistory.slice(-3).forEach((x) => this._resolveSteps(x));
    this.latencyHistory.push(entry);
    if (this.latencyHistory.length > this.maxHistory) {
      this.latencyHistory.splice(0, this.latencyHistory.length - this.maxHistory);
    }
    const badge = entry.queued ? '順番待ち' : (entry.withinTarget ? 'OK' : 'OVER');
    this.logger.info(
      `読み上げ開始レイテンシ [${badge}]: 合計 ${entry.totalMs}ms (合成 ${entry.synthMs}ms / 待機 ${entry.queueWaitMs}ms) 「${privateText(entry.text)}」`
    );
    return entry;
  }

  enqueue(text, overrides = {}) {
    const cfg = this.configManager.get();
    const cleaned = String(text || '').trim();
    if (!cleaned) return false;

    // 0 は無制限（全コメントを読み上げる）
    const maxQueue = Math.max(0, Number(cfg.maxQueueSize) || 0);
    const isComment = (x) => !x.continuation; // 読み上げ途中のコメントの続きは、数えず捨てない
    while (maxQueue > 0 && this.pendingQueue.filter(isComment).length + this.readyQueue.filter(isComment).length >= maxQueue) {
      const queue = this.pendingQueue.some(isComment) ? this.pendingQueue : this.readyQueue;
      const [dropped] = queue.splice(queue.findIndex(isComment), 1);
      this.logger.warn(`キュー上限 (${maxQueue}) 超過のため古いコメントをスキップ: ${privateText(dropped.text.slice(0, 20))}`);
    }

    this.pendingQueue.push({
      id: crypto.randomUUID(),
      text: cleaned,
      overrides,
      enqueuedAt: Date.now(),
      pausedBase: this._pausedMs(),
      queued: this.paused || this.synthesizing || this.playing || this.pendingQueue.length + this.readyQueue.length > 0,
    });

    this._kickSynth();
    return true;
  }

  clearQueue() {
    this._generation += 1;
    this.pendingQueue = [];
    this.readyQueue = [];
    if (this._current) this._current.replay = false;
    this._stopPlayback();
    this.logger.info('読み上げキューをクリアし、再生を停止しました。');
  }

  /** 再生中の音声だけを止める（待機中のコメントは残る） */
  _stopPlayback() {
    this._sendWorkerCommand({ action: 'stop' });
    this._broadcastSse('clear', { at: Date.now() });
    if (this._browserWait) this._browserWait.finish();
  }

  /**
   * 読み上げを一時停止する。途中だった音声は、再開したときに始めから読み直す
   */
  pause() {
    if (this.paused) return;
    this._pausedAt = Date.now();
    this.paused = true;
    if (this._current) {
      this._current.replay = true;
      this._stopPlayback();
    }
    this.logger.info('読み上げを一時停止しました。');
  }

  resume() {
    if (!this.paused) return;
    this._pausedTotalMs = this._pausedMs();
    this.paused = false;
    this.logger.info('読み上げを再開しました。');
    this._kickPlay();
    this._kickSynth();
  }

  /**
   * いま読んでいるコメント（なければ次に読むコメント）を1件だけ飛ばす
   * @returns {boolean} 飛ばすコメントがあったか
   */
  skip() {
    // 一時停止で中断したコメントは readyQueue の先頭に戻っている
    const target = this._current || this.readyQueue[0] || this._synthItem || this.pendingQueue[0];
    if (!target) return false;
    // 区切り再生では、同じコメントの続きも一緒に飛ばす（id は全ての区切りで共通）
    this._skippedId = target.id;
    this.pendingQueue = this.pendingQueue.filter((x) => x.id !== target.id);
    this.readyQueue = this.readyQueue.filter((x) => x.id !== target.id);
    if (this._current && this._current.id === target.id) {
      this._current.replay = false;
      this._stopPlayback();
    }
    this.logger.info(`1件スキップしました: ${privateText(target.text.slice(0, 20))}`);
    return true;
  }

  /**
   * 次に合成する1件を取り出す。合成に時間のかかる iGPU / CPU では文を句読点で区切り、
   * 最初の区切りだけを返して残りは列の先頭へ戻す（できた区切りから再生を始めるため）
   */
  _takeNextPart(cfg) {
    const item = this.pendingQueue.shift();
    // 話速は読み始めに一度だけ決め、1つのコメントの途中では変えない
    if (item.overrides.speed === undefined) {
      const waiting = new Set([...this.pendingQueue, ...this.readyQueue].map((x) => x.id)).size;
      item.overrides = { ...item.overrides, speed: autoSpeed(waiting, cfg) };
    }
    const device = this.serverManager ? this.serverManager.effectiveDevice : '';
    if (item.isPart || !cfg.splitPlayback || !['igpu', 'cpu'].includes(device)) return item;

    const text = item.overrides.skipPreprocess ? item.text : preprocessText(item.text, cfg);
    const parts = splitForPlayback(text);
    if (parts.length < 2) return item;
    const items = parts.map((part, i) => ({
      ...item,
      text: part,
      overrides: { ...item.overrides, skipPreprocess: true },
      isPart: true,
      continuation: i > 0,
    }));
    this.pendingQueue.unshift(...items.slice(1));
    return items[0];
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
          await new Promise((r) => setTimeout(r, this.paused ? 100 : 25));
          continue;
        }
        // サーバー起動中に届いたコメントは捨てずに、準備ができ次第読み上げる
        if (this.serverManager && (this.serverManager.state === 'starting' || this.serverManager.recovering)) {
          await new Promise((r) => setTimeout(r, 100));
          this._serverReadyAt = Date.now();
          continue;
        }
        const cfg = this.configManager.get();
        const item = this._takeNextPart(cfg);
        this._synthItem = item;
        const generation = this._generation;
        const dropped = () => generation !== this._generation || this._destroyed || this._skippedId === item.id;
        const activeBackend = this.serverManager ? this.serverManager.activeBackend : 'irodori-server';
        const baseUrl = this.serverManager ? this.serverManager.getBaseUrl(cfg) : null;
        try {
          const result = await this.ttsClient.synthesize(item.text, cfg, item.overrides, activeBackend, baseUrl);
          if (dropped()) continue;
          if (!result || !result.buffer || result.buffer.length === 0) continue;

          this.readyQueue.push({
            ...item,
            buffer: result.buffer,
            contentType: result.contentType || 'audio/wav',
            synthMs: result.synthMs || 0,
            synthDoneAt: Date.now(),
            serverMs: Math.max(0, this._serverReadyAt - item.enqueuedAt),
            playbackTarget: item.overrides.playbackTarget || cfg.playbackTarget || 'pc',
            volume: item.overrides.volume !== undefined ? Number(item.overrides.volume) : Number(cfg.volume),
          });
          this._kickPlay();
        } catch (err) {
          this.logger.error(`音声合成エラー: ${err.message}`);
          if (err.retryable && !item.retried && !dropped()) {
            this.pendingQueue.unshift({ ...item, retried: true });
          }
        } finally {
          this._synthItem = null;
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
    if (this.playing || this.paused || this._destroyed) return;
    this.playing = true;
    try {
      while (this.readyQueue.length > 0 && !this.paused && !this._destroyed) {
        const item = this.readyQueue.shift();
        this._current = item;
        const playFrom = Date.now();
        // 実際に音が出始めた時点で応答時間を記録する
        const markStarted = () => {
          if (item.recorded || item.continuation) return; // 応答時間は最初の区切りで評価する
          item.recorded = true;
          const totalMs = Date.now() - item.enqueuedAt;
          this.recordLatency({
            synthMs: item.synthMs,
            queueWaitMs: Math.max(0, totalMs - item.synthMs),
            totalMs,
            text: item.text,
            queued: item.queued,
            timing: {
              audioBytes: item.buffer.length,
              synthDoneAt: item.synthDoneAt,
              serverMs: item.serverMs,
              pauseMs: this._pausedMs() - item.pausedBase,
              playMs: Date.now() - playFrom,
            },
          });
        };

        const tasks = [];
        if (item.playbackTarget === 'browser' || item.playbackTarget === 'both') {
          this._broadcastSse('audio', {
            id: item.id,
            text: item.text,
            audioBase64: item.buffer.toString('base64'),
            contentType: item.contentType,
            volume: item.volume,
          });
          if (item.playbackTarget === 'browser') markStarted();
          tasks.push(this._waitForBrowser(item.buffer));
        }
        if (item.playbackTarget === 'pc' || item.playbackTarget === 'both') {
          tasks.push(this._playOnPc(item.buffer, item.volume, markStarted));
        }

        if (tasks.length > 0) {
          await Promise.all(tasks);
        }
        this._current = null;
        if (item.replay && !this._destroyed) {
          item.replay = false;
          this.readyQueue.unshift(item);
        }
      }
    } finally {
      this._current = null;
      this.playing = false;
    }
  }

  /**
   * OBS 側の再生が終わるころまで待つ。待機数をこちらで把握でき、
   * 一時停止・スキップ・自動話速が PC 再生と同じように働く
   */
  _waitForBrowser(wavBuffer) {
    if (this.sseClients.size === 0) return null;
    let durationMs;
    try {
      ({ durationMs } = prepareWav(wavBuffer, 1));
    } catch {
      return null;
    }
    return new Promise((resolve) => {
      const wait = {
        finish: () => {
          clearTimeout(timer);
          if (this._browserWait === wait) this._browserWait = null;
          resolve();
        },
      };
      const timer = setTimeout(() => wait.finish(), durationMs + PLAYBACK_TAIL_MS);
      this._browserWait = wait;
    });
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

    const psExe = resolvePowerShellExe();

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
        const [, event, id, message] = line.trim().match(/^(STARTED|DONE|ERROR) (\S+) ?(.*)$/) || [];
        if (!event) continue;
        if (event === 'ERROR') this.logger.warn(`[Player] ${message}`);
        // 中断済みの古い再生の応答で次の再生を終わらせないよう、IDで照合する
        const current = this._playback;
        if (!current || current.id !== id) continue;
        if (event === 'STARTED') current.onStarted();
        else current.finish();
      }
    });

    worker.stderr.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      // Windows PowerShell 5.1 は、エラーがなくても見出しだけを出す
      if (msg && msg !== '#< CLIXML') this.logger.warn(`[Player] ${msg}`);
    });

    const onGone = () => {
      if (this._psWorker !== worker) return;
      this._psWorker = null;
      if (this._playback) this._playback.finish();
    };
    worker.on('exit', onGone);
    worker.on('error', (err) => {
      this.logger.warn(`再生ワーカー起動エラー: ${err.message}`);
      onGone();
    });
    // 終了直後の書き込みで EPIPE が未処理例外になるのを防ぐ
    worker.stdin.on('error', () => {});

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

  async _playOnPc(wavBuffer, volume = 0.85, onStarted = () => {}) {
    const worker = this._ensureWorker();
    if (!worker) return;

    const level = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 0.85));
    let prepared;
    try {
      prepared = prepareWav(wavBuffer, level);
    } catch (err) {
      this.logger.warn(`[Player] ${err.message}`);
      return;
    }

    const id = crypto.randomUUID();
    const tmpPath = path.join(os.tmpdir(), `onecom-irodori-${id}.wav`);
    fs.writeFileSync(tmpPath, prepared.buffer);

    try {
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(safetyTimer);
          if (this._playback && this._playback.id === id) this._playback = null;
          resolve();
        };
        // ワーカーが応答しなくなった場合は作り直す
        const safetyTimer = setTimeout(() => {
          this.logger.warn('再生ワーカーが応答しないため再起動します。');
          worker.kill();
          finish();
        }, prepared.durationMs + 15000);

        this._playback = { id, onStarted, finish };
        const ok = this._sendWorkerCommand({
          action: 'play',
          id,
          path: tmpPath,
          durationMs: prepared.durationMs + PLAYBACK_TAIL_MS,
        });
        if (!ok) finish();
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
    if (this._playback) this._playback.finish();
    if (this._browserWait) this._browserWait.finish();
  }
}

module.exports = { AudioPlayer, prepareWav, autoSpeed };
