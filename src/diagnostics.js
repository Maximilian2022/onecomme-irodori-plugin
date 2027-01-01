'use strict';

const fs = require('fs');
const os = require('os');
const { PRIVATE_TEXT } = require('./utils');
const { formatLatencyReport } = require('./latency');

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 他の人に渡せるよう、個人に関わる部分を伏せる関数を作る
 * @param {Object} options
 * @param {string[]} [options.voiceNames] 登録済みの声の名前
 * @param {string} [options.userName]
 * @param {string} [options.hostName]
 */
function createSanitizer({ voiceNames = [], userName = '', hostName = '' } = {}) {
  const rules = [
    [PRIVATE_TEXT, '[省略]'],
    // 入力エラーの応答には、送った本文がそのまま入ることがある（途中で切れている場合も含む）
    [/(\\?"input\\?"\s*:\s*)\\?"(?:[^"\\]|\\.)*"?/g, '$1"[省略]"'],
    [/https?:\/\/(?:[\w-]+\.)*(?:youtube\.com|youtu\.be)\/[^\s"'）)]*/gi, '[YouTube の URL]'],
    [/(\[youtube[^\]]*\] )[\w-]{6,}/gi, '$1[動画]'],
    [/([\\/]+Users[\\/]+)[^\\/\r\n"'<>|:*?]+/gi, '$1[ユーザー]'],
    [/(voices[\\/]+)[^\\/\r\n"'<>|:*?]+(\.\w{2,11})\b/gi, '$1[声]$2'],
    [/(\bvoice=).+?(?=, | format=|\r|\n|$)/g, '$1[声]'],
    // PNP ID のうち機種の部分だけを残し、機器ごとの番号を伏せる
    [/(PCI\\+VEN_[^\\"\s]+\\+)[^\\"\s]+/g, '$1[省略]'],
    [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[メールアドレス]'],
    [/\b(?:hf_|gh[a-z]_|github_pat_|sk-)[\w-]{16,}/g, '[トークン]'],
  ];
  const addName = (name, label) => {
    const value = String(name || '').trim();
    // 短い英数字の名前は、関係のない語まで置き換えてしまうため、上の決まった形だけで伏せる
    if (value.length < 3 && !/[^\x00-\x7f]/.test(value)) return;
    const body = escapeRegExp(value);
    rules.push([new RegExp(`(?<![A-Za-z0-9_])${body}(?![A-Za-z0-9_])`, 'gi'), label]);
  };
  [...voiceNames].sort((a, b) => b.length - a.length).forEach((name) => addName(name, '[声]'));
  addName(hostName, '[PC名]'); // ユーザー名を含むことが多いため、先に伏せる
  addName(userName, '[ユーザー]');
  return (value) => rules.reduce((t, [pattern, to]) => t.replace(pattern, to), String(value ?? ''));
}

/** 設定のうち、声・人の名前・自由に書ける文は、有無や件数だけにする */
function summarizeConfig(cfg) {
  const { voice, voiceRules, styleCaption, inlineTag, ...rest } = cfg;
  const assigned = (e) => Boolean(e && (e.voice || e.style));
  const { users = [], ...kinds } = voiceRules || {};
  return {
    ...rest,
    voice: voice ? '選択あり' : '未選択',
    styleCaption: styleCaption ? `あり（${styleCaption.length}文字）` : '',
    inlineTag: inlineTag ? `あり（${inlineTag.length}文字）` : '',
    voiceRules: { kinds: Object.keys(kinds).filter((k) => assigned(kinds[k])), users: users.length },
  };
}

function freeSpaceGb(dir) {
  const s = fs.statfsSync(dir);
  return Math.round((s.bavail * s.bsize) / 1024 ** 3);
}

/** わんコメ本体の版。単体で動かしているときは空 */
function oneCommeVersion() {
  try {
    return require('electron').app.getVersion();
  } catch {
    return '';
  }
}

/**
 * 不具合の報告に添える記録を、1つのテキストにまとめる。
 * 壊れた環境でも使えるよう、取得できない項目があっても残りは出力する
 * @returns {Promise<string>}
 */
async function buildDiagnosticsReport({
  pluginDir, configManager, serverManager, audioPlayer, ttsClient, hardwareDetector, sacDetector,
  wsl3SetupManager, updater, logger, version,
}) {
  const attempt = async (fn) => {
    try {
      return await fn();
    } catch (err) {
      return `取得できませんでした: ${err.message}`;
    }
  };
  const voices = await attempt(() => ttsClient.listVoices());
  const voiceList = Array.isArray(voices) ? voices : [];
  const cfg = configManager.get();
  let userName = '';
  try {
    userName = os.userInfo().username;
  } catch {
    // 取得できない環境では、パスの形だけで伏せる
  }
  const clean = createSanitizer({ voiceNames: voiceList.map((v) => v.id), userName, hostName: os.hostname() });

  const sections = [
    ['環境', () => ({
      plugin: version,
      onecomme: oneCommeVersion(),
      update: updater ? (({ installed, previous, restartRequired, error }) => ({ installed, previous, restartRequired, error }))(updater.getStatus()) : null,
      os: `${os.version()} ${os.release()} ${os.arch()}`,
      cpu: (os.cpus()[0] || {}).model,
      memoryGb: { total: Math.round(os.totalmem() / 1024 ** 3), free: Math.round(os.freemem() / 1024 ** 3) },
      freeDiskGb: { plugin: freeSpaceGb(pluginDir), home: freeSpaceGb(os.homedir()) },
      runtime: { node: process.versions.node, electron: process.versions.electron || '' },
      uptimeMinutes: Math.round(process.uptime() / 60),
    })],
    ['サーバー', () => {
      const { hardware, sac, ...status } = serverManager.getStatus();
      return status;
    }],
    ['GPU', () => (hardwareDetector ? hardwareDetector.getCached() || hardwareDetector.detectHardware() : null)],
    ['Smart App Control と WSL 3', () => (sacDetector ? sacDetector.getCached() || sacDetector.detect() : null)],
    ['セットアップ（直近）', () => (wsl3SetupManager ? wsl3SetupManager.getLatestJob() : null)],
    ['読み上げ', () => ({
      queue: audioPlayer.getQueueInfo(),
      voices: voiceList.map((v) => ({ ext: v.ext, size: v.size })),
    })],
    ['応答時間の解析', () => {
      const { targetMs, analysis, recent } = audioPlayer.getLatencyStats(Infinity);
      return formatLatencyReport({ targetMs, analysis, entries: recent });
    }],
    ['設定', () => summarizeConfig(cfg)],
  ];

  const out = [
    'わんコメ用 Irodori-TTS 読み上げプラグイン 診断ログ',
    `作成日時: ${new Date().toISOString()}（以下、時刻は UTC）`,
    'コメントの本文、声の名前、ユーザー名などは、自動で [省略] などに置き換えています。',
    '公開の場所に載せる前に、伏せたい内容が残っていないかご確認ください。',
  ];
  for (const [title, get] of sections) {
    const data = await attempt(get);
    out.push('', `===== ${title} =====`, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  }
  out.push('', '===== ログ =====');
  for (const e of logger.getReportEntries()) out.push(`${e.time} [${e.level.toUpperCase()}] ${e.message}`);
  return `${clean(out.join('\n'))}\n`.replace(/\r?\n/g, '\r\n');
}

module.exports = { createSanitizer, buildDiagnosticsReport };
