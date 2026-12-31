'use strict';

const fs = require('fs');
const path = require('path');
const { resolveWsl3Image } = require('./config');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { sanitizeVoiceId, parseTimeToSeconds, ensureDir } = require('./utils');
const { detectSacBlockError, resolveWslcPath } = require('./sac-detector');

const YOUTUBE_URL_PATTERN = /^https?:\/\/(www\.|m\.|music\.)?(youtube\.com\/(watch\?|live\/|shorts\/)|youtu\.be\/)[\w\-?=&.%#]+$/i;

function isValidYoutubeUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || s.length > 500) return false;
  return YOUTUBE_URL_PATTERN.test(s);
}

/**
 * YouTube URLからBGM/雑音除去済みの参照音声を自動生成・登録するマネージャ
 * WSL 3 イメージ構築済みまたは SAC 有効時は、自動的にコンテナ内で安全に実行する
 */
class YoutubeExtractor {
  constructor({ pluginDir, configManager, sacDetector = null, logger }) {
    this.pluginDir = pluginDir;
    this.runtimeDir = path.join(pluginDir, 'runtime');
    this.voicesDir = path.join(pluginDir, 'voices');
    this.scriptPath = path.join(pluginDir, 'scripts', 'yt_voice_extract.py');
    this.configManager = configManager;
    this.sacDetector = sacDetector;
    this.logger = logger;

    this.jobs = new Map();
    this.activeJobId = null;
  }

  resolvePython() {
    const venvWin = path.join(this.runtimeDir, 'extractor-venv', 'Scripts', 'python.exe');
    const venvPosix = path.join(this.runtimeDir, 'extractor-venv', 'bin', 'python');
    if (fs.existsSync(venvWin)) return { path: venvWin, isVenv: true };
    if (fs.existsSync(venvPosix)) return { path: venvPosix, isVenv: true };
    return { path: process.platform === 'win32' ? 'python' : 'python3', isVenv: false };
  }

