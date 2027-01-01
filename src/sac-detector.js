'use strict';

const fs = require('fs');
const path = require('path');
const { safeExecFile } = require('./utils');
const { containerRuntime, queryDockerInfo, resolveDockerPath } = require('./container-runtime');

// Smart App Control (SAC) ブロックを示す代表的なエラーパターン
const SAC_BLOCK_PATTERNS = [
  /(?:WinError|os error|error code|エラー(?:コード)?)\s*[:=]?\s*4551\b/i,
  /0xC0E9000[29]/i,
  /0x800711C7/i,
  /Application Control policy/i,
  /Smart App Control/i,
  /アプリケーション制御ポリシー/,
  /スマート\s*アプリ\s*コントロール/,
];

/**
 * `reg query` 出力から VerifiedAndReputablePolicyState をパースする純粋関数
 * @param {string} stdout
 * @returns {{ code: number|null, state: 'off'|'on'|'evaluation'|'unknown', label: string }}
 */
function parseSacRegistryOutput(stdout) {
  const text = String(stdout || '');
  const match = text.match(/VerifiedAndReputablePolicyState\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i);
  if (!match) {
    return { code: null, state: 'unknown', label: '不明（未取得または未対応環境）' };
  }
  const rawVal = match[1];
  const code = rawVal.toLowerCase().startsWith('0x') ? parseInt(rawVal, 16) : parseInt(rawVal, 10);
  if (code === 0) return { code: 0, state: 'off', label: 'OFF（無効）' };
  if (code === 1) return { code: 1, state: 'on', label: 'ON（強制適用中）' };
  if (code === 2) return { code: 2, state: 'evaluation', label: '評価モード' };
  return { code, state: 'unknown', label: `不明 (${code})` };
}

/**
 * ログ・エラー文字列から Smart App Control ブロックを検知する純粋関数
 * @param {string} text
 * @returns {{ blocked: boolean, matched: string, reason: string, recommendation: string }}
 */
function detectSacBlockError(text) {
  const str = String(text || '');
  for (const re of SAC_BLOCK_PATTERNS) {
    const m = str.match(re);
    if (m) {
      return {
        blocked: true,
        matched: m[0],
        reason: `Windows の Smart App Control (SAC) により実行ファイル/ライブラリがブロックされました（検知: ${m[0]}）。`,
        recommendation: 'SAC を無効化せず安全に利用するため、「省負荷・GPU」タブから「WSL 3 自動セットアップ」を実行し、WSL 3 モードへ切り替えてください。',
      };
    }
  }
  return { blocked: false, matched: '', reason: '', recommendation: '' };
}

/**
 * プロセスの終了コードから SAC ブロックを検知する純粋関数
 * （読み込む DLL がブロックされると、ログを出さずこのコードで即終了する）
 * @param {number|null} code
 */
function detectSacExitCode(code) {
  if (!Number.isInteger(code)) return detectSacBlockError('');
  const hex = `0x${(code >>> 0).toString(16).toUpperCase()}`;
  return detectSacBlockError(hex);
}

/**
 * `wslc --version` 出力からバージョン番号を抽出する純粋関数
 * @param {string} stdout
 * @returns {string}
 */
function parseWslcVersion(stdout) {
  const m = String(stdout || '').match(/(\d+\.\d+\.\d+(?:\.\d+)?)/);
  return m ? m[1] : '';
}

/**
 * `wslc images --format json` 出力（JSON配列 / NDJSON / テキストフォールバック）から
 * 対象イメージの存在を判定する純粋関数
 * @param {string} stdout
 * @param {string} targetImage
 * @returns {boolean}
 */
function parseWslcImagesJson(stdout, targetImage) {
  const text = String(stdout || '').trim();
  if (!text || !targetImage) return false;

  const targetLower = targetImage.toLowerCase();
  const [targetRepo, targetTag = 'latest'] = targetLower.split(':');

  const checkItem = (item) => {
    if (!item || typeof item !== 'object') return false;
    const repo = String(item.Repository || item.repository || item.Name || item.name || '').toLowerCase();
    const tag = String(item.Tag || item.tag || '').toLowerCase();
    if (repo === targetLower) return true;
    if (repo === targetRepo && (!tag || tag === targetTag)) return true;
    if (Array.isArray(item.RepoTags)) {
      return item.RepoTags.some((rt) => String(rt || '').toLowerCase() === targetLower);
    }
    if (Array.isArray(item.Names)) {
      return item.Names.some((n) => String(n || '').toLowerCase() === targetLower);
    }
    return false;
  };

  // JSON配列としてパース試行
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.some(checkItem);
    if (parsed && typeof parsed === 'object') return checkItem(parsed);
  } catch {
    // NDJSON として1行ずつパース試行
    const lines = text.split(/\r?\n/);
    let sawJson = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      sawJson = true;
      try {
        if (checkItem(JSON.parse(trimmed))) return true;
      } catch {
        // 無視
      }
    }
    if (sawJson) return false;
  }

  // 最終テキストフォールバック
  return text.toLowerCase().includes(targetLower);
}

/**
 * wslc.exe（Microsoft公式署名済み）の実行パスを解決する
 */
function resolveWslcPath() {
  if (process.platform !== 'win32') return null;
  const standard = 'C:\\Program Files\\WSL\\wslc.exe';
  if (fs.existsSync(standard)) return standard;
  const alias = 'C:\\Program Files\\WSL\\container.exe';
  if (fs.existsSync(alias)) return alias;
  return null;
}

