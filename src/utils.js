'use strict';

const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const path = require('path');

// Windowsで使用できない予約デバイス名
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/**
 * ボイスIDを安全なファイルベース名に正規化する（パストラバーサル防止）
 * @param {string} name
 * @returns {string}
 */
function sanitizeVoiceId(name) {
  let raw = String(name || '').trim();
  // パス区切り以降のみ取り出す
  raw = path.basename(raw.replace(/\\/g, '/'));
  // 拡張子が付いていれば除去
  raw = raw.replace(/\.(wav|flac|mp3|m4a|ogg|opus|aac|webm|pt|pth|safetensors)$/i, '');
  // 制御文字・禁止記号をアンダースコアへ置換
  raw = raw.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  // 空白をアンダースコアへ
  raw = raw.replace(/\s+/g, '_');
  // 許可文字（英数字・日本語・ハイフン・アンダースコア）のみ残す
  raw = raw.replace(/[^\p{L}\p{N}_\-]/gu, '_');
  // 連続アンダースコア圧縮と先頭・末尾トリム
  raw = raw.replace(/_+/g, '_').replace(/^[._\-]+|[._\-]+$/g, '');

  if (raw.length > 64) {
    raw = raw.slice(0, 64).replace(/[._\-]+$/g, '');
  }
  if (!raw || raw.toLowerCase() === 'none') {
    return `voice_${Date.now()}`;
  }
  if (WINDOWS_RESERVED_NAMES.has(raw.toUpperCase())) {
    return `v_${raw}`;
  }
  return raw;
}

/**
 * "MM:SS" / "HH:MM:SS" / "90" 形式の時刻文字列を秒数に変換する
 * @param {string|number} input
 * @returns {number|null}
 */
function parseTimeToSeconds(input) {
  if (typeof input === 'number') {
    return Number.isFinite(input) && input >= 0 ? input : null;
  }
  const str = String(input || '').trim();
  if (!str) return 0;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const val = Number(str);
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  const parts = str.split(':').map((p) => p.trim());
  if (parts.length < 2 || parts.length > 3) return null;
  if (!parts.every((p) => /^\d+(\.\d+)?$/.test(p))) return null;
  let total = 0;
  for (const part of parts) {
    total = total * 60 + Number(part);
  }
  return Number.isFinite(total) && total >= 0 ? total : null;
}

/**
 * ディレクトリを再帰的に作成する
 * @param {string} dirPath
 */
function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/**
 * ファイルを安全に削除する（存在しなくても例外にしない）
 * @param {string} filePath
 */
function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // 削除失敗は無視（ロック中など）
  }
}

/**
 * 深いオブジェクトマージ（プレーンオブジェクトのみ再帰）
 * @param {Object} target
 * @param {Object} source
 * @returns {Object}
 */
function deepMerge(target, source) {
  const result = { ...target };
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return result;
  }
  for (const key of Object.keys(source)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const sv = source[key];
    const tv = result[key];
    if (sv && typeof sv === 'object' && !Array.isArray(sv) && tv && typeof tv === 'object' && !Array.isArray(tv)) {
      result[key] = deepMerge(tv, sv);
    } else if (sv !== undefined) {
      result[key] = sv;
    }
  }
  return result;
}

/**
 * 値を指定範囲に収める
 */
function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// 診断ログで伏せる部分の目印（画面には見えない文字）
const PRIVATE_MARK = '\u2063';
const PRIVATE_TEXT = new RegExp(`${PRIVATE_MARK}[^${PRIVATE_MARK}]*${PRIVATE_MARK}`, 'g');

/** コメントの本文や声の名前をログに書くときに使う。設定画面では読め、診断ログでは伏せられる */
function privateText(value) {
  return PRIVATE_MARK + String(value ?? '').replaceAll(PRIVATE_MARK, '') + PRIVATE_MARK;
}

/**
 * 最新N件のログをメモリに保持しつつコンソールへ出力するリングロガー
 */
class RingLogger {
  constructor(maxEntries = 200, prefix = '[onecom-irodori]') {
    this.important = []; // 合成サーバーの定型の記録に押し流されないよう、別に残す分
    this.maxEntries = maxEntries;
    this.prefix = prefix;
    this.entries = [];
  }

