'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { ensureDir } = require('./utils');

const REPO = 'Maximilian2022/onecomme-irodori-plugin';
const ASSET_PATTERN = /^onecomme-irodori-plugin-.+\.zip$/;
const MAX_ZIP_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const ZIP_ROOT = 'onecom-irodori/';

// 更新で入れ替えるもの（install-to-onecomme.ps1 と同じ）。voices / runtime / state.json には触れない
const MANAGED_ENTRIES = [
  'src', 'ui', 'scripts', 'docker',
  'README.md', 'setup.bat', 'install-to-onecomme.bat', 'package.json', 'plugin.js',
];

// わんコメは plugins 以下のすべての階層から plugin.js を探して起動する。
// 退避した版まで起動されないよう、runtime/update の中では必ず別名で置く
const storedName = (entry) => (entry === 'plugin.js' ? 'plugin.js.bak' : entry);

/**
 * v1.1.1 以前の更新機能が plugin.js のまま残した版を、起動されない形へ直す。
 * わんコメが退避側を読み込む前に終えるため、plugin.js の先頭から同期で呼ぶ
 */
function disarmOldBackups(pluginDir) {
  const workDir = path.join(pluginDir, 'runtime', 'update');
  const found = [];
  for (const name of ['backup', 'previous', 'staging']) {
    const dir = path.join(workDir, name);
    try {
      if (!fs.existsSync(path.join(dir, 'plugin.js'))) continue;
      fs.renameSync(path.join(dir, 'plugin.js'), path.join(dir, storedName('plugin.js')));
      found.push(dir);
    } catch {
      // 使用中なら次回の起動で直す
    }
  }
  try {
    // 退避側が起動していた間に登録された声を引き継ぐ
    for (const dir of found) {
      const voices = path.join(dir, 'voices');
      if (!fs.existsSync(voices)) continue;
      ensureDir(path.join(pluginDir, 'voices'));
      for (const file of fs.readdirSync(voices)) {
        const dest = path.join(pluginDir, 'voices', file);
        if (!fs.existsSync(dest)) fs.copyFileSync(path.join(voices, file), dest);
      }
    }
    const usable = found.find((dir) => path.basename(dir) !== 'staging'
      && MANAGED_ENTRIES.every((e) => fs.existsSync(path.join(dir, storedName(e)))));
    if (usable) {
      for (const entry of fs.readdirSync(usable)) {
        if (!MANAGED_ENTRIES.map(storedName).includes(entry)) fs.rmSync(path.join(usable, entry), { recursive: true, force: true });
      }
      const target = path.join(workDir, 'rollback');
      fs.rmSync(target, { recursive: true, force: true });
      fs.renameSync(usable, target);
    }
    for (const dir of found) fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // 別名にはできているので、起動には影響しない
  }
}

/** a が b より新しければ正、古ければ負。v1.2.3 形式以外は null */
function compareVersions(a, b) {
  const parse = (v) => (String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/) || []).slice(1).map(Number);
  const [x, y] = [parse(a), parse(b)];
  if (x.length !== 3 || y.length !== 3) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * ZIP を読み、{ 相対パス: 中身 } を返す。配布 ZIP に必要な無圧縮 / Deflate のみ対応
 * @param {Buffer} zip
 * @returns {Map<string, Buffer>}
 */
function readZip(zip) {
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('ZIP 形式ではありません。');
  const count = zip.readUInt16LE(eocd + 10);
  let pos = zip.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP の目次が壊れています。');
    const method = zip.readUInt16LE(pos + 10);
    const compressed = zip.readUInt32LE(pos + 20);
    const size = zip.readUInt32LE(pos + 24);
    const nameLen = zip.readUInt16LE(pos + 28);
    const name = zip.toString('utf8', pos + 46, pos + 46 + nameLen);
    const local = zip.readUInt32LE(pos + 42);
    pos += 46 + nameLen + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
    if (name.endsWith('/')) continue;
    // 展開先の外へ書き込ませない
    if (/[\\:\0]/.test(name) || name.startsWith('/') || name.split('/').some((s) => s === '..' || s === '.' || !s)) {
      throw new Error(`ZIP に不正なパスが含まれています: ${name}`);
    }
    if (size > MAX_FILE_BYTES) throw new Error(`ZIP 内のファイルが大きすぎます: ${name}`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(start, start + compressed);
    if (method !== 0 && method !== 8) throw new Error(`未対応の ZIP 圧縮形式です: ${name}`);
    const data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw, { maxOutputLength: MAX_FILE_BYTES });
    if (data.length !== size) throw new Error(`ZIP 内のファイルが壊れています: ${name}`);
    files.set(name, data);
  }
  return files;
}

