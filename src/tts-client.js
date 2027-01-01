'use strict';

const fs = require('fs');
const path = require('path');
const { sanitizeVoiceId, ensureDir, safeUnlink } = require('./utils');
const { isFixedStepModel } = require('./config');

// Irodori-TTS-Server がスキャン可能な拡張子一覧
const SUPPORTED_VOICE_EXTS = new Set([
  '.wav', '.flac', '.mp3', '.m4a', '.ogg', '.opus', '.aac', '.webm',
  '.pt', '.pth', '.safetensors',
]);

// MIMEタイプ簡易マップ
const AUDIO_MIME_TYPES = {
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
};

const graphemeSegmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' });

/**
 * 読み上げテキストを配信向けに前処理する
 */
function preprocessText(rawText, cfg) {
  let text = String(rawText || '').replace(/\r?\n/g, ' ').trim();
  if (!text) return '';

  const withoutUrls = text.replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim();
  if (cfg.skipEmptyOrUrlOnly) {
    text = withoutUrls;
    if (!text || /^[\s\p{P}\p{S}]+$/u.test(text)) {
      return '';
    }
  } else {
    text = withoutUrls || text;
  }

  const maxLen = Math.max(10, Number(cfg.maxTextLength) || 80);
  if (text.length > maxLen) {
    // 絵文字や結合文字の途中で切らないよう、見た目の1文字単位で数える
    const chars = Array.from(graphemeSegmenter.segment(text), (x) => x.segment);
    if (chars.length > maxLen) text = `${chars.slice(0, maxLen).join('')}、以下略`;
  }
  return text;
}

// これ以下の長さは分けなくても十分速い / 最初の区切りは短く / 続きは不自然に刻まない
const SPLIT_TOTAL_MIN = 13;
const SPLIT_FIRST_MIN = 4;
const SPLIT_REST_MIN = 18;

// 句読点のない区切りがこれ以上長ければ、文節の切れ目でも分ける
const PHRASE_FIRST_LIMIT = 24;
const PHRASE_REST_LIMIT = 40;
const PHRASE_FIRST_MIN = 10;
const PHRASE_TAIL_MIN = 8;
const PHRASE_CLAUSE_MAX = 32;
// 「〜ので」「〜ました」などの文の切れ目を優先し、近くになければ助詞のあとで切る。
// 後ろが漢字・カタカナの所に限り、「楽しみ方」「お願い」「〜ですね」の途中では切らない
const CLAUSE_BREAK = /(?:けど|ので|たら|です|ます|ました)$/;
const CLAUSE_NEXT = /^[^ねよかなわしすもはのらがけぞとっーw\p{P}\p{S}\p{N}\s]/u;
const PHRASE_BREAK = /(?:[をはがにでともて]|から|なら|した)$/;
const PHRASE_NEXT = /^[\p{sc=Han}\p{sc=Kana}]/u;
const wordSegmenter = new Intl.Segmenter('ja', { granularity: 'word' });

const spokenLength = (s) => (s.match(/[\p{L}\p{N}]/gu) || []).length;

/** 長い区切りを文節の切れ目で分ける。切れ目がなければ1要素のまま返す */
function splitAtPhrases(text, isFirst) {
  const parts = [];
  let rest = text;
  while (spokenLength(rest) >= (isFirst && parts.length === 0 ? PHRASE_FIRST_LIMIT : PHRASE_REST_LIMIT)) {
    const min = isFirst && parts.length === 0 ? PHRASE_FIRST_MIN : SPLIT_REST_MIN;
    const places = Array.from(wordSegmenter.segment(rest), (x) => [rest.slice(0, x.index), rest.slice(x.index)])
      .filter(([head, tail]) => spokenLength(head) >= min && spokenLength(tail) >= PHRASE_TAIL_MIN);
    const place = places.find(([head, tail]) => spokenLength(head) <= PHRASE_CLAUSE_MAX
      && (CLAUSE_BREAK.test(head) ? CLAUSE_NEXT.test(tail) : /て$/.test(head) && PHRASE_NEXT.test(tail)))
      || places.find(([head, tail]) => PHRASE_BREAK.test(head) && PHRASE_NEXT.test(tail));
    if (!place) break;
    parts.push(place[0]);
    rest = place[1];
  }
  return [...parts, rest];
}

/**
 * できた部分から再生を始められるよう、前処理済みの文を句読点で区切る。
 * 句読点のない長い部分は、文節の切れ目で区切る。
 * 区切れない文・タグ付きの文は1要素のまま返す
 * @param {string} text
 * @returns {string[]}
 */