  _push(level, args) {
    const message = args
      .map((a) => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === 'object') {
          try {
            return JSON.stringify(a);
          } catch {
            return String(a);
          }
        }
        return String(a);
      })
      .join(' ');
    const entry = {
      time: new Date().toISOString(),
      level,
      message,
    };
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    if (!message.startsWith('[TTS]') || /error|exception|traceback|out of memory|failed/i.test(message)) {
      this.important.push(entry);
      if (this.important.length > this.maxEntries) this.important.shift();
    }
    const line = `${this.prefix} [${level.toUpperCase()}] ${message}`;
    if (level === 'error') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.info(line);
    }
  }

  info(...args) {
    this._push('info', args);
  }

  warn(...args) {
    this._push('warn', args);
  }

  error(...args) {
    this._push('error', args);
  }

  getEntries(limit = 200) {
    const n = Math.max(1, Math.min(this.maxEntries, Number(limit) || 200));
    return this.entries.slice(-n);
  }

  /** 直近の記録と、それより前の重要な記録を、時刻順にまとめて返す */
  getReportEntries() {
    const recent = new Set(this.entries);
    return [...this.important.filter((e) => !recent.has(e)), ...this.entries];
  }

  clear() {
    this.entries = [];
    this.important = [];
  }
}

// 通常は使い終わるとすぐ消えるファイル。強制終了などで残ったものだけを起動時に片付ける
const STALE_AUDIO_MS = 10 * 60 * 1000;
const TEMP_AUDIO_PATTERN = /^(onecom-irodori-[0-9a-f-]{36}\.wav|onecom_irodori_yt_.+)$/;

/**
 * 前回の異常終了で残った、読み上げ音声と登録用の元音声を消す（使用中かもしれない新しいものは残す）
 * @returns {number} 消した数
 */
function removeStaleAudio(pluginDir, tempDir = os.tmpdir()) {
  let removed = 0;
  for (const [dir, pattern] of [[tempDir, TEMP_AUDIO_PATTERN], [path.join(pluginDir, 'runtime', 'voice-input'), /./]]) {
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((name) => pattern.test(name));
    } catch {
      continue; // フォルダがまだ無い
    }
    for (const name of names) {
      const target = path.join(dir, name);
      try {
        if (Date.now() - fs.lstatSync(target).mtimeMs < STALE_AUDIO_MS) continue;
        fs.rmSync(target, { recursive: true, force: true });
        removed += 1;
      } catch {
        // 使用中なら次の起動で消す
      }
    }
  }
  return removed;
}

/**
 * PowerShell 7 の場所を探す。無ければ空文字
 * winget が入れる MSIX 版の pwsh.exe は existsSync では見えない（EACCES）ため、lstat で確かめる
 * @returns {string}
 */
function findPwsh() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const dirs = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7'),
    'C:\\Program Files\\PowerShell\\7',
    localAppData && path.join(localAppData, 'Microsoft', 'PowerShell', '7'),
    ...String(process.env.PATH || '').split(path.delimiter),
    localAppData && path.join(localAppData, 'Microsoft', 'WindowsApps'),
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const exe = path.join(dir, 'pwsh.exe');
    try {
      fs.lstatSync(exe);
      return exe;
    } catch {
      // 次の候補へ
    }
  }
  return '';
}

/**
 * PowerShell 実行ファイルを解決する（PowerShell 7 `pwsh.exe` を優先し、無ければ Windows PowerShell 5.1 へフォールバック）
 * @returns {string}
 */
function resolvePowerShellExe() {
  if (process.platform !== 'win32') return 'pwsh';
  const pwsh = findPwsh();
  if (pwsh) return pwsh;
  const ps5 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  return fs.existsSync(ps5) ? ps5 : 'powershell.exe';
}

/**
 * execFile と同じ。ただし起動そのものを拒否されたとき（SAC では spawn UNKNOWN）も、例外ではなく callback で返す
 */
function safeExecFile(file, args, options, callback) {
  try {
    execFile(file, args, options, callback);
  } catch (err) {
    callback(err, '', '');
  }
}

module.exports = {
  PRIVATE_TEXT,
  privateText,
  safeExecFile,
  sanitizeVoiceId,
  parseTimeToSeconds,
  ensureDir,
  safeUnlink,
  deepMerge,
  clampNumber,
  removeStaleAudio,
  findPwsh,
  resolvePowerShellExe,
  RingLogger,
};
