'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { resolveWsl3Image } = require('./config');
const { isCudaGpu, isModernIntelIgpu } = require('./hardware-detector');

/**
 * .bat / .ps1 を一切経由せず、Microsoft 署名済みの wslc.exe（WSL 3）を直接呼び出して
 * Irodori-TTS + YouTube抽出コンテナイメージを自動ビルド・管理するクラス
 */
class Wsl3SetupManager {
  /**
   * @param {Object} options
   * @param {string} options.pluginDir
   * @param {import('./config').ConfigManager} options.configManager
   * @param {import('./sac-detector').SacDetector} options.sacDetector
   * @param {import('./hardware-detector').HardwareDetector} [options.hardwareDetector]
   * @param {import('./utils').RingLogger} options.logger
   */
  constructor({ pluginDir, configManager, sacDetector, hardwareDetector = null, logger }) {
    this.pluginDir = pluginDir;
    this.configManager = configManager;
    this.sacDetector = sacDetector;
    this.hardwareDetector = hardwareDetector;
    this.logger = logger;

    this.jobs = new Map();
    this.activeJobId = null;
    this.latestJobId = null;
  }

  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  getLatestJob() {
    if (!this.latestJobId) return null;
    return this.jobs.get(this.latestJobId) || null;
  }

  /**
   * `wsl.exe --update` を試行する（管理者権限不足時はコマンドを案内）
   */
  runWslUpdate() {
    return new Promise((resolve) => {
      const wslExe = fs.existsSync('C:\\Windows\\System32\\wsl.exe')
        ? 'C:\\Windows\\System32\\wsl.exe'
        : 'wsl.exe';
      this.logger.info('WSL 3 へのアップデート (wsl.exe --update) を試行します...');
      execFile(wslExe, ['--update'], { timeout: 180000, windowsHide: true }, (err, stdout, stderr) => {
        const output = `${stdout || ''}\n${stderr || ''}`.trim();
        if (err) {
          this.logger.warn(`wsl --update 完了せず: ${err.message}`);
          resolve({
            ok: false,
            message: '管理者権限が必要な場合があります。管理者 PowerShell で「wsl --update」を実行してください。',
            output: output.slice(-600),
          });
          return;
        }
        this.logger.info('wsl --update が完了しました。');
        resolve({
          ok: true,
          message: 'WSL アップデートが完了しました。「再診断」を押して WSL 3 を確認してください。',
          output: output.slice(-600),
        });
      });
    });
  }

  _imageId(wslcExe, imageName) {
    return new Promise((resolve) => {
      execFile(wslcExe, ['image', 'inspect', imageName], { timeout: 10000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
        try {
          resolve(err ? '' : String(JSON.parse(stdout)[0].Id || ''));
        } catch {
          resolve('');
        }
      });
    });
  }