function splitForPlayback(text) {
  if (/[[<]/.test(text) || spokenLength(text) < SPLIT_TOTAL_MIN) return [text];

  // 空白は日本語の直後にあるものだけを区切りとみなす（英文を単語で切らない）
  const pieces = text.match(/.+?(?:[。！？!?…、♪]+[」』）)]*|(?<=[\p{sc=Hira}\p{sc=Kana}\p{sc=Han}ー])\s+|$)/gsu) || [text];
  const parts = [];
  let current = '';
  for (const piece of pieces) {
    current += piece;
    if (spokenLength(current) >= (parts.length === 0 ? SPLIT_FIRST_MIN : SPLIT_REST_MIN)) {
      parts.push(current);
      current = '';
    }
  }
  if (current) {
    if (parts.length > 0 && spokenLength(current) < SPLIT_FIRST_MIN) parts[parts.length - 1] += current;
    else parts.push(current);
  }
  return parts.flatMap((p, i) => splitAtPhrases(p, i === 0)).map((p) => p.trim()).filter(Boolean);
}

/**
 * Irodori-TTS-Server / speech.cpp 共通APIクライアント兼 voices/ 管理
 */
class TtsClient {
  constructor({ voicesDir, logger }) {
    this.voicesDir = voicesDir;
    this.logger = logger;
    ensureDir(voicesDir);
    this.onServerError = null; // ServerManager が設定する。true を返すと再試行できる
  }

  listVoices() {
    ensureDir(this.voicesDir);
    const items = [];
    for (const entry of fs.readdirSync(this.voicesDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!SUPPORTED_VOICE_EXTS.has(ext)) continue;
      const fullPath = path.join(this.voicesDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        const id = path.basename(entry.name, path.extname(entry.name));
        items.push({
          id,
          filename: entry.name,
          ext,
          size: stat.size,
          mtime: stat.mtime.toISOString(),
          playable: Boolean(AUDIO_MIME_TYPES[ext]),
        });
      } catch {
        // スキップ
      }
    }
    items.sort((a, b) => b.mtime.localeCompare(a.mtime));
    return items;
  }

  findVoiceFile(voiceId) {
    const safeId = sanitizeVoiceId(voiceId);
    const voices = this.listVoices();
    const hit = voices.find((v) => v.id === voiceId || v.id === safeId);
    if (!hit) return null;
    const fullPath = path.join(this.voicesDir, hit.filename);
    if (!fullPath.startsWith(path.resolve(this.voicesDir))) return null;
    return {
      ...hit,
      fullPath,
      mimeType: AUDIO_MIME_TYPES[hit.ext] || 'application/octet-stream',
    };
  }

  saveVoiceFile(rawName, buffer, rawExt = '.wav') {
    ensureDir(this.voicesDir);
    const voiceId = sanitizeVoiceId(rawName);
    let ext = String(rawExt || '.wav').toLowerCase();
    if (!ext.startsWith('.')) ext = `.${ext}`;
    if (!SUPPORTED_VOICE_EXTS.has(ext)) {
      throw new Error(`未対応のファイル形式です: ${ext}`);
    }
    for (const existing of this.listVoices()) {
      if (existing.id === voiceId) {
        safeUnlink(path.join(this.voicesDir, existing.filename));
      }
    }
    const filename = `${voiceId}${ext}`;
    const fullPath = path.join(this.voicesDir, filename);
    fs.writeFileSync(fullPath, buffer);
    return {
      id: voiceId,
      filename,
      ext,
      size: buffer.length,
    };
  }

  deleteVoiceFile(voiceId) {
    const target = this.findVoiceFile(voiceId);
    if (!target) return false;
    safeUnlink(target.fullPath);
    return true;
  }

  resolveVoiceId(preferredVoice, activeBackend = 'irodori-server') {
    // speech.cpp に登録できる参照音声は WAV のみ（server-manager の prepareSpeechVoiceArgs と同じ条件）
    const voices = this.listVoices().filter((v) => activeBackend !== 'speech-cpp' || v.ext === '.wav');
    const wanted = String(preferredVoice || '').trim();
    if (wanted === 'none') return 'none';
    if (wanted && voices.some((v) => v.id === wanted)) return wanted;
    if (voices.length > 0) return voices[0].id;
    return 'none';
  }

