'use strict';

let currentStatus = null;
let currentConfig = null;
let stylePresets = [];
let toastTimer = null;
let ytPollTimer = null;
let ytElapsedTimer = null;
let ytStartTimeMs = 0;
let wsl3PollTimer = null;
let wsl3ElapsedTimer = null;
let wsl3StartTimeMs = 0;
let bootElapsedTimer = null;
let bootStartMs = null;

// マイク録音状態
let recStream = null;
let recContext = null;
let recProcessor = null;
let recChunks = [];
let recSampleRate = 48000;
let recStartMs = 0;
let recTimerId = null;

const $ = (id) => document.getElementById(id);

function showToast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
}

function formatElapsed(startMs) {
  if (!startMs) return '00:00';
  const sec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
}

function switchTab(tabName) {
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

document.querySelectorAll('[data-copy]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const target = $(btn.dataset.copy);
    if (!target) return;
    try {
      await navigator.clipboard.writeText(target.textContent.trim());
      showToast('コピーしました');
    } catch {
      showToast('コピーに失敗しました');
    }
  });
});

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 起動・モデル読込・ウォームアップ進捗パネル更新
function updateBootProgress(srv) {
  const panel = $('boot-progress-panel');
  const active = srv.state === 'starting' || srv.bootPhase === 'warming_up';
  if (!active) {
    panel.classList.add('hidden');
    clearInterval(bootElapsedTimer);
    bootElapsedTimer = null;
    bootStartMs = null;
    return;
  }

  panel.classList.remove('hidden');
  if (!bootStartMs) {
    bootStartMs = srv.startedAt ? new Date(srv.startedAt).getTime() : Date.now();
  }
  const phaseMap = {
    starting: 'TTS サーバーを起動しています...',
    downloading: '初回モデルをダウンロードしています（しばらくお待ちください）...',
    loading: 'モデルをメモリ / GPU へ読み込んでいます...',
    warming_up: 'ウォームアップ推論中（1通目から1秒以内にする準備）...',
  };
  $('boot-phase-text').textContent = phaseMap[srv.bootPhase] || 'TTS サーバーを準備中...';
  $('boot-log-line').textContent = srv.lastLogLine || '';
  $('boot-elapsed-text').textContent = formatElapsed(bootStartMs);

  if (!bootElapsedTimer) {
    bootElapsedTimer = setInterval(() => {
      $('boot-elapsed-text').textContent = formatElapsed(bootStartMs);
    }, 500);
  }
}