  /**
   * Windows ネイティブ版の Python 環境（venv）を作り直す。失敗したら元の環境へ戻す
   * @param {Object} options
   * @param {() => Promise<void>} [options.beforeStart] 使用中のサーバーを止める処理
   * @param {() => void} [options.afterFinish]
   */
  async startVenvRebuild({ beforeStart = async () => {}, afterFinish = () => {} } = {}) {
    if (this.activeJobId && this.jobs.get(this.activeJobId)?.status === 'running') {
      throw new Error('別のセットアップが実行中です。完了するまでお待ちください。');
    }
    const { sac } = await this.sacDetector.detect({ force: true });
    if (sac.state === 'on') {
      throw new Error('Smart App Control が有効なため、作り直した Python が Windows に止められます。WSL 3 コンテナをご利用ください。');
    }
    const pwsh = this._resolvePwsh();
    if (!pwsh) throw new Error('PowerShell 7 が見つかりません。setup.bat を一度実行してください。');

    const runtimeDir = path.join(this.pluginDir, 'runtime');
    // probe は、導入が最後まで終わったことの目印
    const venvs = [
      { dir: path.join(runtimeDir, 'Irodori-TTS-Server', '.venv'), probe: 'irodori_tts' },
      { dir: path.join(runtimeDir, 'extractor-venv'), probe: 'audio_separator' },
    ];
    const job = {
      id: crypto.randomUUID(), status: 'running', step: 'venv', percent: 10,
      message: 'Python 環境を作り直しています（数分かかります）...',
      logs: [], lastLogLine: '', error: '', startedAt: new Date().toISOString(), finishedAt: null,
    };
    this.jobs.set(job.id, job);
    this.activeJobId = job.id;
    this.latestJobId = job.id;

    (async () => {
      const moved = [];
      let failure = '';
      try {
        await beforeStart();
        for (const { dir } of venvs) {
          fs.rmSync(`${dir}.old`, { recursive: true, force: true });
          if (!fs.existsSync(dir)) continue;
          fs.renameSync(dir, `${dir}.old`);
          moved.push(dir);
        }
        const code = await this._runSetupScript(pwsh, job);
        if (code !== 0) failure = `セットアップに失敗しました (exit code=${code}): ${job.lastLogLine}`;
      } catch (err) {
        failure = err.message;
      }
      const broken = venvs.filter(({ dir, probe }) => !fs.existsSync(path.join(dir, 'Lib', 'site-packages', probe)));
      if (!failure && broken.length > 0) failure = `導入が完了しませんでした: ${broken.map((v) => v.probe).join(', ')}`;
      for (const dir of moved) {
        try {
          if (failure) {
            fs.rmSync(dir, { recursive: true, force: true });
            fs.renameSync(`${dir}.old`, dir);
          } else {
            fs.rmSync(`${dir}.old`, { recursive: true, force: true });
          }
        } catch (err) {
          this.logger.warn(`Python 環境の後片付けに失敗しました (${dir}): ${err.message}`);
        }
      }
      job.finishedAt = new Date().toISOString();
      this.activeJobId = null;
      job.status = failure ? 'error' : 'completed';
      job.error = failure && moved.length > 0 ? `${failure}（元の環境に戻しました）` : failure;
      job.percent = failure ? job.percent : 100;
      job.message = job.error || 'Python 環境の作り直しが完了しました！';
      this.logger[failure ? 'error' : 'info'](job.message);
      afterFinish();
    })();
    return job;
  }