  /**
   * 実行コマンド（ネイティブ Python / WSL 3 コンテナ）を構築する
   */
  buildExtractCommand({ url, safeVoiceId, startSec, duration, maxClip, removeBgm, sacInfo = null }) {
    const cfg = this.configManager.get();
    const s = cfg.server || {};
    const pyInfo = this.resolvePython();
    const sac = sacInfo || (this.sacDetector ? this.sacDetector.getCached() : null);
    const wsl3Ready = Boolean(sac?.wsl3?.imageBuilt && (sac?.wsl3?.wslcPath || resolveWslcPath()));

    const useWsl3 =
      wsl3Ready &&
      (s.backend === 'wsl3' || sac?.sac?.state === 'on' || !pyInfo.isVenv);

    if (useWsl3) {
      const wslcExe = sac?.wsl3?.wslcPath || resolveWslcPath();
      const imageName = resolveWsl3Image(s);
      const args = [
        'run', '--rm',
        '-v', `${this.voicesDir}:/app/voices`,
        '--entrypoint', '/opt/extractor-venv/bin/python',
        imageName,
        '/app/yt_voice_extract.py',
        '--url', url,
        '--output', `/app/voices/${safeVoiceId}.wav`,
        '--start', String(startSec),
        '--duration', String(duration),
        '--max-clip', String(maxClip),
      ];
      if (removeBgm) args.push('--remove-bgm');
      return {
        mode: 'wsl3',
        command: wslcExe,
        args,
      };
    }

    const outputPath = path.join(this.voicesDir, `${safeVoiceId}.wav`);
    const localFfmpeg = path.join(this.runtimeDir, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    const args = [
      this.scriptPath,
      '--url', url,
      '--output', outputPath,
      '--start', String(startSec),
      '--duration', String(duration),
      '--max-clip', String(maxClip),
    ];
    if (removeBgm) args.push('--remove-bgm');
    if (fs.existsSync(localFfmpeg)) args.push('--ffmpeg', localFfmpeg);
    return {
      mode: 'native',
      command: pyInfo.path,
      args,
    };
  }

  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  startJob({ url, voiceId, startTime = '0:00', durationSec = 45, removeBgm = true, maxClipSec = 30, autoSelect = true, onComplete = null }) {
    if (this.activeJobId) {
      const active = this.jobs.get(this.activeJobId);
      if (active && active.status === 'running') {
        throw new Error('別のYouTube音声抽出が実行中です。完了するまでお待ちください。');
      }
    }

    const trimmedUrl = String(url || '').trim();
    if (!isValidYoutubeUrl(trimmedUrl)) {
      throw new Error('有効なYouTube URLを入力してください（youtube.com / youtu.be）。');
    }

    const startSec = parseTimeToSeconds(startTime);
    if (startSec === null) {
      throw new Error('開始時刻の形式が正しくありません（例: 0:30 または 1:25）。');
    }

    const duration = Math.max(5, Math.min(120, Math.round(Number(durationSec) || 45)));
    const maxClip = Math.max(5, Math.min(60, Math.round(Number(maxClipSec) || 30)));
    const safeVoiceId = sanitizeVoiceId(voiceId || `yt_${Date.now()}`);

    ensureDir(this.voicesDir);
    const outputPath = path.join(this.voicesDir, `${safeVoiceId}.wav`);

    const launch = this.buildExtractCommand({
      url: trimmedUrl,
      safeVoiceId,
      startSec,
      duration,
      maxClip,
      removeBgm: Boolean(removeBgm),
    });

    const jobId = crypto.randomUUID();
    const job = {
      id: jobId,
      status: 'running',
      mode: launch.mode,
      percent: 5,
      step: 'init',
      message: launch.mode === 'wsl3'
        ? 'WSL 3 コンテナ内で YouTube 音声抽出を準備中（SAC安全）...'
        : 'YouTube音声抽出を準備しています...',
      warning: '',
      error: '',
      voiceId: safeVoiceId,
      outputPath,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.jobs.set(jobId, job);
    this.activeJobId = jobId;

    this.logger.info(`YouTube声抽出ジョブ開始 (${jobId}, mode=${launch.mode}): voice=${safeVoiceId}, start=${startSec}s, dur=${duration}s, removeBgm=${Boolean(removeBgm)}`);

    const child = spawn(launch.command, launch.args, {
      cwd: this.pluginDir,
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdoutBuf = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('PROGRESS:')) {
          try {
            const p = JSON.parse(line.slice('PROGRESS:'.length));
            if (p.step) job.step = p.step;
            if (Number.isFinite(Number(p.percent))) job.percent = Number(p.percent);
            if (p.message) job.message = p.message;
            if (p.warning) job.warning = p.warning;
          } catch {
            // 無視
          }
        } else if (line.startsWith('RESULT:')) {
          try {
            const r = JSON.parse(line.slice('RESULT:'.length));
            if (r.warning) job.warning = r.warning;
          } catch {
            // 無視
          }
        } else {
          this.logger.info(`[YTExtract] ${line}`);
        }
      }
    });

    let stderrAccum = '';
    child.stderr.on('data', (chunk) => {
      const msg = chunk.toString('utf8').trim();
      if (msg) {
        stderrAccum = `${stderrAccum}\n${msg}`.slice(-1000);
        this.logger.warn(`[YTExtract] ${msg.slice(0, 300)}`);
      }
    });

    child.on('error', (err) => {
      const sacHit = detectSacBlockError(err.message);
      job.status = 'error';
      job.error = sacHit.blocked
        ? `${sacHit.reason} ${sacHit.recommendation}`
        : `抽出プロセス起動失敗: ${err.message}`;
      job.message = job.error;
      job.finishedAt = new Date().toISOString();
      this.activeJobId = null;
      this.logger.error(job.error);
    });

    child.on('exit', (code) => {
      job.finishedAt = new Date().toISOString();
      this.activeJobId = null;
      if (code === 0 && fs.existsSync(outputPath)) {
        job.status = 'completed';
        job.percent = 100;
        job.step = 'done';
        job.message = `ボイス「${safeVoiceId}」の登録が完了しました！`;
        if (autoSelect) {
          this.configManager.update({ voice: safeVoiceId });
        }
        this.logger.info(`YouTube声抽出完了 (${jobId}): ${outputPath}`);
        if (typeof onComplete === 'function') {
          try {
            onComplete(job);
          } catch {
            // 無視
          }
        }
      } else {
        const sacHit = detectSacBlockError(stderrAccum);
        job.status = 'error';
        job.error = sacHit.blocked
          ? `${sacHit.reason} ${sacHit.recommendation}`
          : (stderrAccum.trim().slice(-400) || `抽出に失敗しました (exit code=${code})。`);
        job.message = job.error;
        this.logger.error(`YouTube声抽出失敗 (${jobId}): ${job.error}`);
      }
    });

    if (this.jobs.size > 20) {
      const oldestKey = this.jobs.keys().next().value;
      if (oldestKey && oldestKey !== this.activeJobId) {
        this.jobs.delete(oldestKey);
      }
    }

    return job;
  }
}

module.exports = { YoutubeExtractor, isValidYoutubeUrl };