async function fetchStatus(populateForm = false) {
  try {
    const data = await apiJson('/api/status');
    currentStatus = data;
    currentConfig = data.config;

    const srv = data.server || {};
    const badge = $('server-status-badge');
    badge.className = 'badge';
    if (srv.state === 'ready') {
      badge.classList.add('badge-ready');
      badge.textContent = srv.bootPhase === 'warming_up'
        ? 'ウォームアップ中...'
        : (srv.warmedUp ? '稼働中・準備OK' : '稼働中');
    } else if (srv.state === 'starting') {
      badge.classList.add('badge-starting');
      badge.textContent = '起動中・読込中...';
    } else if (srv.state === 'not_installed') {
      badge.classList.add('badge-error');
      badge.textContent = '未セットアップ';
    } else if (srv.state === 'error') {
      badge.classList.add('badge-error');
      badge.textContent = 'エラー';
    } else if (srv.state === 'stopping') {
      badge.classList.add('badge-starting');
      badge.textContent = '停止中...';
    } else {
      badge.classList.add('badge-neutral');
      badge.textContent = '停止中';
    }

    $('active-route-text').textContent =
      `バックエンド: ${srv.activeBackend || '-'} / デバイス: ${(srv.effectiveDevice || '-').toUpperCase()} / キュー待機: ${(data.queue && data.queue.pending) || 0}件`;

    const paused = Boolean(data.queue && data.queue.paused);
    $('btn-queue-toggle').textContent = paused ? '▶ 再開' : '⏸ 一時停止';
    $('btn-queue-toggle').classList.toggle('btn-primary', paused);

    updateBootProgress(srv);

    // 警告バナー（SACブロック / SAC ON案内 / 未セットアップ / フォールバック）
    const banner = $('banner-alert');
    const sacState = data.sac && data.sac.sac ? data.sac.sac.state : 'unknown';
    if (srv.sacBlocked) {
      banner.innerHTML = `<div class="banner-row"><span>🛡️ Windows の Smart App Control (SAC) によりブロックされました。WSL 3 モードへの切替をおすすめします。</span><button class="btn btn-sm btn-primary" id="btn-jump-wsl3">WSL 3 設定を開く</button></div>`;
      banner.classList.remove('hidden');
      $('btn-jump-wsl3')?.addEventListener('click', () => switchTab('performance'));
    } else if (sacState === 'on' && !['wsl3', 'docker'].includes(srv.activeBackend)) {
      banner.innerHTML = `<div class="banner-row"><span>🛡️ Windows の Smart App Control (SAC) が有効です。安定動作のため WSL 3 モード（SAC完全対応）をおすすめします。</span><button class="btn btn-sm btn-primary" id="btn-jump-wsl3">WSL 3 設定を開く</button></div>`;
      banner.classList.remove('hidden');
      $('btn-jump-wsl3')?.addEventListener('click', () => switchTab('performance'));
    } else if (srv.state === 'not_installed') {
      const reason = srv.activeBackend === 'docker' && srv.lastError
        ? srv.lastError
        : '推論ランタイムが未セットアップです。「WSL 3 自動セットアップ」または setup.bat を実行してください。';
      banner.innerHTML = `<div class="banner-row"><span>⚠ ${escapeHtml(reason)}</span><button class="btn btn-sm btn-primary" id="btn-jump-wsl3">セットアップを開く</button></div>`;
      banner.classList.remove('hidden');
      $('btn-jump-wsl3')?.addEventListener('click', () => switchTab('performance'));
    } else if (data.sac?.[srv.activeBackend]?.imageOutdated) {
      banner.innerHTML = '<div class="banner-row"><span>⬆ プラグインの更新に合わせて、コンテナイメージの作り直しが必要です。</span><button class="btn btn-sm btn-primary" id="btn-jump-wsl3">設定を開く</button></div>';
      banner.classList.remove('hidden');
      $('btn-jump-wsl3')?.addEventListener('click', () => switchTab('performance'));
    } else if (srv.fallbackUsed && srv.deviceReason) {
      banner.textContent = `ℹ ${srv.deviceReason}`;
      banner.classList.remove('hidden');
    } else if (srv.lastError) {
      banner.textContent = `⚠ ${srv.lastError}`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    const lat = data.latency || {};
    const latBadge = $('latency-badge');
    if (lat.last) {
      const ok = lat.last.queued || lat.last.withinTarget;
      latBadge.textContent = `応答: ${lat.last.totalMs}ms ${lat.last.queued ? '（順番待ち）' : (ok ? '✅' : '⚠')}`;
      latBadge.className = `badge ${ok ? 'badge-ready' : 'badge-starting'}`;
    } else {
      latBadge.textContent = `応答: -- ms (目標${lat.targetMs || 1000}ms以内)`;
      latBadge.className = 'badge badge-latency';
    }

    renderLatencyTable(lat);
    renderHardware(data.hardware);
    renderSacInfo(data.sac);
    renderDiagnostics(srv.install, srv, data.sac);

    renderUpdate(data.update);

    // 実行中の WSL 3 ビルドがあれば進捗UIを再アタッチ
    if (data.wsl3Setup && data.wsl3Setup.status === 'running' && !wsl3PollTimer) {
      attachWsl3Polling(data.wsl3Setup);
    }

    if (data.urls) {
      $('url-player').textContent = data.urls.player;
      $('url-openai').textContent = data.urls.openaiBase;
      $('url-queue-toggle').textContent = data.urls.queueToggle;
      $('url-queue-skip').textContent = data.urls.queueSkip;
      $('url-queue-clear').textContent = data.urls.queueClear;
    }

    if (populateForm) {
      stylePresets = (data.presets && data.presets.styles) || [];
      renderStylePresets();
      populateModelSelects(data.presets || {});
      applyConfigToForm(data.config);
      editedRules = structuredClone(data.config.voiceRules);
      renderVoiceRules();
    }
  } catch {
    $('server-status-badge').textContent = '切断';
    $('server-status-badge').className = 'badge badge-error';
  }
}

function renderSacInfo(sacInfo) {
  const container = $('sac-grid');
  if (!container) return;
  if (!sacInfo) {
    container.innerHTML = '<div class="hw-item muted">診断中...</div>';
    return;
  }
  const s = sacInfo.sac || {};
  const w = sacInfo.wsl3 || {};
  const sacClass = s.state === 'on' ? 'hw-warn' : 'hw-ok';
  const wslClass = w.available ? 'hw-ok' : 'hw-warn';
  const imgClass = w.imageBuilt && !w.imageOutdated ? 'hw-ok' : 'hw-warn';
  const imgState = !w.imageBuilt ? '未構築' : `${w.imageOutdated ? '更新が必要' : '構築済み'} (${escapeHtml(w.imageName)})`;
  const imgHint = !w.imageBuilt ? '下のボタンで自動セットアップ' : (w.imageOutdated ? '下のボタンで作り直してください' : 'すぐ起動できます');
  const d = sacInfo.docker || {};
  renderDockerOption(Boolean(d.installed));
  container.innerHTML = [
    `<div class="hw-item ${sacClass}"><strong>Smart App Control (SAC)</strong>${escapeHtml(s.label || '不明')}<br><span class="muted">${s.state === 'on' ? 'WSL 3 モード推奨' : '通常・WSL 3 両方利用可'}</span></div>`,
    `<div class="hw-item ${wslClass}"><strong>WSL 3 (wslc.exe)</strong>${w.available ? `利用可能 (${escapeHtml(w.version || 'OK')})` : '未導入'}<br><span class="muted">${w.available ? 'Docker不要でコンテナ起動可' : '「WSL 3 へアップデート」を実行'}</span></div>`,
    `<div class="hw-item ${imgClass}"><strong>WSL 3 コンテナイメージ</strong>${imgState}<br><span class="muted">${imgHint}</span></div>`,
    d.installed ? dockerCard(d) : '',
  ].join('');
}

/** Docker Desktop の状態。選んでいないときは問い合わせないため、導入済みかどうかだけを示す */
function dockerCard(d) {
  const [ok, text, hint] = !d.queried ? [true, '導入済み', '推論バックエンドで選べます']
    : !d.running ? [false, '停止中', 'サーバーの起動時に、自動で起動します']
      : !d.wsl2 ? [false, 'WSL 2 以外で動作中', 'Docker Desktop の設定で WSL 2 を選んでください']
        : !d.imageBuilt ? [false, 'イメージは未構築', '下のボタンで自動セットアップ']
          : d.imageOutdated ? [false, 'イメージの更新が必要', '下のボタンで作り直してください']
            : [true, 'イメージ構築済み', 'すぐ起動できます'];
  return `<div class="hw-item ${ok ? 'hw-ok' : 'hw-warn'}"><strong>Docker Desktop</strong>${text}${d.version ? ` (${escapeHtml(d.version)})` : ''}<br><span class="muted">${hint}</span></div>`;
}

/** Docker Desktop は、導入済みの PC でだけ選べるようにする */
function renderDockerOption(installed) {
  $('btn-docker-setup').classList.toggle('hidden', !installed);
  $('docker-hint').classList.toggle('hidden', !installed);
  const select = $('cfg-backend');
  select.querySelector('option[value="docker"]').hidden = !installed && select.value !== 'docker';
}

// 内訳の棒の区分。細かい工程は、押したときの詳細で示す
const STEP_GROUPS = [
  ['wait', '待ち', ['server', 'pause', 'queue']],
  ['prepare', '声の読み込み・長さの予測', ['reference', 'duration']],
  ['sample', '音声の生成', ['sample', 'synth']],
  ['decode', 'デコーダー', ['decode']],
  ['watermark', '電子透かし', ['watermark']],
  ['rest', '通信・再生の開始', ['other', 'play']],
];
let latencyKey = ''; // 変化がないときに描き直すと、開いた詳細が閉じてしまうため

function stepBar(steps, labels) {
  const text = Object.entries(steps).map(([k, ms]) => `${labels[k]} ${ms}ms`).join('\n');
  const parts = STEP_GROUPS.map(([id, , keys]) => [id, keys.reduce((a, k) => a + (steps[k] || 0), 0)])
    .filter(([, ms]) => ms > 0)
    .map(([id, ms]) => `<i class="step-${id}" style="flex-grow:${ms}"></i>`).join('');
  return `<span class="step-bar" role="img" title="${escapeHtml(text)}" aria-label="${escapeHtml(text)}">${parts}</span>`;
}

function stepList(steps, labels, total) {
  return `<ul class="step-list">${Object.entries(steps).map(([k, ms]) =>
    `<li><span>${escapeHtml(labels[k])}</span><span class="mono">${ms} ms（${total ? Math.round((ms * 100) / total) : 0}%）</span></li>`).join('')}</ul>`;
}

function latencyGroupHtml(title, group, labels, targetMs) {
  if (!group) return '';
  const fine = targetMs && group.avgTotalMs <= targetMs;
  return `<div class="latency-group">
    <div><strong>${title}</strong> <span class="muted small">${group.count}件・平均 ${group.avgTotalMs}ms・最大 ${group.maxTotalMs}ms</span></div>
    ${stepBar(group.steps, labels)}
    <p class="small">${fine ? '✅ 平均は目標の範囲内です。' : ''}いちばん長いのは<strong>「${escapeHtml(group.mainLabel)}」</strong>（全体の${group.mainShare}%）です。<span class="muted">${escapeHtml(group.advice)}</span></p>
  </div>`;
}

function renderLatencyTable(lat) {
  const summary = $('latency-summary-text');
  const tbody = $('latency-table-body');
  if (!lat || !lat.count) {
    latencyKey = '';
    summary.textContent = 'まだ計測データがありません（テスト読み上げで計測できます）';
    $('latency-analysis').innerHTML = '';
    $('latency-legend').innerHTML = '';
    tbody.innerHTML = '<tr><td colspan="5" class="muted">データなし</td></tr>';
    return;
  }
  const key = JSON.stringify([lat.targetMs, lat.recent, lat.analysis]);
  if (key === latencyKey) return;
  latencyKey = key;

  const labels = lat.stepLabels;
  const { initial, over, queued } = lat.analysis;
  summary.textContent = `直近${lat.count}件 / 待ちがないときの${lat.targetMs}ms以内達成率: ${lat.withinTargetRate ?? '--'}%`;
  $('latency-analysis').innerHTML = latencyGroupHtml('待ちがなかったコメント', initial, labels, lat.targetMs)
    + (over && over.count < initial.count ? latencyGroupHtml('そのうち、目標を超えたもの', over, labels, 0) : '')
    + latencyGroupHtml('順番待ちをしたコメント', queued, labels, 0);
  $('latency-legend').innerHTML = STEP_GROUPS.map(([id, label]) => `<span><i class="step-${id}"></i>${label}</span>`).join('');

  const opened = new Set([...tbody.querySelectorAll('details[open]')].map((d) => d.dataset.at));
  tbody.innerHTML = [...lat.recent].reverse().map((r) => {
    const judge = r.queued ? '順番待ち（対象外）' : r.withinTarget ? '✅ 目標内' : `⚠ 超過（${escapeHtml(r.mainLabel)}）`;
    return `<tr>
      <td class="mono">${new Date(r.at).toLocaleTimeString('ja-JP')}</td>
      <td>${escapeHtml(r.text)}</td>
      <td class="mono"><strong>${r.totalMs} ms</strong></td>
      <td><details data-at="${escapeHtml(r.at)}"${opened.has(r.at) ? ' open' : ''}><summary>${stepBar(r.steps, labels)}</summary>${stepList(r.steps, labels, r.totalMs)}</details></td>
      <td>${judge}</td>
    </tr>`;
  }).join('');
}

function renderHardware(hw) {
  const container = $('hw-list');
  if (!hw) {
    container.innerHTML = '<div class="hw-item muted">検出中...</div>';
    return;
  }
  const cards = [];
  if (hw.dgpus && hw.dgpus.length > 0) {
    for (const g of hw.dgpus) {
      cards.push(`<div class="hw-item hw-ok"><strong>dGPU（専用GPU）</strong>${escapeHtml(g.name)}<br><span class="muted">CUDA / Vulkan / WSL3 GPU 対応</span></div>`);
    }
  } else {
    cards.push('<div class="hw-item"><strong>dGPU（専用GPU）</strong><span class="muted">未検出</span></div>');
  }
  if (hw.igpus && hw.igpus.length > 0) {
    for (const g of hw.igpus) {
      cards.push(`<div class="hw-item hw-ok"><strong>iGPU（内蔵GPU）</strong>${escapeHtml(g.name)}<br><span class="muted">WSL 3（Intel）/ speech.cpp Vulkan 対応</span></div>`);
    }
  } else {
    cards.push('<div class="hw-item"><strong>iGPU（内蔵GPU）</strong><span class="muted">未検出</span></div>');
  }
  container.innerHTML = cards.join('');

  if (hw.dgpus && hw.dgpus[0]) {
    $('desc-dgpu').textContent = hw.cudaSupported === false
      ? `検出: ${hw.dgpus[0].name}（CUDA版は非対応。SAC OFF なら speech.cpp (Vulkan)、ON なら CPU で動作）`
      : `検出: ${hw.dgpus[0].name}（最速・Fast-DecoderはCPUで省VRAM運用）`;
  }
  if (hw.igpus && hw.igpus[0]) {
    $('desc-igpu').textContent = `検出: ${hw.igpus[0].name}（ゲーム用dGPUを使いません。SAC有効時は WSL 3 の Intel iGPU 版で動作）`;
  }
  if (hw.recommended && hw.recommended.message) {
    $('hw-recommend').textContent = `💡 おすすめ: ${hw.recommended.message}`;
  }
}

function renderDiagnostics(install, srv, sacInfo) {
  const grid = $('diag-grid');
  if (!install) return;
  const item = (title, ok, detail) =>
    `<div class="hw-item ${ok ? 'hw-ok' : 'hw-warn'}"><strong>${ok ? '✅' : '⚠'} ${title}</strong><span class="muted">${escapeHtml(detail)}</span></div>`;
  const sacLabel = sacInfo?.sac?.label || '不明';
  const containerBuilt = install.wsl3ImageBuilt || install.dockerImageBuilt;
  const sacSafe = sacInfo?.sac?.state !== 'on' || containerBuilt;
  grid.innerHTML = [
    item('Windows SAC 状態', sacSafe, `${sacLabel}${sacInfo?.sac?.state === 'on' ? '（WSL 3 利用推奨）' : ''}`),
    item('WSL 3 コンテナ', install.wsl3ImageBuilt, install.wsl3ImageBuilt ? 'イメージ構築済み（SAC完全対応）' : (install.wsl3Available ? 'wslc.exe OK / イメージ未構築' : 'WSL 3 未導入')),
    ...(install.dockerInstalled && sacInfo?.docker?.queried ? [item('Docker Desktop コンテナ', install.dockerImageBuilt, install.dockerImageBuilt ? 'イメージ構築済み' : 'イメージ未構築、または停止中')] : []),
    item('Irodori-TTS-Server', install.installed, install.installed ? '導入済み (Python venv OK)' : '未導入（WSL 3 または setup.bat）'),
    item('speech.cpp (Vulkan)', install.speechCppInstalled, install.speechCppInstalled ? '導入済み（iGPU/CPU高速利用可）' : '未導入（setup.bat を実行）'),
    item('YouTube抽出 & BGM除去', install.extractorVenvExists || containerBuilt, containerBuilt ? 'コンテナ内で実行可能' : (install.extractorVenvExists ? 'extractor-venv 導入済み' : '未導入')),
    item('実稼働ステータス', srv.state === 'ready', `backend=${srv.activeBackend || '-'}, device=${srv.effectiveDevice || '-'}, warmedUp=${Boolean(srv.warmedUp)}`),
  ].join('');
}

let modelPresets = [];
let codecPresets = [];

function populateModelSelects(presets) {
  modelPresets = presets.models || [];
  codecPresets = presets.codecs || [];
  $('cfg-codec-repo').innerHTML = codecPresets
    .map((m) => `<option value="${escapeHtml(m.codecRepo)}">${escapeHtml(m.label)}</option>`)
    .join('');
  $('cfg-hf-checkpoint').innerHTML = (presets.models || [])
    .map((m) => `<option value="${escapeHtml(m.hfCheckpoint)}">${escapeHtml(m.label)}</option>`)
    .join('');
  $('cfg-speech-model').innerHTML = (presets.speechModels || [])
    .map((m) => `<option value="${escapeHtml(m.model)}">${escapeHtml(m.label)}</option>`)
    .join('');
}

// 一覧にない値（設定ファイルで指定したモデルなど）も、消さずに選択肢へ加える
function setSelectValue(id, value) {
  const el = $(id);
  if (![...el.options].some((o) => o.value === value)) el.add(new Option(`カスタム: ${value}`, value));
  el.value = value;
}

// 選んだモデルの説明を出し、使えない組み合わせを選べないようにする
function updateModelHints() {
  const device = document.querySelector('input[name="computeDevice"]:checked')?.value || 'auto';
  const standard = codecPresets.find((m) => m.id === 'standard')?.codecRepo;
  const noStandard = ['igpu', 'cpu'].includes(device) || $('cfg-codec-device').value === 'cpu';
  for (const option of $('cfg-codec-repo').options) {
    if (option.value === standard) option.disabled = noStandard;
  }
  if (noStandard && $('cfg-codec-repo').value === standard) {
    $('cfg-codec-repo').value = 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder';
  }
  $('desc-hf-checkpoint').textContent = modelPresets.find((m) => m.hfCheckpoint === $('cfg-hf-checkpoint').value)?.description || '';
  $('desc-codec-repo').textContent = codecPresets.find((m) => m.codecRepo === $('cfg-codec-repo').value)?.description || '';
}
document.querySelectorAll('input[name="computeDevice"], #cfg-hf-checkpoint, #cfg-codec-repo, #cfg-codec-device')
  .forEach((el) => el.addEventListener('change', updateModelHints));

function renderStylePresets() {
  const wrap = $('style-presets');
  wrap.innerHTML = stylePresets
    .map((p) => `<button type="button" class="chip" data-preset="${escapeHtml(p.id)}" title="${escapeHtml(p.description)}">${escapeHtml(p.label)}</button>`)
    .join('');
  wrap.querySelectorAll('.chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = stylePresets.find((x) => x.id === btn.dataset.preset);
      if (!p) return;
      wrap.querySelectorAll('.chip').forEach((c) => c.classList.remove('active'));
      btn.classList.add('active');
      if (p.id !== 'custom') {
        $('cfg-inline-tag').value = p.inlineTag || '';
        $('cfg-style-caption').value = p.styleCaption || '';
      }
      currentConfig.stylePreset = p.id;
    });
  });
}

