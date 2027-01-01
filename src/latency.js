'use strict';

// 応答時間を分ける工程。合計すると、コメントが届いてから音が出るまでの時間になる
const STEPS = {
  server: 'サーバーの起動待ち',
  pause: '一時停止',
  queue: '前のコメント待ち',
  reference: '声の読み込み',
  duration: '長さの予測',
  sample: '音声の生成',
  decode: 'デコーダー',
  watermark: '電子透かし',
  other: '通信など',
  synth: '合成（内訳なし）',
  play: '再生の開始',
};

// Irodori-TTS-Server がログに出す工程名との対応。ここにないものは「通信など」に含まれる
const STAGE_KEYS = [
  [/^prepare_reference/, 'reference'],
  [/^(?:tokenize_text|predict_duration)/, 'duration'],
  [/^sample_/, 'sample'],
  [/^decode_latent/, 'decode'],
  [/^silentcipher_watermark/, 'watermark'],
];

const MAX_RESULTS = 50;
const MATCH_WINDOW_MS = 5000;

/**
 * 合成サーバーのログから、1回の合成ごとの工程の時間を集める。
 * ログは音声の応答と前後して届くため、音声のバイト数と時刻で突き合わせる
 */
class StageCollector {
  constructor() {
    this.current = {};
    this.results = [];
  }

  add(line, at = Date.now()) {
    if (/speech synthesis started:/.test(line)) {
      this.current = {};
      return;
    }
    const done = line.match(/speech synthesis completed:.*\bbytes=(\d+)/);
    if (done) {
      if (Object.keys(this.current).length > 0) this.results.push({ bytes: Number(done[1]), at, stages: this.current });
      if (this.results.length > MAX_RESULTS) this.results.shift();
      this.current = {};
      return;
    }
    const stage = line.match(/\[runtime\] (\w+)[^:]*: ([\d.]+) ms\s*$/);
    const key = stage && (STAGE_KEYS.find(([pattern]) => pattern.test(stage[1])) || [])[1];
    if (key) this.current[key] = (this.current[key] || 0) + Number(stage[2]);
  }

  /** 受け取った音声に対応する工程の時間。まだ届いていなければ null */
  find(bytes, at) {
    const hits = this.results
      .filter((r) => r.bytes === bytes && Math.abs(r.at - at) < MATCH_WINDOW_MS)
      .sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at));
    return hits.length > 0 ? hits[0].stages : null;
  }
}

/** 1件の応答時間を工程に分ける。どこにも入らない残りは「前のコメント待ち」か「通信など」になる */
function splitSteps({ totalMs, synthMs, serverMs = 0, pauseMs = 0, playMs = 0, stages = null }) {
  const steps = {};
  let rest = Math.max(0, totalMs - synthMs);
  const take = (key, ms) => {
    const value = Math.min(rest, Math.max(0, ms));
    rest -= value;
    steps[key] = value;
  };
  take('play', playMs);
  take('server', serverMs);
  take('pause', pauseMs);
  steps.queue = rest;

  if (stages) {
    const sum = Object.values(stages).reduce((a, b) => a + b, 0);
    const scale = sum > synthMs ? synthMs / sum : 1; // 丸めの誤差で合計を超えないようにする
    for (const [key, ms] of Object.entries(stages)) steps[key] = ms * scale;
    steps.other = Math.max(0, synthMs - sum);
  } else {
    steps.synth = synthMs;
  }
  return Object.fromEntries(Object.keys(STEPS).filter((k) => steps[k] >= 0.5).map((k) => [k, Math.round(steps[k])]));
}

/** いちばん時間のかかった工程 */
function mainStep(steps) {
  const [key] = Object.entries(steps).sort((a, b) => b[1] - a[1])[0] || [''];
  return key;
}