  /**
   * バックエンド別の `/v1/audio/speech` JSONペイロードを構築する
   * ※ speech.cpp は未知のフィールドを400で拒否するため、irodori オブジェクトを絶対に付与しない
   * @param {string} text
   * @param {Object} cfg
   * @param {Object} [overrides]
   * @param {'irodori-server'|'speech-cpp'} [activeBackend]
   */
  buildSpeechPayload(text, cfg, overrides = {}, activeBackend = 'irodori-server') {
    const cleanText = overrides.skipPreprocess
      ? String(text || '').trim()
      : preprocessText(text, cfg);
    if (!cleanText) return null;

    const inlineTag = overrides.inlineTag !== undefined
      ? String(overrides.inlineTag || '').trim()
      : String(cfg.inlineTag || '').trim();
    const input = inlineTag && !cleanText.startsWith('[')
      ? `${inlineTag}${cleanText}`
      : cleanText;

    const voice = this.resolveVoiceId(
      overrides.voice !== undefined ? overrides.voice : cfg.voice,
      activeBackend
    );
    const speed = Math.min(4.0, Math.max(0.25, Number(overrides.speed !== undefined ? overrides.speed : cfg.speed) || 1.0));
    const responseFormat = overrides.responseFormat || 'wav';
    const seedEnabled = overrides.seedEnabled !== undefined ? overrides.seedEnabled : cfg.seedEnabled;
    const seedVal = Number(overrides.seed !== undefined ? overrides.seed : cfg.seed);
    const numSteps = Number(overrides.numSteps !== undefined ? overrides.numSteps : cfg.numSteps);
    const styleCaption = overrides.styleCaption !== undefined
      ? String(overrides.styleCaption || '').trim()
      : String(cfg.styleCaption || '').trim();

    // speech.cpp 互換フラットペイロード
    if (activeBackend === 'speech-cpp') {
      const payload = {
        input,
        voice,
        response_format: responseFormat === 'pcm' ? 'pcm' : 'wav',
        speed,
      };
      if (styleCaption) {
        payload.instructions = styleCaption;
      }
      if (seedEnabled && Number.isInteger(seedVal) && seedVal >= 0) {
        payload.seed = seedVal;
      }
      // PDD 蒸留モデルはステップ数が固定で、steps を送ると拒否される
      if (Number.isInteger(numSteps) && numSteps > 0 && !isFixedStepModel(cfg.server?.speechModel)) {
        payload.steps = numSteps;
      }
      return payload;
    }

    // Irodori-TTS-Server / OpenAI互換プロキシ標準ペイロード
    const irodori = {
      chunking_enabled: Boolean(
        overrides.chunkingEnabled !== undefined ? overrides.chunkingEnabled : cfg.chunkingEnabled
      ),
    };
    if (seedEnabled && Number.isInteger(seedVal) && seedVal >= 0) {
      irodori.seed = seedVal;
    }
    if (Number.isInteger(numSteps) && numSteps > 0) {
      irodori.num_steps = numSteps;
    }
    if (styleCaption) {
      irodori.style_caption = styleCaption;
    }
    if (overrides.extraIrodori && typeof overrides.extraIrodori === 'object') {
      Object.assign(irodori, overrides.extraIrodori);
    }

    return {
      model: 'irodori-tts',
      input,
      voice,
      response_format: responseFormat,
      speed,
      irodori,
    };
  }

  /**
   * 音声合成APIを呼び出してWAVバイナリと合成所要時間(synthMs)を返す
   */
  async synthesize(text, cfg, overrides = {}, activeBackend = 'irodori-server', baseUrlOverride = null) {
    const payload = this.buildSpeechPayload(text, cfg, overrides, activeBackend);
    if (!payload) {
      return null;
    }

    const baseUrl = (baseUrlOverride || `http://${cfg.ttsHost || '127.0.0.1'}:${cfg.ttsPort || 18088}`).replace(/\/+$/, '');
    const timeoutMs = Number(overrides.timeoutMs) || 60000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const t0 = Date.now();

    try {
      const res = await fetch(`${baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const err = new Error(`TTSサーバー応答エラー (${res.status}): ${errBody.slice(0, 300)}`);
        err.retryable = Boolean(this.onServerError && this.onServerError(errBody));
        throw err;
      }
      const arrayBuf = await res.arrayBuffer();
      const synthMs = Date.now() - t0;
      return {
        buffer: Buffer.from(arrayBuf),
        contentType: res.headers.get('content-type') || 'audio/wav',
        synthMs,
        payload,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = {
  TtsClient,
  preprocessText,
  splitForPlayback,
  SUPPORTED_VOICE_EXTS,
  AUDIO_MIME_TYPES,
};