function updateModeVisibility() {
  const mode = document.querySelector('input[name="integrationMode"]:checked')?.value || 'plugin';
  $('mode-plugin-box').classList.toggle('hidden', mode !== 'plugin');
  $('mode-openai-box').classList.toggle('hidden', mode !== 'openai_tts');
}

function applyConfigToForm(cfg) {
  if (!cfg) return;
  $('cfg-enabled').checked = Boolean(cfg.enabled);
  const modeEl = document.querySelector(`input[name="integrationMode"][value="${cfg.integrationMode}"]`);
  if (modeEl) modeEl.checked = true;
  const ptEl = document.querySelector(`input[name="playbackTarget"][value="${cfg.playbackTarget}"]`);
  if (ptEl) ptEl.checked = true;
  updateModeVisibility();

  $('cfg-style-caption').value = cfg.styleCaption || '';
  $('cfg-inline-tag').value = cfg.inlineTag || '';
  document.querySelectorAll('#style-presets .chip').forEach((c) => {
    c.classList.toggle('active', c.dataset.preset === cfg.stylePreset);
  });

  $('cfg-speed').value = cfg.speed;
  $('val-speed').textContent = `${Number(cfg.speed).toFixed(2)}x`;
  $('cfg-volume').value = cfg.volume;
  $('val-volume').textContent = `${Math.round(Number(cfg.volume) * 100)}%`;
  $('cfg-seed-enabled').checked = Boolean(cfg.seedEnabled);
  $('cfg-seed').value = cfg.seed;

  $('cfg-max-text-length').value = cfg.maxTextLength;
  $('cfg-max-queue-size').value = cfg.maxQueueSize;
  $('cfg-latency-target').value = cfg.latencyTargetMs || 1000;
  $('cfg-auto-speed').checked = cfg.autoSpeed !== false;
  $('cfg-auto-speed-start').value = cfg.autoSpeedStart;
  $('cfg-auto-speed-max').value = cfg.autoSpeedMax;
  $('cfg-skip-url').checked = Boolean(cfg.skipEmptyOrUrlOnly);
  $('cfg-auto-start').checked = Boolean(cfg.autoStartServer);
  $('cfg-open-ui').checked = Boolean(cfg.openUiOnStart);
  $('cfg-warmup').checked = cfg.warmupOnStart !== false;
  $('cfg-check-updates').checked = cfg.checkUpdates !== false;
  $('cfg-auto-update').checked = Boolean(cfg.autoUpdate);
  $('cfg-auto-update').disabled = cfg.checkUpdates === false;
  $('cfg-fallback').checked = Boolean(cfg.fallbackToOneComme);
  $('cfg-split-playback').checked = cfg.splitPlayback !== false;

  const s = cfg.server || {};
  const devEl = document.querySelector(`input[name="computeDevice"][value="${s.computeDevice || 'auto'}"]`);
  if (devEl) devEl.checked = true;

  $('cfg-backend').value = s.backend || 'auto';
  $('cfg-preferred-device').value = s.preferredDeviceName || '';
  setSelectValue('cfg-hf-checkpoint', s.hfCheckpoint || 'Aratako/Irodori-TTS-v5-Small-MF');
  $('cfg-speech-model').value = s.speechModel || 'irodori-tts-v5-mf';
  setSelectValue('cfg-codec-repo', s.codecRepo || 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder');
  $('cfg-num-steps').value = cfg.numSteps || 0;
  $('cfg-codec-device').value = s.codecDevice || 'auto';
  $('cfg-model-precision').value = s.modelPrecision || 'bf16';
  $('cfg-empty-cache').value = s.emptyCacheInterval ?? 5;
  $('cfg-sdpa-cudnn-off').checked = s.sdpaCudnn !== '1';
  $('cfg-preload').checked = s.preload !== false;
  updateModelHints();
}

$('cfg-speed').addEventListener('input', (e) => {
  $('val-speed').textContent = `${Number(e.target.value).toFixed(2)}x`;
});
$('cfg-volume').addEventListener('input', (e) => {
  $('val-volume').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
});
document.querySelectorAll('input[name="integrationMode"]').forEach((r) => r.addEventListener('change', updateModeVisibility));

// WSL 3 自動セットアップ & 進捗バー
function setSetupButtonsDisabled(disabled) {
  $('btn-wsl3-setup').disabled = disabled;
  $('btn-docker-setup').disabled = disabled;
}

function attachWsl3Polling(job) {
  wsl3StartTimeMs = job.startedAt ? new Date(job.startedAt).getTime() : Date.now();
  setSetupButtonsDisabled(true);
  $('wsl3-progress-wrap').classList.remove('hidden');
  $('wsl3-spinner').classList.remove('hidden');
  $('wsl3-progress-fill').classList.add('animated');
  $('wsl3-progress-fill').style.width = `${job.percent || 10}%`;
  $('wsl3-progress-pct').textContent = `${job.percent || 10}%`;
  $('wsl3-progress-text').textContent = job.message || 'ビルド中...';
  $('wsl3-elapsed').textContent = formatElapsed(wsl3StartTimeMs);

  clearInterval(wsl3ElapsedTimer);
  wsl3ElapsedTimer = setInterval(() => {
    $('wsl3-elapsed').textContent = formatElapsed(wsl3StartTimeMs);
  }, 500);

  clearInterval(wsl3PollTimer);
  wsl3PollTimer = setInterval(async () => {
    try {
      const res = await apiJson(`/api/wsl3/setup/${encodeURIComponent(job.id)}`);
      const cur = res.job;
      $('wsl3-progress-fill').style.width = `${cur.percent || 10}%`;
      $('wsl3-progress-pct').textContent = `${cur.percent || 10}%`;
      $('wsl3-progress-text').textContent = cur.message || '';
      const logBox = $('wsl3-log-box');
      logBox.textContent = (cur.logs || []).join('\n');
      logBox.scrollTop = logBox.scrollHeight;

      if (cur.status === 'completed') {
        clearInterval(wsl3PollTimer);
        wsl3PollTimer = null;
        clearInterval(wsl3ElapsedTimer);
        $('wsl3-spinner').classList.add('hidden');
        $('wsl3-progress-fill').classList.remove('animated');
        setSetupButtonsDisabled(false);
        showToast(cur.message);
        fetchStatus(true);
      } else if (cur.status === 'error') {
        clearInterval(wsl3PollTimer);
        wsl3PollTimer = null;
        clearInterval(wsl3ElapsedTimer);
        $('wsl3-spinner').classList.add('hidden');
        $('wsl3-progress-fill').classList.remove('animated');
        setSetupButtonsDisabled(false);
        showToast(`セットアップエラー: ${cur.error}`);
      }
    } catch {
      clearInterval(wsl3PollTimer);
      wsl3PollTimer = null;
      clearInterval(wsl3ElapsedTimer);
      setSetupButtonsDisabled(false);
    }
  }, 1000);
}

// 更新とメンテナンス
let reloadingPlugin = false; // 更新後の読み直しを待っている間は、表示を書き換えない

function renderUpdate(u) {
  if (!u || reloadingPlugin) return;
  let text = `現在の版: ${u.current}`;
  if (u.restartRequired) text = `✅ ${u.installed} に入れ替えました。わんコメを再起動すると反映されます。`;
  else if (u.notice) text += ` / ${u.notice}`;
  else if (u.available) text += ` / 新しい版 ${u.latest} があります`;
  else if (u.error) text += ` / ${u.error}`;
  else if (u.latest) text += '（最新です）';
  $('update-state').textContent = text;
  $('update-notes').textContent = u.notes || '';
  $('update-notes-wrap').classList.toggle('hidden', !(u.available && u.notes));
  $('btn-update-apply').classList.toggle('hidden', !u.available || u.restartRequired);
  $('btn-update-rollback').classList.toggle('hidden', !u.previous);
  $('btn-update-rollback').textContent = `${u.previous} に戻す`;
  $('banner-update-text').textContent = u.restartRequired ? text : `⬆ 新しい版 ${u.latest} があります（現在 ${u.current}）`;
  $('btn-jump-update').classList.toggle('hidden', u.restartRequired);
  $('banner-update').classList.toggle('hidden', !u.available && !u.restartRequired);
}

/** プラグインの読み直しが終わるのを待ち、新しい版の画面を開き直す */
async function waitForReload(version) {
  reloadingPlugin = true;
  const text = `${version} を読み込んでいます。このままお待ちください...`;
  $('update-state').textContent = text;
  $('banner-update-text').textContent = text;
  $('banner-update').classList.remove('hidden');
  $('btn-jump-update').classList.add('hidden');
  $('btn-update-apply').classList.add('hidden');
  $('btn-update-rollback').classList.add('hidden');
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const { update } = await apiJson('/api/status');
      // 新しい版が起動したか、起動できずに前の版へ戻った
      if (update && !update.restartRequired) { location.reload(); return; }
    } catch {
      // 読み直しの間は接続できない
    }
  }
  reloadingPlugin = false;
  $('update-state').textContent = '読み込みを確認できませんでした。わんコメを再起動してください。';
  $('banner-update-text').textContent = $('update-state').textContent;
}