/** 工程ごとの、次に試せること。設定を変えても縮まない場合は、その理由を返す */
function adviceFor(key, { device = '', codecDevice = '', backend = '', fastModel = true, autoSpeed = true } = {}) {
  const gpuBusy = 'ゲームや配信で GPU が混んでいると長くなります。';
  const slowDevice = device === 'cpu'
    ? '合成に CPU を使っています。対応する GPU があれば、「省負荷・GPU」タブで切り替えると短くなります。'
    : device === 'igpu'
      ? '内蔵 GPU を使っています。対応する NVIDIA GPU があれば、切り替えると短くなります。'
      : '';
  switch (key) {
    case 'server': return 'サーバーの起動が終わるのを待っていました。起動直後だけに起こります。';
    case 'pause': return '一時停止していた時間です。';
    case 'queue': return autoSpeed
      ? '前のコメントを読み終えるのを待っています。「最大読み上げ文字数」を小さくすると短くなります。'
      : '前のコメントを読み終えるのを待っています。「待ちが増えたら、話速を自動で上げる」を ON にすると短くなります。';
    case 'reference': return '声を読み込んでいます。初めて使う声では長くなり、2回目からは短くなります。';
    case 'sample': return fastModel
      ? slowDevice || gpuBusy
      : `ステップ数の多いモデルを使っています。「v5 Small MF」などの4ステップのモデルにすると短くなります。${slowDevice}`;
    case 'decode':
    case 'watermark': return device === 'dgpu' && codecDevice === 'cpu'
      ? 'デコーダーと電子透かしを CPU で処理しています。VRAM に余裕があれば、「デコーダー実行デバイス」を「NVIDIA GPU」にすると短くなります。'
      : slowDevice || gpuBusy;
    case 'duration': return slowDevice || gpuBusy;
    case 'synth': return slowDevice || (backend === 'speech-cpp'
      ? 'speech.cpp では、合成の内訳を取得できません。'
      : gpuBusy);
    case 'play': return 'Windows が音を出し始めるまでの時間です。Bluetooth などの再生機器では長くなることがあります。';
    default: return 'サーバーとの通信や、音声データの変換にかかった時間です。PC 全体の負荷が高いと長くなります。';
  }
}

function summarizeGroup(entries, context) {
  if (entries.length === 0) return null;
  const total = entries.reduce((a, e) => a + e.totalMs, 0);
  const steps = {};
  for (const key of Object.keys(STEPS)) {
    const sum = entries.reduce((a, e) => a + (e.steps[key] || 0), 0);
    if (sum > 0) steps[key] = Math.round(sum / entries.length);
  }
  const main = mainStep(steps);
  return {
    count: entries.length,
    avgTotalMs: Math.round(total / entries.length),
    maxTotalMs: Math.max(...entries.map((e) => e.totalMs)),
    steps,
    main,
    mainLabel: STEPS[main] || '',
    mainShare: total > 0 ? Math.min(100, Math.round(((steps[main] || 0) * entries.length * 100) / total)) : 0,
    advice: main ? adviceFor(main, context) : '',
  };
}

/**
 * 記録をまとめて、どこに時間がかかっているかを調べる。
 * 待ちがなかったコメントと、順番待ちをしたコメントでは原因が違うため、分けて扱う
 * @param {Array<{ totalMs: number, queued: boolean, withinTarget: boolean, steps: Object }>} entries
 */
function analyzeLatency(entries, context = {}) {
  return {
    initial: summarizeGroup(entries.filter((e) => !e.queued), context),
    queued: summarizeGroup(entries.filter((e) => e.queued), context),
    over: summarizeGroup(entries.filter((e) => !e.queued && !e.withinTarget), context),
  };
}

const formatSteps = (steps) => Object.entries(steps).map(([k, ms]) => `${STEPS[k]} ${ms}ms`).join(' / ');

/** 診断ログ用の文章。コメントの本文は含めない */
function formatLatencyReport({ targetMs, analysis, entries }) {
  if (entries.length === 0) return 'まだ記録がありません。';
  const lines = [];
  for (const [key, title] of [
    ['initial', '待ちがなかったコメント'],
    ['over', `そのうち、目標の ${targetMs}ms を超えたもの`],
    ['queued', '順番待ちをしたコメント'],
  ]) {
    const g = analysis[key];
    if (!g) {
      lines.push(`${title}: なし`);
      continue;
    }
    lines.push(
      `${title}: ${g.count}件 平均 ${g.avgTotalMs}ms 最大 ${g.maxTotalMs}ms`,
      `  いちばん長い工程: ${g.mainLabel}（${g.mainShare}%） ${g.advice}`,
      `  平均の内訳: ${formatSteps(g.steps)}`,
    );
  }
  lines.push('', '1件ごとの内訳（古い順）');
  for (const e of entries) {
    lines.push(`${e.at} ${e.totalMs}ms ${e.queued ? '[順番待ち] ' : e.withinTarget ? '' : '[超過] '}${e.chars}文字 ${formatSteps(e.steps)}`);
  }
  return lines.join('\n');
}

module.exports = { STEPS, StageCollector, splitSteps, mainStep, analyzeLatency, formatLatencyReport };
