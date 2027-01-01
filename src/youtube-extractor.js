'use strict';

const fs = require('fs');
const path = require('path');
const { resolveWsl3Image, WSL3_BGM_MODEL_DIR } = require('./config');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { sanitizeVoiceId, parseTimeToSeconds, ensureDir } = require('./utils');
const { detectSacBlockError, resolveWslcPath } = require('./sac-detector');
const { containerRuntime, isContainerBackend } = require('./container-runtime');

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
   * 実行コマンド（ネイティブ Python / WSL 3・Docker Desktop のコンテナ）を構築する
   */
  buildExtractCommand({ url = '', inputFile = '', safeVoiceId, startSec, duration, maxClip, removeBgm, sacInfo = null }) {
    const cfg = this.configManager.get();
    const s = cfg.server || {};
    const pyInfo = this.resolvePython();
    const sac = sacInfo || (this.sacDetector ? this.sacDetector.getCached() : null);
    const wsl3Ready = Boolean(sac?.wsl3?.imageBuilt && (sac?.wsl3?.wslcPath || resolveWslcPath()));

    const useWsl3 =
      wsl3Ready &&
      (s.backend === 'wsl3' || sac?.sac?.state === 'on' || !pyInfo.isVenv);
    const runtime = s.backend === 'docker' && sac?.docker?.imageBuilt
      ? containerRuntime('docker', sac.docker.dockerPath)
      : useWsl3 ? containerRuntime('wsl3', sac?.wsl3?.wslcPath || resolveWslcPath()) : null;

    if (runtime) {
      const imageName = resolveWsl3Image(s);
      const args = [
        'run', '--rm',
        '-v', `${this.voicesDir}:/app/voices`,
        // BGM除去モデルを毎回ダウンロードしないよう、読み上げモデルと同じボリュームに置く
        '-v', `${s.wsl3HfVolume || 'onecom-irodori-hf'}:/root/.cache/huggingface`,
        '-v', `${path.dirname(this.scriptPath)}:/app/plugin-scripts`,
        ...(inputFile ? ['-v', `${path.dirname(inputFile)}:/app/voice-input`] : []),
        '-e', `AUDIO_SEPARATOR_MODEL_DIR=${WSL3_BGM_MODEL_DIR}`,
        '--entrypoint', '/opt/extractor-venv/bin/python',
        imageName,
        '/app/plugin-scripts/yt_voice_extract.py',
        ...(inputFile ? ['--input', `/app/voice-input/${path.basename(inputFile)}`] : ['--url', url]),
        '--output', `/app/voices/${safeVoiceId}.wav`,
        '--start', String(startSec),
        '--duration', String(duration),
        '--max-clip', String(maxClip),
      ];
      if (removeBgm) args.push('--remove-bgm');
      return {
        mode: runtime.kind,
        command: runtime.command,
        args: runtime.args(args),
        env: runtime.env,
      };
    }

    const outputPath = path.join(this.voicesDir, `${safeVoiceId}.wav`);
    const localFfmpeg = path.join(this.runtimeDir, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    const args = [
      this.scriptPath,
      ...(inputFile ? ['--input', inputFile] : ['--url', url]),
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

  /**
   * 抽出・雑音除去の環境（コンテナイメージ / 専用 venv）が使えるか
   */
  canExtract() {
    const sac = this.sacDetector?.getCached();
    return Boolean(sac?.wsl3?.imageBuilt || sac?.docker?.imageBuilt) || this.resolvePython().isVenv;
  }

  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  /**
   * YouTube の URL、または録音・音声ファイルの中身 (inputBuffer) から参照音声を作る
   */
  startJob({ url, inputBuffer = null, voiceId, startTime = '0:00', durationSec = 45, removeBgm = true, maxClipSec = 30, autoSelect = true, onComplete = null }) {
    if (this.activeJobId) {
      const active = this.jobs.get(this.activeJobId);
      if (active && active.status === 'running') {
        throw new Error('別の音声を処理中です。完了するまでお待ちください。');
      }
    }

    const trimmedUrl = String(url || '').trim();
    if (!inputBuffer && !isValidYoutubeUrl(trimmedUrl)) {
      throw new Error('有効なYouTube URLを入力してください（youtube.com / youtu.be）。');
    }

    const startSec = parseTimeToSeconds(startTime);
    if (startSec === null) {
      throw new Error('開始時刻の形式が正しくありません（例: 0:30 または 1:25）。');
    }

    const duration = Math.max(5, Math.min(120, Math.round(Number(durationSec) || 45)));
    const maxClip = Math.max(5, Math.min(60, Math.round(Number(maxClipSec) || 30)));
    const safeVoiceId = sanitizeVoiceId(voiceId || `${inputBuffer ? 'voice' : 'yt'}_${Date.now()}`);

    ensureDir(this.voicesDir);
    const outputPath = path.join(this.voicesDir, `${safeVoiceId}.wav`);

    const jobId = crypto.randomUUID();
    let inputFile = '';
    if (inputBuffer) {
      const inputDir = path.join(this.runtimeDir, 'voice-input', jobId);
      ensureDir(inputDir);
      inputFile = path.join(inputDir, 'input.wav');
      fs.writeFileSync(inputFile, inputBuffer);
    }
    const removeInput = () => {
      if (inputFile) fs.rm(path.dirname(inputFile), { recursive: true, force: true }, () => {});
    };

    const launch = this.buildExtractCommand({
      url: trimmedUrl,
      inputFile,
      safeVoiceId,
      startSec,
      duration,
      maxClip,
      removeBgm: Boolean(removeBgm),
    });

    const job = {
      id: jobId,
      status: 'running',
      mode: launch.mode,
      percent: 5,
      step: 'init',
      message: isContainerBackend(launch.mode)
        ? 'コンテナ内で音声の処理を準備中...'
        : '音声の処理を準備しています...',
      warning: '',
      error: '',
      voiceId: safeVoiceId,
      outputPath,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.jobs.set(jobId, job);
    this.activeJobId = jobId;

    this.logger.info(`${inputBuffer ? '声の雑音除去' : 'YouTube声抽出'}ジョブ開始 (${jobId}, mode=${launch.mode}): voice=${safeVoiceId}, start=${startSec}s, dur=${duration}s, removeBgm=${Boolean(removeBgm)}`);

    let child;
    try {
      child = spawn(launch.command, launch.args, {
        cwd: this.pluginDir,
        env: { ...(launch.env || process.env), PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      // SAC に起動を拒否されると、その場で例外 (spawn UNKNOWN) になる
      this.activeJobId = null;
      this.jobs.delete(jobId);
      removeInput();
      throw err;
    }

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
      removeInput();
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
      removeInput();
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
        this.logger.info(`声の登録完了 (${jobId}): ${outputPath}`);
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
        this.logger.error(`声の登録失敗 (${jobId}): ${job.error}`);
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