async function runUpdateAction(action, button, question) {
  if (question && !window.confirm(question)) return;
  button.disabled = true;
  try {
    const { update, reloading } = await apiJson(`/api/update/${action}`, { method: 'POST' });
    if (reloading) { await waitForReload(update.installed); return; }
    renderUpdate(update);
    showToast(update.restartRequired ? 'わんコメを再起動すると反映されます' : (update.error || (update.available ? `新しい版 ${update.latest} があります` : '最新版です')));
  } catch (err) {
    showToast(err.message);
  } finally {
    button.disabled = false;
  }
}

async function runRebuild(target, question) {
  if (!window.confirm(question)) return;
  try {
    const { job } = await apiJson(`/api/rebuild/${target}`, { method: 'POST' });
    switchTab('performance'); // 進捗バーとログはこのタブにある
    attachWsl3Polling(job);
  } catch (err) {
    showToast(err.message);
  }
}

$('btn-jump-update').addEventListener('click', () => switchTab('logs'));
$('btn-update-check').addEventListener('click', (e) => runUpdateAction('check', e.currentTarget));
$('btn-update-apply').addEventListener('click', (e) => runUpdateAction('apply', e.currentTarget, 'プラグインを更新しますか？\n声・設定・導入済みの環境は残ります。音声合成サーバーを起動し直すため、1分ほど読み上げが止まり、待機中のコメントは取り消されます。'));
$('btn-update-rollback').addEventListener('click', (e) => runUpdateAction('rollback', e.currentTarget, '1つ前の版に戻しますか？\n音声合成サーバーを起動し直すため、1分ほど読み上げが止まり、待機中のコメントは取り消されます。'));
$('cfg-check-updates').addEventListener('change', async (e) => {
  await apiJson('/api/config', { method: 'POST', body: JSON.stringify({ checkUpdates: e.target.checked }) });
  $('cfg-auto-update').disabled = !e.target.checked;
  showToast('設定を保存しました');
});
$('cfg-auto-update').addEventListener('change', async (e) => {
  await apiJson('/api/config', { method: 'POST', body: JSON.stringify({ autoUpdate: e.target.checked }) });
  showToast('設定を保存しました');
});
$('btn-rebuild-container').addEventListener('click', () => runRebuild('container', 'コンテナを最初から作り直しますか？\n数GBのダウンロードがあり、10分以上かかることがあります。最後のモデル準備の間だけ読み上げが止まり、終わると自動で再開します。'));
$('btn-rebuild-venv').addEventListener('click', () => runRebuild('venv', 'Python 環境を作り直しますか？\n数GBのダウンロードがあり、その間は読み上げが止まります。失敗したときは元の環境に戻します。'));