  _resolvePwsh() {
    const dirs = [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7'), ...String(process.env.PATH || '').split(path.delimiter)];
    return dirs.filter(Boolean).map((d) => path.join(d, 'pwsh.exe')).find((p) => fs.existsSync(p)) || '';
  }

  _runSetupScript(pwsh, job) {
    return new Promise((resolve, reject) => {
      const child = spawn(pwsh, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.pluginDir, 'scripts', 'setup.ps1'),
      ], { cwd: this.pluginDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const onData = (chunk) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
          job.lastLogLine = line;
          job.logs.push(line);
          if (job.logs.length > 40) job.logs.shift();
          const step = line.match(/^\[(\d)\/5\]/);
          if (step) job.percent = Number(step[1]) * 18;
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', reject);
      child.on('close', resolve);
    });
  }

  /**
   * ビルドしたイメージで、モデルのダウンロードと GPU の初回コンパイルを済ませる
   * @returns {Promise<string>} 失敗理由。成功なら空文字
   */
  _prepareModels(wslcExe, args, job, pushLog) {
    return new Promise((resolve) => {
      let failure = '';
      let child;
      try {
        child = spawn(wslcExe, args, { cwd: this.pluginDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } catch (err) {
        resolve(err.message);
        return;
      }
      const readLines = (stream) => {
        let rest = '';
        stream.setEncoding('utf8'); // 日本語がチャンクの境目で壊れないようにする
        stream.on('data', (chunk) => {
          const lines = (rest + chunk).split(/\r?\n/);
          rest = lines.pop();
          for (const line of lines) {
            const progress = line.match(/^PREPARE:(\d+):(.*)$/);
            if (progress) {
              job.percent = 50 + Math.round(Number(progress[1]) * 0.49);
              job.message = progress[2];
            }
            const error = line.match(/^PREPARE_ERROR:(.*)$/);
            if (error) failure = error[1];
            pushLog(line);
          }
        });
      };
      readLines(child.stdout);
      readLines(child.stderr);
      child.on('error', (err) => resolve(err.message));
      child.on('close', (code) => resolve(code === 0 ? '' : (failure || `exit code=${code}: ${job.lastLogLine}`)));
    });
  }

  /**
   * WSL 3 コンテナイメージのビルドと、モデルの準備を開始する（同時1ジョブ）
   * @param {Object} [options]
   * @param {(cfg: Object, useGpu: boolean) => string[]} [options.buildPrepareArgs] モデル準備用の wslc 引数。省略時は準備しない
   * @param {() => Promise<void>} [options.beforePrepare] GPU を空けるため、動作中のサーバーを止める処理
   * @param {() => void} [options.afterFinish] ビルド成功後、すべて終わったときに呼ぶ
   */
  async startSetup({
    backendExtra = 'auto', autoSwitch = true, noCache = false,
    buildPrepareArgs = null, beforePrepare = async () => {}, afterFinish = () => {},
  } = {}) {
    if (this.activeJobId) {
      const active = this.jobs.get(this.activeJobId);
      if (active && active.status === 'running') {
        throw new Error('別のセットアップが実行中です。完了するまでお待ちください。');
      }
    }

    const cfg = this.configManager.get();
    const s = cfg.server || {};
    const hfVolume = s.wsl3HfVolume || 'onecom-irodori-hf';

    const sacInfo = await this.sacDetector.detect({ imageName: resolveWsl3Image(s), force: true });
    if (!sacInfo.wsl3.available || !sacInfo.wsl3.wslcPath) {
      throw new Error('WSL 3 (wslc.exe) が見つかりません。先に「WSL 3 へアップデート」または管理者 PowerShell で wsl --update を実行してください。');
    }

    let extra = backendExtra;
    const hw = this.hardwareDetector
      ? await this.hardwareDetector.detectHardware()
      : { dgpus: [], igpus: [] };
    const hasCuda = (hw.dgpus || []).some(isCudaGpu);
    if (extra === 'auto' || !['cu128', 'cpu', 'igpu'].includes(extra)) {
      const hasIntelIgpu = (hw.igpus || []).some((g) => /intel/i.test(`${g.name} ${g.vendor}`));
      // CUDA 版が動かない PC では、新しい Intel iGPU があれば使い、無ければ CPU 版にする
      const useIgpu = s.computeDevice === 'igpu'
        ? hasIntelIgpu
        : !hasCuda && s.computeDevice !== 'cpu' && (hw.igpus || []).some(isModernIntelIgpu);
      extra = useIgpu ? 'igpu' : (hasCuda ? 'cu128' : 'cpu');
    }

    // iGPU 版は専用イメージ。ビルドした版に合わせて使用デバイスも切り替える
    const computeDevice = extra === 'igpu' ? 'igpu' : (s.computeDevice === 'igpu' ? 'auto' : s.computeDevice);
    const imageName = resolveWsl3Image({ ...s, backend: 'wsl3', computeDevice });
    const dockerfilePath = path.join(this.pluginDir, 'docker', extra === 'igpu' ? 'Dockerfile.wsl3-igpu' : 'Dockerfile.wsl3');
    if (!fs.existsSync(dockerfilePath)) {
      throw new Error(`Dockerfile が見つかりません: ${dockerfilePath}`);
    }

    const jobId = crypto.randomUUID();
    const job = {
      id: jobId,
      status: 'running', // 'running' | 'completed' | 'error'
      step: 'volume',
      percent: 8,
      message: `WSL 3 コンテナボリューム (${hfVolume}) を準備中...`,
      backendExtra: extra,
      imageName,
      logs: [],
      lastLogLine: '',
      error: '',
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.jobs.set(jobId, job);
    this.activeJobId = jobId;
    this.latestJobId = jobId;

    const pushLog = (line) => {
      const trimmed = String(line || '').trim();
      if (!trimmed) return;
      job.lastLogLine = trimmed;
      job.logs.push(trimmed);
      if (job.logs.length > 40) {
        job.logs.splice(0, job.logs.length - 40);
      }
      if (job.step === 'models') return; // ここから先の進捗は _prepareModels が決める
      // ステップ文字列から簡易進捗推定
      if (/Step \d+\/\d+|#\d+ \[/i.test(trimmed)) {
        job.percent = Math.min(50, job.percent + 2);
      }
      if (/git clone/i.test(trimmed)) {
        job.step = 'clone';
        job.percent = Math.max(job.percent, 20);
        job.message = 'Irodori-TTS-Server をコンテナ内に取得中...';
      } else if (/uv sync/i.test(trimmed)) {
        job.step = 'deps';
        job.percent = Math.max(job.percent, 28);
        job.message = `PyTorch (${extra}) と依存パッケージを導入中（初回は数分かかります）...`;
      } else if (/audio-separator/i.test(trimmed)) {
        job.step = 'extractor';
        job.percent = Math.max(job.percent, 40);
        job.message = 'YouTube 音声抽出＆BGM除去環境を導入中...';
      } else if (/exporting to image|writing image|naming to/i.test(trimmed)) {
        job.step = 'export';
        job.percent = Math.max(job.percent, 48);
        job.message = 'コンテナイメージを保存中...';
      }
    };

    const wslcExe = sacInfo.wsl3.wslcPath;
    this.logger.info(`WSL 3 自動セットアップ開始 (${jobId}): image=${imageName}, backend=${extra}`);

    // 非同期で volume create → build を実行
    (async () => {
      // 1. ボリューム作成（既存エラーは無視）
      await new Promise((resolve) => {
        execFile(wslcExe, ['volume', 'create', hfVolume], { timeout: 20000, windowsHide: true }, () => resolve());
      });

      job.step = 'build';
      job.percent = 15;
      job.message = `WSL 3 イメージをビルド中 (${imageName} / ${extra})...`;

      const args = [
        'build',
        '-f', dockerfilePath,
        '-t', imageName,
        '--build-arg', `IRODORI_TTS_BACKEND=${extra}`,
        '--progress', 'plain',
        ...(noCache ? ['--no-cache'] : []),
        this.pluginDir,
      ];

      const oldImageId = await this._imageId(wslcExe, imageName);

      const child = spawn(wslcExe, args, {
        cwd: this.pluginDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let lastErr = '';
      const handleData = (chunk) => {
        const text = chunk.toString('utf8').replace(/\r\n/g, '\n');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          pushLog(line);
          // 末尾の定型文ではなく、実際の失敗理由を表示する
          if (/^\s*(ERROR:|\S*\s*error:)/i.test(line) || !/error:/i.test(lastErr)) lastErr = line.trim();
        }
      };
      child.stdout.on('data', handleData);
      child.stderr.on('data', handleData);

      child.on('error', (err) => {
        job.status = 'error';
        job.error = `wslc.exe 起動失敗: ${err.message}`;
        job.message = job.error;
        job.finishedAt = new Date().toISOString();
        this.activeJobId = null;
        this.logger.error(job.error);
      });

      child.on('exit', async (code) => {
        if (code === 0) {
          // 置き換えられた自分の古いイメージを消す（1つ30GB近くあるため）。使用中なら残る
          if (oldImageId && oldImageId !== await this._imageId(wslcExe, imageName)) {
            execFile(wslcExe, ['image', 'remove', oldImageId], { timeout: 120000, windowsHide: true }, () => {});
          }
          await this.sacDetector.detect({ imageName, force: true });
          if (autoSwitch) {
            this.configManager.update({ server: { backend: 'wsl3', computeDevice } });
          }
          let prepareError = '';
          if (buildPrepareArgs) {
            job.step = 'models';
            job.percent = 50;
            job.message = 'モデルを準備中...';
            try {
              await beforePrepare();
              const next = { ...cfg, server: { ...s, backend: 'wsl3', computeDevice } };
              const useGpu = (extra === 'igpu' || (extra === 'cu128' && hasCuda)) && computeDevice !== 'cpu' && s.wsl3UseGpu !== 'never';
              prepareError = await this._prepareModels(wslcExe, buildPrepareArgs(next, useGpu), job, pushLog);
            } catch (err) {
              prepareError = err.message;
            }
          }
          job.finishedAt = new Date().toISOString();
          this.activeJobId = null;
          job.status = 'completed';
          job.step = 'done';
          job.percent = 100;
          // イメージはできているので、モデルの準備だけの失敗なら使い始められる（初回起動時に続きを行う）
          job.message = prepareError
            ? `セットアップは完了しましたが、モデルの準備が終わりませんでした。初回起動時に続きを行います（${prepareError}）`
            : 'セットアップが完了しました！';
          this.logger[prepareError ? 'warn' : 'info'](job.message);
          afterFinish();
        } else {
          job.finishedAt = new Date().toISOString();
          this.activeJobId = null;
          job.status = 'error';
          job.error = `ビルドに失敗しました (exit code=${code}): ${lastErr}`;
          job.message = job.error;
          this.logger.error(job.error);
        }
      });
    })().catch((err) => {
      job.status = 'error';
      job.error = err.message;
      job.message = err.message;
      job.finishedAt = new Date().toISOString();
      this.activeJobId = null;
    });

    if (this.jobs.size > 10) {
      const oldestKey = this.jobs.keys().next().value;
      if (oldestKey && oldestKey !== this.activeJobId) this.jobs.delete(oldestKey);
    }
    return job;
  }
}

module.exports = { Wsl3SetupManager };