/**
 * GitHub Releases を確認し、ユーザーの操作でプラグイン本体だけを入れ替えるクラス。
 * 利用者が許可した場合だけ、起動時に自動で適用する。1つ前の版は runtime/update/rollback に残す
 */
class Updater {
  constructor({ pluginDir, logger, fetchImpl = fetch }) {
    this.pluginDir = pluginDir;
    this.logger = logger;
    this.fetch = fetchImpl;
    this.workDir = path.join(pluginDir, 'runtime', 'update');
    this.previousDir = path.join(this.workDir, 'rollback');
    this.skipFile = path.join(this.workDir, 'skip-version.txt');
    this.runningVersion = this._readVersion(pluginDir);
    this.latest = null;
    this.checkedAt = null;
    this.error = '';
    this.notice = ''; // 更新に失敗して前の版へ戻したときの説明
    this.busy = false;
  }

  _readVersion(dir) {
    try {
      return String(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || '');
    } catch {
      return '';
    }
  }

  getStatus() {
    const installed = this._readVersion(this.pluginDir);
    return {
      current: this.runningVersion,
      installed,
      // 入れ替え済みで、まだ古い版が動いている
      restartRequired: Boolean(installed && installed !== this.runningVersion),
      latest: this.latest ? this.latest.version : '',
      available: Boolean(this.latest && compareVersions(this.latest.version, installed) > 0),
      notes: this.latest ? this.latest.notes : '',
      url: this.latest ? this.latest.url : '',
      previous: this._readVersion(this.previousDir),
      checkedAt: this.checkedAt,
      error: this.error,
      notice: this.notice,
      busy: this.busy,
    };
  }