$('btn-refresh-sac').addEventListener('click', async () => {
  const info = await apiJson('/api/sac?refresh=1');
  renderSacInfo(info);
  showToast('コンテナ環境の状態を再診断しました');
});

async function startContainerSetup(target, label) {
  const button = $(target === 'docker' ? 'btn-docker-setup' : 'btn-wsl3-setup');
  button.disabled = true;
  if (target === 'docker') showToast('Docker Desktop を確認しています。停止中の場合は、起動を待ちます...');
  try {
    const res = await apiJson('/api/wsl3/setup', {
      method: 'POST',
      body: JSON.stringify({
        target,
        backendExtra: $('wsl3-build-backend').value,
        autoSwitch: true,
      }),
    });
    attachWsl3Polling(res.job);
    showToast(`${label} のイメージの作成を開始しました`);
  } catch (err) {
    button.disabled = false;
    showToast(err.message);
  }
}
$('btn-wsl3-setup').addEventListener('click', () => startContainerSetup('wsl3', 'WSL 3'));
$('btn-docker-setup').addEventListener('click', () => startContainerSetup('docker', 'Docker Desktop'));

$('btn-wsl3-update').addEventListener('click', async () => {
  const wrap = $('wsl3-update-progress');
  const startMs = Date.now();
  $('btn-wsl3-update').disabled = true;
  wrap.classList.remove('hidden');
  $('wsl3-update-text').textContent = 'WSL 3 を導入・更新しています。管理者の確認画面が出たら「はい」を選んでください...';
  $('wsl3-update-elapsed').textContent = '00:00';
  const timer = setInterval(() => {
    $('wsl3-update-elapsed').textContent = formatElapsed(startMs);
  }, 500);
  try {
    const res = await apiJson('/api/wsl3/update-wsl', { method: 'POST' });
    showToast(res.message || 'WSL アップデート完了');
    const info = await apiJson('/api/sac?refresh=1');
    renderSacInfo(info);
  } catch (err) {
    showToast(err.message);
  } finally {
    clearInterval(timer);
    wrap.classList.add('hidden');
    $('btn-wsl3-update').disabled = false;
  }
});

// ボイス一覧
async function fetchVoices() {
  const data = await apiJson('/api/voices');
  const list = $('voice-list');
  const voices = data.voices || [];
  voiceIds = voices.map((v) => v.id);
  renderVoiceRules();
  if (voices.length === 0) {
    list.innerHTML = '<div class="muted small">まだ声が登録されていません。下の「自分の声を登録する」から追加してください（未登録でもデフォルト声で動作します）。</div>';
    return;
  }
  list.innerHTML = voices.map((v) => {
    const selected = v.id === data.selected;
    const audioTag = v.playable
      ? `<audio controls preload="none" src="/api/voices/audio/${encodeURIComponent(v.id)}"></audio>`
      : '';
    return `<div class="voice-item ${selected ? 'selected' : ''}">
      <label>
        <input type="radio" name="selectedVoice" value="${escapeHtml(v.id)}" ${selected ? 'checked' : ''} />
        <span>${escapeHtml(v.id)}</span>
        <span class="muted small">${escapeHtml(v.ext)} / ${formatBytes(v.size)}</span>
      </label>
      <div class="voice-actions">
        ${audioTag}
        <button class="btn btn-sm btn-danger" data-del="${escapeHtml(v.id)}">削除</button>
      </div>
    </div>`;
  }).join('');

  list.querySelectorAll('input[name="selectedVoice"]').forEach((r) => {
    r.addEventListener('change', async () => {
      await apiJson('/api/config', { method: 'POST', body: JSON.stringify({ voice: r.value }) });
      showToast(`使用ボイスを「${r.value}」に切り替えました`);
      fetchVoices();
    });
  });

  list.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.del;
      if (!confirm(`ボイス「${id}」を削除しますか？`)) return;
      await apiJson(`/api/voices/${encodeURIComponent(id)}`, { method: 'DELETE' });
      showToast(`「${id}」を削除しました`);
      fetchVoices();
    });
  });
}