function querySacState() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ code: null, state: 'unknown', label: 'Windows以外の環境' });
      return;
    }
    const regExe = fs.existsSync('C:\\Windows\\System32\\reg.exe')
      ? 'C:\\Windows\\System32\\reg.exe'
      : 'reg.exe';
    safeExecFile(
      regExe,
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy', '/v', 'VerifiedAndReputablePolicyState'],
      { timeout: 5000, windowsHide: true },
      (err, stdout) => {
        if (err && !stdout) {
          resolve({ code: null, state: 'unknown', label: '取得不可' });
          return;
        }
        resolve(parseSacRegistryOutput(stdout));
      }
    );
  });
}

/**
 * このプラグインが必要とするイメージの版（Dockerfile の LABEL）を読む。不明なら null
 */
function readRequiredImageRevision(imageName, dockerDir = path.join(__dirname, '..', 'docker')) {
  const file = String(imageName).endsWith(':igpu') ? 'Dockerfile.wsl3-igpu' : 'Dockerfile.wsl3';
  try {
    const m = fs.readFileSync(path.join(dockerDir, file), 'utf8').match(/^LABEL onecom-irodori\.revision="(\d+)"/m);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/**
 * `wslc image inspect` の出力から版を読む。版を記録していない古いイメージは 0、読めなければ null
 */
function parseImageRevision(stdout) {
  try {
    const parsed = JSON.parse(String(stdout || ''));
    const info = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!info || !info.Config) return null;
    return Number((info.Config.Labels || {})['onecom-irodori.revision']) || 0;
  } catch {
    return null;
  }
}

function queryImageRevision(runtime, imageName) {
  return new Promise((resolve) => {
    safeExecFile(runtime.command, runtime.args(['image', 'inspect', imageName]), { timeout: 8000, windowsHide: true, env: runtime.env, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : parseImageRevision(stdout)));
  });
}

function queryWslcStatus(wslcPath, imageName) {
  return new Promise((resolve) => {
    if (!wslcPath) {
      resolve({
        available: false,
        wslcPath: null,
        version: '',
        imageName,
        imageBuilt: false,
      });
      return;
    }

    safeExecFile(wslcPath, ['--version'], { timeout: 6000, windowsHide: true }, (verErr, verOut) => {
      if (verErr && !verOut) {
        resolve({
          available: false,
          wslcPath,
          version: '',
          imageName,
          imageBuilt: false,
        });
        return;
      }
      const version = parseWslcVersion(verOut);
      safeExecFile(
        wslcPath,
        ['images', '--format', 'json'],
        { timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
        async (imgErr, imgOut) => {
          const imageBuilt = !imgErr && parseWslcImagesJson(imgOut, imageName);
          const requiredRevision = readRequiredImageRevision(imageName);
          const imageRevision = imageBuilt ? await queryImageRevision(containerRuntime('wsl3', wslcPath), imageName) : null;
          resolve({
            available: true,
            wslcPath,
            version,
            imageName,
            imageBuilt,
            imageRevision,
            // 版を読めなかったときは、作り直しを案内しない
            imageOutdated: imageRevision !== null && requiredRevision !== null && imageRevision < requiredRevision,
          });
        }
      );
    });
  });
}

/**
 * Docker Desktop の状態。使わない人の起動を遅らせないよう、選ばれているときだけ問い合わせる
 */
async function queryDockerStatus(dockerPath, imageName, query) {
  const status = {
    installed: Boolean(dockerPath), dockerPath, queried: false, running: false, wsl2: false, version: '',
    imageName, imageBuilt: false, imageRevision: null, imageOutdated: false,
  };
  if (!dockerPath || !query) return status;
  Object.assign(status, { queried: true }, await queryDockerInfo(dockerPath));
  if (!status.running) return status;
  status.imageRevision = await queryImageRevision(containerRuntime('docker', dockerPath), imageName);
  status.imageBuilt = status.imageRevision !== null;
  const required = readRequiredImageRevision(imageName);
  status.imageOutdated = status.imageBuilt && required !== null && status.imageRevision < required;
  return status;
}

/**
 * Windows SAC 状態と、WSL 3 (wslc.exe)・Docker Desktop 環境のキャッシュ付き診断クラス
 */
class SacDetector {
  constructor() {
    this._cache = null;
    this._cachedAt = 0;
  }

  getCached() {
    return this._cache;
  }

  resolveWslcPath() {
    return resolveWslcPath();
  }

  async detect({ imageName = 'onecom-irodori:latest', docker = false, force = false } = {}) {
    const ttlMs = 30 * 1000;
    if (!force && this._cache && this._cache.wsl3.imageName === imageName && (!docker || this._cache.docker.queried || !this._cache.docker.installed) && Date.now() - this._cachedAt < ttlMs) {
      return this._cache;
    }

    const wslcPath = resolveWslcPath();
    const [sac, wsl3, dockerStatus] = await Promise.all([
      querySacState(),
      queryWslcStatus(wslcPath, imageName),
      queryDockerStatus(resolveDockerPath(), imageName, docker),
    ]);

    const result = {
      sac,
      wsl3,
      docker: dockerStatus,
      recommendWsl3: sac.state === 'on' || sac.state === 'evaluation',
      detectedAt: new Date().toISOString(),
    };
    this._cache = result;
    this._cachedAt = Date.now();
    return result;
  }
}

module.exports = {
  SacDetector,
  resolveWslcPath,
  parseSacRegistryOutput,
  detectSacBlockError,
  detectSacExitCode,
  parseWslcVersion,
  parseWslcImagesJson,
  parseImageRevision,
  readRequiredImageRevision,
};