  /** 最新リリースを確認する。失敗しても例外にせず error に残す（オフラインでも普段どおり動かすため） */
  async check() {
    try {
      const res = await this.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'onecom-irodori-updater' },
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) throw new Error(`GitHub 応答エラー (${res.status})`);
      const release = await res.json();
      const version = String(release.tag_name || '').replace(/^v/, '');
      if (compareVersions(version, '0.0.0') === null) throw new Error(`版の形式を読めません: ${release.tag_name}`);
      const asset = (release.assets || []).find((a) => ASSET_PATTERN.test(a.name));
      this.latest = {
        version,
        notes: String(release.body || '').slice(0, 8000),
        url: `https://github.com/${REPO}/releases/tag/${encodeURIComponent(release.tag_name)}`,
        assetUrl: asset ? String(asset.browser_download_url) : '',
        sha256: asset ? (String(asset.digest || '').match(/^sha256:([0-9a-f]{64})$/i) || [])[1] || '' : '',
      };
      this.error = '';
    } catch (err) {
      this.error = `更新を確認できませんでした: ${err.message}`;
    }
    this.checkedAt = new Date().toISOString();
    return this.getStatus();
  }

  async _exclusive(task) {
    if (this.busy) throw new Error('更新処理を実行中です。');
    // 開発用の作業フォルダを上書きしない
    if (fs.existsSync(path.join(this.pluginDir, '.git'))) {
      throw new Error('Git の作業フォルダでは更新できません。git pull を使ってください。');
    }
    this.busy = true;
    try {
      await task();
    } finally {
      this.busy = false;
    }
    return this.getStatus();
  }

  /** 前の版へ戻したときに使っていた版。自動では入れ直さない */
  _skippedVersion() {
    try {
      return fs.readFileSync(this.skipFile, 'utf8').trim();
    } catch {
      return '';
    }
  }

  /**
   * 起動時の自動更新。新しい版があれば入れ替える
   * @param {number} [waitMs] 確認を待つ時間。回線が遅いときに、読み上げの開始を待たせないため
   * @returns {Promise<boolean>} 入れ替えたら true
   */
  async applyOnStartup(waitMs = 5000) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, null); });
    const status = await Promise.race([this.check(), timeout]);
    clearTimeout(timer);
    if (!status || !status.available || status.latest === this._skippedVersion()) return false;
    await this.apply();
    return true;
  }

  /** 最新版を取得・照合し、本体を入れ替える。読み直しは呼び出し側で行う */
  apply() {
    return this._exclusive(async () => {
      await this.check();
      if (this.error) throw new Error(this.error);
      const { latest } = this;
      if (!this.getStatus().available) throw new Error('すでに最新版です。');
      if (!latest.assetUrl.startsWith(`https://github.com/${REPO}/releases/download/`)) throw new Error('配布 ZIP が見つかりません。');
      if (!latest.sha256) throw new Error('配布 ZIP のハッシュ値を確認できないため、更新を中止しました。');

      const res = await this.fetch(latest.assetUrl, {
        headers: { 'User-Agent': 'onecom-irodori-updater' },
        signal: AbortSignal.timeout(120000),
      });
      if (!res.ok) throw new Error(`ダウンロードに失敗しました (${res.status})`);
      if (Number(res.headers.get('content-length')) > MAX_ZIP_BYTES) throw new Error('配布 ZIP が大きすぎます。');
      const zip = Buffer.from(await res.arrayBuffer());
      if (crypto.createHash('sha256').update(zip).digest('hex') !== latest.sha256.toLowerCase()) {
        throw new Error('ダウンロードしたファイルのハッシュ値が一致しないため、更新を中止しました。');
      }

      const staging = path.join(this.workDir, 'staging');
      fs.rmSync(staging, { recursive: true, force: true });
      for (const [name, data] of readZip(zip)) {
        if (!name.startsWith(ZIP_ROOT)) continue;
        const rel = name.slice(ZIP_ROOT.length);
        if (!MANAGED_ENTRIES.includes(rel.split('/')[0])) continue;
        const dest = path.join(staging, storedName(rel));
        ensureDir(path.dirname(dest));
        fs.writeFileSync(dest, data);
      }
      const missing = MANAGED_ENTRIES.filter((e) => !fs.existsSync(path.join(staging, storedName(e))));
      if (missing.length > 0) throw new Error(`配布 ZIP に必要なファイルがありません: ${missing.join(', ')}`);
      if (this._readVersion(staging) !== latest.version) throw new Error('配布 ZIP の版がリリースと一致しません。');

      this._swap(staging);
      this.logger.info(`プラグインを ${latest.version} に入れ替えました。`);
    });
  }

  /** 1つ前の版に戻す（もう一度実行すると元に戻る） */
  rollback() {
    return this._exclusive(async () => {
      const version = this._readVersion(this.previousDir);
      if (!version) throw new Error('戻せる版がありません。');
      const replaced = this._readVersion(this.pluginDir);
      const staging = path.join(this.workDir, 'staging');
      fs.rmSync(staging, { recursive: true, force: true });
      fs.renameSync(this.previousDir, staging);
      try {
        this._swap(staging);
      } catch (err) {
        if (!fs.existsSync(this.previousDir)) fs.renameSync(staging, this.previousDir);
        throw err;
      }
      fs.writeFileSync(this.skipFile, replaced);
      this.logger.info(`プラグインを ${version} に入れ替えました。`);
    });
  }

  /** 現在の本体を退避して staging と入れ替える。途中で失敗したら元へ戻す */
  _swap(staging) {
    const backup = path.join(this.workDir, 'backup');
    fs.rmSync(backup, { recursive: true, force: true });
    ensureDir(backup);
    const done = [];
    try {
      for (const entry of MANAGED_ENTRIES) {
        const current = path.join(this.pluginDir, entry);
        const step = { entry, saved: false, placed: false };
        done.push(step);
        if (fs.existsSync(current)) {
          fs.renameSync(current, path.join(backup, storedName(entry)));
          step.saved = true;
        }
        if (fs.existsSync(path.join(staging, storedName(entry)))) {
          fs.renameSync(path.join(staging, storedName(entry)), current);
          step.placed = true;
        }
      }
    } catch (err) {
      for (const { entry, saved, placed } of done.reverse()) {
        const current = path.join(this.pluginDir, entry);
        if (placed) fs.renameSync(current, path.join(staging, storedName(entry)));
        if (saved) fs.renameSync(path.join(backup, storedName(entry)), current);
      }
      throw new Error(`ファイルを入れ替えられなかったため、元の版に戻しました: ${err.message}`);
    }
    fs.rmSync(this.previousDir, { recursive: true, force: true });
    fs.renameSync(backup, this.previousDir);
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

module.exports = { Updater, storedName, disarmOldBackups, readZip, compareVersions, MANAGED_ENTRIES };