// WAV 以外の音声は、どのバックエンドでも使えるよう 48kHz モノラル WAV に変換する
async function toWavBytes(arrayBuffer, ext) {
  if (ext === '.wav') return new Uint8Array(arrayBuffer);
  let decoded;
  try {
    decoded = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(arrayBuffer);
  } catch {
    throw new Error(`この音声ファイル（${ext}）を読み込めませんでした。WAV に変換してから登録してください。`);
  }
  const ctx = new OfflineAudioContext(1, decoded.length, 48000);
  const source = ctx.createBufferSource();
  source.buffer = decoded;
  source.connect(ctx.destination);
  source.start();
  const mono = await ctx.startRendering();
  return encodeWav([mono.getChannelData(0)], 48000);
}

// 録音・音声ファイルを登録する。雑音除去を使うときは、終わるまで進み具合を onProgress へ渡す
async function registerVoice(name, wavBytes, clean, onProgress) {
  const res = await fetch(`/api/voices/upload?name=${encodeURIComponent(name)}&ext=.wav&select=1${clean ? '&clean=1' : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: wavBytes,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '登録失敗');
  if (!data.job) return { id: data.voice.id, warning: data.warning || '' };
  let job = data.job;
  while (job.status === 'running') {
    onProgress(`${job.message} (${job.percent}%)`);
    await new Promise((r) => setTimeout(r, 1000));
    job = (await apiJson(`/api/voices/youtube/${encodeURIComponent(job.id)}`)).job;
  }
  if (job.status !== 'completed') throw new Error(job.error || '登録失敗');
  return { id: job.voiceId, warning: job.warning || '' };
}

// ファイルアップロード
async function uploadAudioFile(file) {
  if (!file) return;
  const customName = $('upload-voice-name').value.trim();
  const extMatch = file.name.match(/(\.[a-z0-9]+)$/i);
  const ext = extMatch ? extMatch[1].toLowerCase() : '.wav';
  const baseName = customName || file.name.replace(/\.[^.]+$/, '');
  const status = $('upload-status');
  status.textContent = '読み込み中...';
  try {
    const buf = await toWavBytes(await file.arrayBuffer(), ext);
    const voice = await registerVoice(baseName, buf, $('upload-clean').checked, (text) => { status.textContent = text; });
    status.textContent = `登録完了: ${voice.id}${voice.warning ? `（${voice.warning}）` : ''}`;
    showToast(`ボイス「${voice.id}」を登録しました！`);
  } catch (err) {
    status.textContent = `エラー: ${err.message}`;
    throw err;
  } finally {
    fileInput.value = ''; // 同じファイルをもう一度選べるようにする
  }
  $('upload-voice-name').value = '';
  await fetchVoices();
}

const dropzone = $('dropzone');
const fileInput = $('file-input');
dropzone.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => uploadAudioFile(fileInput.files[0]).catch((e) => showToast(`エラー: ${e.message}`)));
dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  const file = e.dataTransfer?.files?.[0];
  if (file) uploadAudioFile(file).catch((err) => showToast(`エラー: ${err.message}`));
});

// ブラウザ内マイク録音 → 16-bit PCM WAV エンコード
function encodeWav(float32Chunks, sampleRate) {
  const totalLen = float32Chunks.reduce((sum, c) => sum + c.length, 0);
  const buf = new ArrayBuffer(44 + totalLen * 2);
  const view = new DataView(buf);
  const writeStr = (off, str) => { for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalLen * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, totalLen * 2, true);

  let offset = 44;
  for (const chunk of float32Chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const s = Math.max(-1, Math.min(1, chunk[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }
  return new Uint8Array(buf);
}

$('btn-rec-start').addEventListener('click', async () => {
  try {
    recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recContext = new (window.AudioContext || window.webkitAudioContext)();
    recSampleRate = recContext.sampleRate;
    const source = recContext.createMediaStreamSource(recStream);
    recProcessor = recContext.createScriptProcessor(4096, 1, 1);
    recChunks = [];
    recProcessor.onaudioprocess = (e) => {
      const input = e.inputBuffer.getChannelData(0);
      recChunks.push(new Float32Array(input));
      let peak = 0;
      for (let i = 0; i < input.length; i++) peak = Math.max(peak, Math.abs(input[i]));
      $('rec-meter').style.width = `${Math.min(100, Math.round(peak * 140))}%`;
    };
    source.connect(recProcessor);
    recProcessor.connect(recContext.destination);

    recStartMs = Date.now();
    $('btn-rec-start').disabled = true;
    $('btn-rec-stop').disabled = false;
    $('rec-status').textContent = '録音中... 30秒ほど話してください。';
    recTimerId = setInterval(() => {
      $('rec-timer').textContent = formatElapsed(recStartMs);
    }, 250);
  } catch (err) {
    showToast(`マイクにアクセスできません: ${err.message}`);
  }
});

$('btn-rec-stop').addEventListener('click', async () => {
  clearInterval(recTimerId);
  $('btn-rec-start').disabled = false;
  $('btn-rec-stop').disabled = true;
  $('rec-meter').style.width = '0%';
  try {
    if (recProcessor) recProcessor.disconnect();
    if (recStream) recStream.getTracks().forEach((t) => t.stop());
    if (recContext) await recContext.close();

    const wavBytes = encodeWav(recChunks, recSampleRate);
    const name = $('rec-voice-name').value.trim() || `mic_${Date.now()}`;
    $('rec-status').textContent = '保存中...';
    const voice = await registerVoice(name, wavBytes, $('rec-clean').checked, (text) => { $('rec-status').textContent = text; });
    $('rec-status').textContent = `登録完了: ${voice.id}${voice.warning ? `（${voice.warning}）` : ''}`;
    showToast(`録音ボイス「${voice.id}」を登録しました！`);
    await fetchVoices();
  } catch (err) {
    $('rec-status').textContent = `エラー: ${err.message}`;
  }
});

// YouTube URL 抽出（アニメーション進捗バー＋経過時間表示）
$('btn-yt-extract').addEventListener('click', async () => {
  const url = $('yt-url').value.trim();
  if (!url) return showToast('YouTube URLを入力してください');
  $('btn-yt-extract').disabled = true;
  $('yt-progress-wrap').classList.remove('hidden');
  $('yt-spinner').classList.remove('hidden');
  $('yt-progress-fill').classList.add('animated');
  $('yt-progress-fill').style.width = '5%';
  $('yt-progress-text').textContent = '開始中...';
  ytStartTimeMs = Date.now();
  $('yt-elapsed').textContent = '00:00';
  clearInterval(ytElapsedTimer);
  ytElapsedTimer = setInterval(() => {
    $('yt-elapsed').textContent = formatElapsed(ytStartTimeMs);
  }, 500);

  try {
    const data = await apiJson('/api/voices/youtube', {
      method: 'POST',
      body: JSON.stringify({
        url,
        voiceId: $('yt-voice-id').value.trim(),
        startTime: $('yt-start').value.trim(),
        durationSec: Number($('yt-duration').value) || 40,
        maxClipSec: Number($('yt-max-clip').value) || 30,
        removeBgm: $('yt-remove-bgm').checked,
        autoSelect: true,
      }),
    });
    const jobId = data.job.id;
    clearInterval(ytPollTimer);
    ytPollTimer = setInterval(async () => {
      try {
        const res = await apiJson(`/api/voices/youtube/${encodeURIComponent(jobId)}`);
        const job = res.job;
        $('yt-progress-fill').style.width = `${job.percent || 10}%`;
        $('yt-progress-text').textContent = job.warning ? `${job.message} (${job.warning})` : job.message;
        if (job.status === 'completed') {
          clearInterval(ytPollTimer);
          clearInterval(ytElapsedTimer);
          $('yt-spinner').classList.add('hidden');
          $('yt-progress-fill').classList.remove('animated');
          $('btn-yt-extract').disabled = false;
          showToast(`YouTube音声「${job.voiceId}」を登録しました！`);
          fetchVoices();
        } else if (job.status === 'error') {
          clearInterval(ytPollTimer);
          clearInterval(ytElapsedTimer);
          $('yt-spinner').classList.add('hidden');
          $('yt-progress-fill').classList.remove('animated');
          $('btn-yt-extract').disabled = false;
          showToast(`抽出エラー: ${job.error}`);
        }
      } catch {
        clearInterval(ytPollTimer);
        clearInterval(ytElapsedTimer);
        $('yt-spinner').classList.add('hidden');
        $('yt-progress-fill').classList.remove('animated');
        $('btn-yt-extract').disabled = false;
      }
    }, 1000);
  } catch (err) {
    clearInterval(ytElapsedTimer);
    $('yt-spinner').classList.add('hidden');
    $('yt-progress-fill').classList.remove('animated');
    $('btn-yt-extract').disabled = false;
    $('yt-progress-text').textContent = err.message;
    showToast(err.message);
  }
});

// 保存ボタン
$('btn-save-voice').addEventListener('click', async () => {
  await apiJson('/api/config', {
    method: 'POST',
    body: JSON.stringify({
      stylePreset: currentConfig?.stylePreset || 'custom',
      styleCaption: $('cfg-style-caption').value.trim(),
      inlineTag: $('cfg-inline-tag').value.trim(),
      speed: Number($('cfg-speed').value),
      volume: Number($('cfg-volume').value),
      seedEnabled: $('cfg-seed-enabled').checked,
      seed: Number($('cfg-seed').value),
    }),
  });
  showToast('声の設定を保存しました！');
});

// 声の使い分け
const RULE_KINDS = [
  ['gift', 'ギフト・スーパーチャット'],
  ['owner', '配信者'],
  ['moderator', 'モデレーター'],
  ['member', 'メンバー・サブスクライバー'],
];
const SERVICE_NAMES = { youtube: 'YouTube', twitch: 'Twitch', niconama: 'ニコニコ生放送', twicas: 'ツイキャス', tiktok: 'TikTok' };
const personLabel = (u) => `${u.name}（${SERVICE_NAMES[u.service] || u.service || '配信サイト不明'}）`;

let voiceIds = [];
let recentCommenters = [];
let editedRules = null; // 保存前の編集内容。画面の定期更新で消えないよう、設定とは別に持つ

function ruleRowHtml(label, rule, attrs, removable) {
  const option = (value, text, selected) => `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(text)}</option>`;
  const ids = rule.voice && !voiceIds.includes(rule.voice) ? [...voiceIds, rule.voice] : voiceIds;
  const voices = ids.map((id) => option(id, voiceIds.includes(id) ? id : `${id}（見つかりません）`, id === rule.voice)).join('');
  const styles = stylePresets.filter((p) => p.id !== 'custom').map((p) => option(p.id, p.label, p.id === rule.style)).join('');
  return `<div class="rule-row" ${attrs}>
    <span>${escapeHtml(label)}</span>
    <select data-field="voice" aria-label="${escapeHtml(label)}の声">${option('', '通常と同じ声', !rule.voice)}${voices}</select>
    <select data-field="style" aria-label="${escapeHtml(label)}の話し方">${option('', '通常と同じ話し方', !rule.style)}${styles}</select>
    ${removable ? '<button class="btn btn-sm" data-remove>削除</button>' : '<span></span>'}
  </div>`;
}

function renderVoiceRules() {
  if (!editedRules) return;
  $('voice-rule-users').innerHTML = editedRules.users.map((u, i) => ruleRowHtml(personLabel(u), u, `data-user="${i}"`, true)).join('');
  $('voice-rule-kinds').innerHTML = RULE_KINDS.map(([kind, label]) => ruleRowHtml(label, editedRules[kind], `data-kind="${kind}"`, false)).join('');
}

function renderCommenterSelect() {
  const select = $('rule-user-select');
  const added = new Set((editedRules?.users || []).map((u) => `${u.service}\n${u.userId}`));
  const previous = select.value;
  const choices = recentCommenters.filter((u) => !added.has(`${u.service}\n${u.userId}`));
  select.innerHTML = choices.length
    ? choices.map((u) => `<option value="${escapeHtml(JSON.stringify(u))}">${escapeHtml(personLabel(u))}</option>`).join('')
    : '<option value="">コメントした人が、ここに表示されます</option>';
  if (choices.some((u) => JSON.stringify(u) === previous)) select.value = previous;
  $('btn-rule-add').disabled = choices.length === 0;
}

async function refreshCommenters() {
  const select = $('rule-user-select');
  if (!$('tab-voice').classList.contains('active') || document.activeElement === select) return;
  try {
    recentCommenters = (await apiJson('/api/commenters')).commenters || [];
    renderCommenterSelect();
  } catch {
    // 次の更新で取り直す
  }
}
setInterval(refreshCommenters, 5000);

function onRuleChange(e) {
  const row = e.target.closest('.rule-row');
  if (!row || !e.target.dataset.field) return;
  const rule = row.dataset.kind ? editedRules[row.dataset.kind] : editedRules.users[Number(row.dataset.user)];
  rule[e.target.dataset.field] = e.target.value;
}
$('voice-rule-users').addEventListener('change', onRuleChange);
$('voice-rule-kinds').addEventListener('change', onRuleChange);
$('voice-rule-users').addEventListener('click', (e) => {
  if (e.target.dataset.remove === undefined) return;
  editedRules.users.splice(Number(e.target.closest('.rule-row').dataset.user), 1);
  renderVoiceRules();
  renderCommenterSelect();
});
$('btn-rule-add').addEventListener('click', () => {
  const value = $('rule-user-select').value;
  if (!value || !editedRules) return;
  editedRules.users.push({ ...JSON.parse(value), voice: '', style: '' });
  renderVoiceRules();
  renderCommenterSelect();
});
$('btn-save-rules').addEventListener('click', async () => {
  try {
    const { config } = await apiJson('/api/config', { method: 'POST', body: JSON.stringify({ voiceRules: editedRules }) });
    editedRules = config.voiceRules;
    renderVoiceRules();
    showToast('声の使い分けを保存しました');
  } catch (err) {
    showToast(`保存できませんでした: ${err.message}`);
  }
});

$('btn-save-integration').addEventListener('click', async () => {
  await apiJson('/api/config', {
    method: 'POST',
    body: JSON.stringify({
      enabled: $('cfg-enabled').checked,
      integrationMode: document.querySelector('input[name="integrationMode"]:checked')?.value || 'plugin',
      playbackTarget: document.querySelector('input[name="playbackTarget"]:checked')?.value || 'pc',
      maxTextLength: Number($('cfg-max-text-length').value),
      maxQueueSize: Number($('cfg-max-queue-size').value),
      latencyTargetMs: Number($('cfg-latency-target').value),
      autoSpeed: $('cfg-auto-speed').checked,
      autoSpeedStart: Number($('cfg-auto-speed-start').value),
      autoSpeedMax: Number($('cfg-auto-speed-max').value),
      skipEmptyOrUrlOnly: $('cfg-skip-url').checked,
      autoStartServer: $('cfg-auto-start').checked,
      openUiOnStart: $('cfg-open-ui').checked,
      warmupOnStart: $('cfg-warmup').checked,
      fallbackToOneComme: $('cfg-fallback').checked,
      splitPlayback: $('cfg-split-playback').checked,
    }),
  });
  showToast('連携設定を保存しました！');
});

function collectPerfPayload() {
  return {
    numSteps: Number($('cfg-num-steps').value) || 0,
    server: {
      backend: $('cfg-backend').value,
      computeDevice: document.querySelector('input[name="computeDevice"]:checked')?.value || 'auto',
      preferredDeviceName: $('cfg-preferred-device').value.trim(),
      hfCheckpoint: $('cfg-hf-checkpoint').value,
      speechModel: $('cfg-speech-model').value,
      codecRepo: $('cfg-codec-repo').value.trim(),
      codecDevice: $('cfg-codec-device').value,
      modelPrecision: $('cfg-model-precision').value,
      emptyCacheInterval: Number($('cfg-empty-cache').value),
      sdpaCudnn: $('cfg-sdpa-cudnn-off').checked ? '0' : '1',
      preload: $('cfg-preload').checked,
    },
  };
}

$('btn-save-perf').addEventListener('click', async () => {
  await apiJson('/api/config', { method: 'POST', body: JSON.stringify(collectPerfPayload()) });
  showToast('省負荷・デバイス設定を保存しました（次回起動/再起動時に反映）');
});

$('btn-save-perf-restart').addEventListener('click', async () => {
  await apiJson('/api/config', { method: 'POST', body: JSON.stringify(collectPerfPayload()) });
  showToast('保存しました。サーバーを再起動中...');
  await apiJson('/api/server/restart', { method: 'POST' });
  fetchStatus(false);
});

// ワンクリックプリセット
$('preset-wsl3').addEventListener('click', () => {
  $('cfg-backend').value = 'wsl3';
  document.querySelector('input[name="computeDevice"][value="auto"]').checked = true;
  $('cfg-hf-checkpoint').value = 'Aratako/Irodori-TTS-v5-Small-MF';
  $('cfg-codec-repo').value = 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder';
  $('cfg-codec-device').value = 'auto';
  $('cfg-model-precision').value = 'bf16';
  $('cfg-sdpa-cudnn-off').checked = true;
  $('cfg-preload').checked = true;
  $('cfg-num-steps').value = 0;
  updateModelHints();
  showToast('WSL 3 プリセットを適用しました（未構築なら上の「自動セットアップ」を押してください）');
});
$('preset-igpu').addEventListener('click', () => {
  document.querySelector('input[name="computeDevice"][value="igpu"]').checked = true;
  $('cfg-backend').value = 'auto';
  $('wsl3-build-backend').value = 'igpu';
  $('cfg-hf-checkpoint').value = 'Aratako/Irodori-TTS-v5-Small-MF';
  $('cfg-codec-repo').value = 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder';
  $('cfg-speech-model').value = 'irodori-tts-v5-mf';
  $('cfg-model-precision').value = 'bf16';
  $('cfg-num-steps').value = 0;
  updateModelHints();
  showToast('iGPU プリセットを適用しました。SAC有効のPCは、先に上の「自動セットアップ」で Intel iGPU 版を構築してください');
});
$('preset-dgpu').addEventListener('click', () => {
  document.querySelector('input[name="computeDevice"][value="dgpu"]').checked = true;
  $('cfg-backend').value = 'irodori-server';
  $('cfg-hf-checkpoint').value = 'Aratako/Irodori-TTS-v5-Small-MF';
  $('cfg-codec-repo').value = 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder';
  $('cfg-codec-device').value = 'auto';
  $('cfg-model-precision').value = 'bf16';
  $('cfg-sdpa-cudnn-off').checked = true;
  $('cfg-preload').checked = true;
  $('cfg-num-steps').value = 0;
  updateModelHints();
  showToast('応答優先プリセットを適用しました（「保存してサーバー再起動」で反映）');
});
$('preset-cpu').addEventListener('click', () => {
  document.querySelector('input[name="computeDevice"][value="cpu"]').checked = true;
  $('cfg-backend').value = 'auto';
  $('cfg-speech-model').value = 'irodori-tts-v5-pdd2';
  $('cfg-num-steps').value = 0;
  updateModelHints();
  showToast('CPU軽量プリセットを適用しました');
});

// サーバー操作
$('btn-server-start').addEventListener('click', async () => {
  await apiJson('/api/server/start', { method: 'POST' });
  showToast('サーバー起動を開始しました');
  fetchStatus(false);
});
$('btn-server-stop').addEventListener('click', async () => {
  await apiJson('/api/server/stop', { method: 'POST' });
  showToast('サーバーを停止しました');
  fetchStatus(false);
});
$('btn-server-restart').addEventListener('click', async () => {
  await apiJson('/api/server/restart', { method: 'POST' });
  showToast('サーバーを再起動しています...');
  fetchStatus(false);
});
$('btn-queue-toggle').addEventListener('click', async () => {
  const { queue } = await apiJson('/api/queue/toggle', { method: 'POST' });
  showToast(queue.paused ? '一時停止しました。届いたコメントは、再開後に読み上げます' : '読み上げを再開しました');
  fetchStatus(false);
});
$('btn-queue-skip').addEventListener('click', async () => {
  const { skipped } = await apiJson('/api/queue/skip', { method: 'POST' });
  showToast(skipped ? '1件スキップしました' : '読み上げ中のコメントはありません');
});
$('btn-queue-clear').addEventListener('click', async () => {
  await apiJson('/api/queue/clear', { method: 'POST' });
  showToast('再生を停止し、キューをクリアしました');
});
$('btn-refresh-hw').addEventListener('click', async () => {
  const hw = await apiJson('/api/hardware?refresh=1');
  renderHardware(hw);
  showToast('ハードウェアを再検出しました');
});

// テスト読み上げ
$('btn-test-browser').addEventListener('click', async () => {
  const text = $('test-text').value.trim();
  if (!text) return;
  $('test-latency-text').textContent = '生成中...';
  const t0 = performance.now();
  try {
    const res = await fetch('/api/test-speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        styleCaption: $('cfg-style-caption').value.trim(),
        inlineTag: $('cfg-inline-tag').value.trim(),
        speed: Number($('cfg-speed').value),
        seedEnabled: $('cfg-seed-enabled').checked,
        seed: Number($('cfg-seed').value),
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const synthMs = res.headers.get('X-Synth-Ms') || Math.round(performance.now() - t0);
    const blob = await res.blob();
    const audio = $('test-audio');
    audio.src = URL.createObjectURL(blob);
    audio.classList.remove('hidden');
    audio.volume = Number($('cfg-volume').value);
    await audio.play();
    $('test-latency-text').textContent = `合成時間: ${synthMs} ms (${Number(synthMs) <= 1000 ? '✅ 1秒以内！' : '⚠ 1秒超過'})`;
    fetchStatus(false);
  } catch (err) {
    $('test-latency-text').textContent = `エラー: ${err.message}`;
    showToast(err.message);
  }
});

$('btn-test-pc').addEventListener('click', async () => {
  const text = $('test-text').value.trim();
  if (!text) return;
  await apiJson('/api/test-speech', {
    method: 'POST',
    body: JSON.stringify({ text, playOnServer: true }),
  });
  showToast('PC/OBS再生キューに追加しました');
});

// ログ取得
async function fetchLogs() {
  if (!$('log-auto-refresh').checked) return;
  try {
    const data = await apiJson('/api/logs?limit=150');
    const text = (data.entries || [])
      .map((e) => `[${e.time.slice(11, 19)}] [${e.level.toUpperCase()}] ${e.message}`)
      .join('\n');
    const box = $('log-box');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    box.textContent = text;
    if (nearBottom) box.scrollTop = box.scrollHeight;
  } catch {
    // 無視
  }
}

$('btn-save-diagnostics').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  button.disabled = true;
  try {
    const res = await fetch('/api/diagnostics');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await res.blob());
    link.download = res.headers.get('Content-Disposition').match(/filename="([^"]+)"/)[1];
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    showToast(`「${link.download}」を保存しました`);
  } catch (err) {
    showToast(`保存できませんでした: ${err.message}`);
  } finally {
    button.disabled = false;
  }
});

$('btn-copy-logs').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('log-box').textContent || '');
  showToast('ログをコピーしました');
});

// 初期化
(async () => {
  await fetchStatus(true);
  await fetchVoices();
  await fetchLogs();
  renderCommenterSelect();
  refreshCommenters();
  setInterval(() => fetchStatus(false), 3000);
  setInterval(fetchLogs, 2500);
})();
