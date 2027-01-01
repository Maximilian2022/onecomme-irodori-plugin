'use strict';

// コメントの種類。特定の人の指定を最優先し、その次はこの順で最初に当てはまったものを使う
const VOICE_RULE_KINDS = ['gift', 'owner', 'moderator', 'member'];

const MAX_USER_RULES = 200;
const MAX_RECENT_COMMENTERS = 50;

const text = (value, max = 200) => String(value ?? '').trim().slice(0, max);

function normalizeEntry(raw) {
  const entry = raw && typeof raw === 'object' ? raw : {};
  return { voice: text(entry.voice), style: text(entry.style, 40) };
}

/**
 * 声の使い分けの設定を整える。voice / style が空の項目は「通常と同じ」を表す
 */
function normalizeVoiceRules(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rules = {};
  for (const kind of VOICE_RULE_KINDS) rules[kind] = normalizeEntry(src[kind]);

  const seen = new Set();
  rules.users = [];
  for (const user of Array.isArray(src.users) ? src.users : []) {
    const service = text(user && user.service, 40);
    const userId = text(user && user.userId);
    const key = `${service}\n${userId}`;
    if (!userId || seen.has(key) || rules.users.length >= MAX_USER_RULES) continue;
    seen.add(key);
    rules.users.push({ service, userId, name: text(user.name, 100) || userId, ...normalizeEntry(user) });
  }
  return rules;
}

/** 使い分けで選ばれている声（重複なし） */
function ruleVoices(rules) {
  if (!rules) return [];
  const entries = [...VOICE_RULE_KINDS.map((kind) => rules[kind]), ...rules.users];
  return [...new Set(entries.map((e) => e.voice).filter(Boolean))];
}

/** わんコメのコメントが、どの種類に当てはまるか（複数ありうる） */
function commentKinds(comment) {
  const d = (comment && comment.data) || {};
  const on = (v) => v === true || v === 1 || v === '1';
  return VOICE_RULE_KINDS.filter((kind) => ({
    gift: on(d.hasGift),
    owner: on(d.isOwner),
    moderator: on(d.isModerator) || on(d.mod),
    member: on(d.isMember) || on(d.isSubscriber) || on(d.subscriber),
  })[kind]);
}

/**
 * コメントに合わせた声と話し方を、合成時の上書き項目として返す
 * @param {Object|null} comment わんコメから渡されるコメント
 * @param {Object} cfg
 * @param {Array<{ id: string }>} voices 登録済みの声（削除された声の指定は無視する）
 * @param {Array<Object>} styles
 */
function resolveVoiceOverrides(comment, cfg, voices, styles) {
  const rules = cfg.voiceRules;
  if (!rules || !comment || !comment.data) return {};
  const userId = String(comment.data.userId ?? '');
  const candidates = [
    userId && rules.users.find((u) => u.userId === userId && (!u.service || u.service === comment.service)),
    ...commentKinds(comment).map((kind) => rules[kind]),
  ].filter(Boolean);

  // 声と話し方は別々に決める（人には声だけ、ギフトには話し方だけ、といった組み合わせができる）
  const overrides = {};
  const voice = candidates.map((c) => c.voice).find((id) => id && voices.some((v) => v.id === id));
  if (voice) overrides.voice = voice;
  const style = candidates.map((c) => styles.find((s) => s.id === c.style)).find(Boolean);
  if (style) {
    overrides.inlineTag = style.inlineTag;
    overrides.styleCaption = style.styleCaption;
  }
  return overrides;
}

/**
 * 最近コメントした人の一覧。設定画面で「特定の人」を選ぶために、メモリ上だけで持つ
 */
class RecentCommenters {
  constructor() {
    this.items = new Map();
  }

  add(comment) {
    const d = comment && comment.data;
    const userId = text(d && d.userId);
    if (!userId || d.isAnonymous) return;
    const service = text(comment.service, 40);
    const key = `${service}\n${userId}`;
    this.items.delete(key);
    this.items.set(key, { service, userId, name: text(d.displayName || d.name, 100) || userId });
    if (this.items.size > MAX_RECENT_COMMENTERS) this.items.delete(this.items.keys().next().value);
  }

  list() {
    return [...this.items.values()].reverse();
  }
}

module.exports = { normalizeVoiceRules, ruleVoices, resolveVoiceOverrides, RecentCommenters };
