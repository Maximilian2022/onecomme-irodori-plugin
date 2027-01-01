'use strict';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { sanitizeVoiceId, parseTimeToSeconds, RingLogger, findPwsh, removeStaleAudio, privateText } = require('../src/utils.js');
const { DEFAULT_CONFIG, ConfigManager, requiresServerRestart } = require('../src/config.js');
const { classifyGpu, parseSpeechDevicesOutput, selectVulkanDevice } = require('../src/hardware-detector.js');
const {
  parseSacRegistryOutput,
  detectSacBlockError,
  detectSacExitCode,
  parseWslcVersion,
  parseWslcImagesJson, parseImageRevision, readRequiredImageRevision,
} = require('../src/sac-detector.js');
const { ServerManager } = require('../src/server-manager.js');
const { TtsClient, splitForPlayback, preprocessText } = require('../src/tts-client.js');
const { Wsl3SetupManager } = require('../src/wsl3-setup.js');
const { StageCollector, splitSteps, analyzeLatency } = require('../src/latency.js');
const { containerRuntime, parseDockerInfo } = require('../src/container-runtime.js');
const { scheduleOpenUi } = require('../src/ui-opener.js');
const { Updater, storedName, disarmOldBackups, readZip, compareVersions, MANAGED_ENTRIES } = require('../src/updater.js');
const { AudioPlayer, prepareWav, autoSpeed } = require('../src/audio-player.js');
const { normalizeVoiceRules, resolveVoiceOverrides, RecentCommenters } = require('../src/voice-rules.js');
const { createSanitizer, buildDiagnosticsReport } = require('../src/diagnostics.js');
const { YoutubeExtractor, isValidYoutubeUrl } = require('../src/youtube-extractor.js');
const { WebServer } = require('../src/web-server.js');
const plugin = require('../plugin.js');

function makeDummyWav(dataBytes = 32) {
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS: ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`FAIL: ${name}`);
    console.error(err);
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecom-irodori-test-'));

const receivedSpeechRequests = [];
const mockTtsServer = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (req.method === 'POST' && req.url === '/v1/audio/speech') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        receivedSpeechRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        receivedSpeechRequests.push(null);
      }
      const wav = makeDummyWav();
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length });
      res.end(wav);
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

await new Promise((resolve) => mockTtsServer.listen(0, '127.0.0.1', resolve));
const mockTtsPort = mockTtsServer.address().port;

try {
  // 1. ユーティリティ検証
  await test('utils: sanitizeVoiceId / parseTimeToSeconds / isValidYoutubeUrl', () => {
    assert.equal(sanitizeVoiceId('../../evil/my voice!.wav'), 'my_voice');
    assert.equal(sanitizeVoiceId('CON'), 'v_CON');
    assert.equal(sanitizeVoiceId('自分の声 テスト'), '自分の声_テスト');
    assert.equal(parseTimeToSeconds('1:30'), 90);
    assert.equal(parseTimeToSeconds('01:02:03'), 3723);
    assert.equal(parseTimeToSeconds('45'), 45);
    assert.equal(isValidYoutubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), true);
    assert.equal(isValidYoutubeUrl('https://youtu.be/dQw4w9WgXcQ'), true);
    assert.equal(isValidYoutubeUrl('https://evil.example.com/audio.mp3'), false);
  });

  // 2. ConfigManager 検証
  await test('config: デフォルト構成とバリデーション・再起動判定', () => {
    const cm = new ConfigManager({ pluginDir: tmpDir });
    const cfg = cm.get();
    assert.equal(cfg.server.hfCheckpoint, 'Aratako/Irodori-TTS-v5-Small-MF');
    assert.equal(cfg.server.codecRepo, 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder');
    assert.equal(cfg.server.codecDevice, 'auto');
    assert.equal(cfg.server.codecPrecision, 'fp32');
    assert.equal(cfg.numSteps, 0);
    assert.equal(cfg.warmupOnStart, true);

    const updated = cm.update({ server: { codecDevice: 'cpu', codecPrecision: 'bf16', computeDevice: 'igpu' } });
    assert.equal(updated.config.server.codecPrecision, 'fp32');
    assert.equal(updated.needsRestart, true);
    assert.equal(requiresServerRestart(cfg, updated.config), true);
  });

  // 3. ハードウェア分類・Vulkanデバイス選択
  await test('hardware-detector: classifyGpu / parseSpeechDevicesOutput / selectVulkanDevice', () => {
    assert.equal(classifyGpu('NVIDIA GeForce RTX 5090', 'NVIDIA'), 'dgpu');
    assert.equal(classifyGpu('Intel(R) Graphics', 'Intel Corporation'), 'igpu');
    assert.equal(classifyGpu('AMD Radeon(TM) Graphics', 'AMD'), 'igpu');
    assert.equal(classifyGpu('AMD Radeon RX 7800 XT', 'AMD'), 'dgpu');
    assert.equal(classifyGpu('Intel(R) Arc(TM) B580 Graphics', 'Intel'), 'dgpu');

    const parsed = parseSpeechDevicesOutput(
      'Vulkan0: NVIDIA GeForce RTX 5090 (discrete)\nVulkan1: Intel(R) Graphics (integrated)\nCPU: CPU\n'
    );
    assert.equal(parsed.length, 3);
    assert.equal(selectVulkanDevice(parsed, 'igpu')?.id, 'Vulkan1');
    assert.equal(selectVulkanDevice(parsed, 'dgpu')?.id, 'Vulkan0');
    assert.equal(selectVulkanDevice(parsed, 'cpu')?.id, 'CPU');
  });

  // 4. ServerManager: 環境変数生成 & dGPU/iGPU/CPU 実行プラン解決
  await test('server-manager: buildEnv & resolveExecutionPlan (dGPU/iGPU/CPU)', () => {
    const logger = new RingLogger(50);
    const cm = new ConfigManager({ pluginDir: path.join(tmpDir, 'sm') });
    const sm = new ServerManager({ pluginDir: path.join(tmpDir, 'sm'), configManager: cm, logger });

    const env = sm.buildEnv(cm.get(), {});
    assert.equal(env.IRODORI_HF_CHECKPOINT, 'Aratako/Irodori-TTS-v5-Small-MF');
    assert.equal(env.IRODORI_CODEC_REPO, 'Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder');
    assert.equal(env.IRODORI_CODEC_DEVICE, 'cpu');
    assert.equal(env.IRODORI_CODEC_PRECISION, 'fp32');
    assert.equal(env.IRODORI_SDPA_CUDNN, '0');
    assert.equal('IRODORI_DEFAULT_NUM_STEPS' in env, false);

    const hw = {
      dgpus: [{ name: 'NVIDIA GeForce RTX 5090', kind: 'dgpu' }],
      igpus: [{ name: 'Intel(R) Graphics', kind: 'igpu' }],
      vulkanDevices: [
        { id: 'Vulkan0', name: 'NVIDIA GeForce RTX 5090', kind: 'dgpu' },
        { id: 'Vulkan1', name: 'Intel(R) Graphics', kind: 'igpu' },
        { id: 'CPU', name: 'CPU', kind: 'cpu' },
      ],
    };
    const bothInstalled = { installed: true, speechCppInstalled: true, speechExePath: 'C:\\speech\\speech.exe' };

    const dgpuCfg = cm.update({ server: { backend: 'auto', computeDevice: 'dgpu' } }).config;
    const planDgpu = sm.resolveExecutionPlan(dgpuCfg, hw, bothInstalled);
    assert.equal(planDgpu.activeBackend, 'irodori-server');
    assert.equal(planDgpu.effectiveDevice, 'dgpu');
    assert.equal(planDgpu.env.IRODORI_MODEL_DEVICE, 'cuda');

    const igpuCfg = cm.update({ server: { backend: 'auto', computeDevice: 'igpu' } }).config;
    const planIgpu = sm.resolveExecutionPlan(igpuCfg, hw, bothInstalled);
    assert.equal(planIgpu.activeBackend, 'speech-cpp');
    assert.equal(planIgpu.effectiveDevice, 'igpu');
    assert.ok(planIgpu.args.includes('--device') && planIgpu.args.includes('Vulkan1'));

    // 廃止した NPU 設定が保存されていても自動選択として扱う
    assert.equal(cm.update({ server: { computeDevice: 'npu' } }).config.server.computeDevice, 'auto');

    const cpuCfg = cm.update({ server: { backend: 'auto', computeDevice: 'cpu' } }).config;
    const planCpu = sm.resolveExecutionPlan(cpuCfg, hw, bothInstalled);
    assert.equal(planCpu.activeBackend, 'speech-cpp');
    assert.equal(planCpu.effectiveDevice, 'cpu');
    assert.ok(planCpu.args.includes('CPU'));
  });

  await test('GPU対応判定: AMD・GTX 10シリーズ以前では CUDA 版を避ける', () => {
    const { isCudaGpu, isModernIntelIgpu, parseNvidiaInfo } = require('../src/hardware-detector.js');
    for (const name of ['NVIDIA GeForce RTX 5090', 'NVIDIA GeForce RTX 2060', 'NVIDIA GeForce GTX 1660 SUPER', 'NVIDIA TITAN RTX']) assert.ok(isCudaGpu({ name }), name);
    for (const name of ['NVIDIA GeForce GTX 1080 Ti', 'NVIDIA GeForce GTX 970', 'NVIDIA GeForce GT 1030', 'NVIDIA TITAN Xp', 'Quadro P2000', 'AMD Radeon RX 7900 XTX', 'Intel(R) Arc(TM) B580 Graphics']) assert.ok(!isCudaGpu({ name }), name);
    // nvidia-smi の値が取れたら、名前より優先する
    assert.equal(isCudaGpu({ name: 'NVIDIA GeForce RTX 5090', computeCap: 6.1 }), false);
    const info = parseNvidiaInfo('NVIDIA GeForce GTX 1080 Ti, 6.1, 11264\r\nNVIDIA GeForce RTX 5090, 12.0, 32607\r\nNVIDIA Old, 7.5, [N/A]\r\n');
    assert.deepEqual(info.get('NVIDIA GeForce GTX 1080 Ti'), { computeCap: 6.1, memoryMiB: 11264 });
    assert.deepEqual(info.get('NVIDIA Old'), { computeCap: 7.5, memoryMiB: 0 });
    for (const name of ['Intel(R) Graphics', 'Intel(R) Arc(TM) Graphics', 'Intel(R) Arc(TM) 140V GPU (16GB)']) assert.ok(isModernIntelIgpu({ name }), name);
    for (const name of ['Intel(R) UHD Graphics 630', 'Intel(R) Iris(R) Xe Graphics', 'AMD Radeon(TM) Graphics']) assert.ok(!isModernIntelIgpu({ name }), name);

    const cm = new ConfigManager({ pluginDir: path.join(tmpDir, 'gpu') });
    const sm = new ServerManager({ pluginDir: path.join(tmpDir, 'gpu'), configManager: cm, logger: new RingLogger(20) });
    const both = { installed: true, speechCppInstalled: true, speechExePath: 'C:\\speech\\speech.exe' };
    const serverOnly = { installed: true, speechCppInstalled: false };
    const sac = (state, imageBuilt) => ({ sac: { state }, wsl3: { available: true, wslcPath: 'C:\\Program Files\\WSL\\wslc.exe', imageBuilt } });
    const plan = (server, name, install, sacInfo) => sm.resolveExecutionPlan(
      cm.update({ server: { backend: 'auto', computeDevice: 'auto', ...server } }).config,
      { dgpus: [{ name }], igpus: [{ name: 'Intel(R) UHD Graphics 630' }], vulkanDevices: [{ id: 'Vulkan0', name, kind: 'dgpu' }] }, install, sacInfo);
    for (const name of ['NVIDIA GeForce GTX 1080 Ti', 'AMD Radeon RX 7900 XTX']) {
      for (const computeDevice of ['auto', 'dgpu']) {
        const vulkan = plan({ computeDevice }, name, both, sac('off', false));
        assert.deepEqual([vulkan.activeBackend, vulkan.effectiveDevice], ['speech-cpp', 'dgpu']);
        assert.ok(vulkan.args.includes('Vulkan0'));
        const native = plan({ computeDevice }, name, serverOnly, sac('off', false));
        assert.deepEqual([native.activeBackend, native.effectiveDevice, native.env.IRODORI_MODEL_DEVICE], ['irodori-server', 'cpu', 'cpu']);
        const wsl = plan({ computeDevice, backend: 'wsl3' }, name, both, sac('on', true));
        assert.equal(wsl.effectiveDevice, 'cpu');
        assert.ok(!wsl.args.includes('--gpus') && wsl.args.includes('IRODORI_MODEL_DEVICE=cpu') && wsl.args.includes('IRODORI_MODEL_PRECISION=fp32'));
        assert.match(wsl.deviceReason, /対応していない/);
        // SAC に止められる speech.exe ではなく、WSL 3 のセットアップへ案内する
        assert.equal(plan({ computeDevice }, name, both, sac('on', false)).activeBackend, 'wsl3');
      }
      assert.equal(plan({ backend: 'irodori-server' }, name, both, sac('off', false)).effectiveDevice, 'cpu');
    }
    assert.ok(plan({ backend: 'wsl3' }, 'NVIDIA GeForce RTX 5090', both, sac('on', true)).args.includes('--gpus'));
  });

  // 5. TtsClient: バックエンド別ペイロード差異
  await test('tts-client: irodori-server vs speech-cpp ペイロード差異', () => {
    const logger = new RingLogger(20);
    const tc = new TtsClient({ voicesDir: path.join(tmpDir, 'voices-tc'), logger });
    tc.saveVoiceFile('alice', makeDummyWav(), '.wav');
    const cfg = {
      ...DEFAULT_CONFIG,
      voice: 'alice',
      styleCaption: '明るく元気な話し方。',
      inlineTag: '[cheerful]',
      seedEnabled: true,
      seed: 123,
      numSteps: 0,
    };

    const pIrodori = tc.buildSpeechPayload('こんにちは', cfg, {}, 'irodori-server');
    assert.equal(pIrodori.input, '[cheerful]こんにちは');
    assert.equal(pIrodori.voice, 'alice');
    assert.equal(pIrodori.irodori.style_caption, '明るく元気な話し方。');
    assert.equal(pIrodori.irodori.seed, 123);
    assert.equal('num_steps' in pIrodori.irodori, false);

    const pSpeech = tc.buildSpeechPayload('こんにちは', cfg, {}, 'speech-cpp');
    assert.equal('irodori' in pSpeech, false);
    assert.equal(pSpeech.instructions, '明るく元気な話し方。');
    assert.equal(pSpeech.seed, 123);
    assert.equal('steps' in pSpeech, false);

    assert.equal(preprocessText('https://example.com', cfg), '');
  });

  // 6. WebServer 全API + OpenAI互換プロキシ + SAC API
  await test('web-server: 全エンドポイント・ボイス管理・OpenAIプロキシ・ハードウェア/SAC API', async () => {
    const wsDir = path.join(tmpDir, 'ws');
    fs.mkdirSync(path.join(wsDir, 'ui'), { recursive: true });
    for (const f of ['index.html', 'app.js', 'styles.css', 'player.html']) {
      fs.copyFileSync(path.join(process.cwd(), 'ui', f), path.join(wsDir, 'ui', f));
    }

    const logger = new RingLogger(50);
    const cm = new ConfigManager({
      pluginDir: wsDir,
      initialData: { webPort: 18791, ttsHost: '127.0.0.1', ttsPort: mockTtsPort, autoStartServer: false, styleCaption: '優しく', voice: 'me' },
    });
    const tc = new TtsClient({ voicesDir: path.join(wsDir, 'voices'), logger });
    const sm = new ServerManager({ pluginDir: wsDir, configManager: cm, logger, ttsClient: tc });
    const ap = new AudioPlayer({ pluginDir: wsDir, configManager: cm, ttsClient: tc, serverManager: sm, logger });
    const yt = new YoutubeExtractor({ pluginDir: wsDir, configManager: cm, logger });
    const fakeHwDetector = {
      getCached: () => ({ dgpus: [{ name: 'RTX 5090' }], igpus: [{ name: 'Intel Graphics' }], vulkanDevices: [] }),
      detectHardware: async () => fakeHwDetector.getCached(),
    };
    const fakeSacDetector = {
      getCached: () => ({
        sac: { code: 1, state: 'on', label: 'ON（強制適用中）' },
        wsl3: { available: true, wslcPath: 'C:\\Program Files\\WSL\\wslc.exe', version: '3.0.5.0', imageName: 'onecom-irodori:latest', imageBuilt: true },
        recommendWsl3: true,
      }),
      detect: async () => fakeSacDetector.getCached(),
    };

    const ws = new WebServer({
      pluginDir: wsDir,
      configManager: cm,
      serverManager: sm,
      ttsClient: tc,
      audioPlayer: ap,
      youtubeExtractor: yt,
      hardwareDetector: fakeHwDetector,
      sacDetector: fakeSacDetector,
      logger,
    });
    const base = await ws.start();

    try {
      assert.equal((await fetch(`${base}/`)).status, 200);
      assert.equal((await fetch(`${base}/player.html`)).status, 200);
      const statusJson = await (await fetch(`${base}/api/status`)).json();
      assert.equal(statusJson.sac.sac.state, 'on');

      const sacJson = await (await fetch(`${base}/api/sac`)).json();
      assert.equal(sacJson.wsl3.version, '3.0.5.0');

      const hwJson = await (await fetch(`${base}/api/hardware`)).json();
      assert.equal(hwJson.dgpus[0].name, 'RTX 5090');

      const wav = makeDummyWav();
      const up = await (await fetch(`${base}/api/voices/upload?name=me&ext=.wav&select=1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: wav,
      })).json();
      assert.equal(up.voice.id, 'me');
      assert.equal((await (await fetch(`${base}/api/voices`)).json()).voices.length, 1);
      assert.equal((await fetch(`${base}/api/voices/audio/me`)).status, 200);

      const testRes = await fetch(`${base}/api/test-speech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'テスト' }),
      });
      assert.equal(testRes.status, 200);
      assert.ok(testRes.headers.get('x-synth-ms') !== null);

      const models = await (await fetch(`${base}/v1/models`)).json();
      assert.equal(models.data[0].id, 'irodori-tts');

      receivedSpeechRequests.length = 0;
      const oaiRes = await fetch(`${base}/v1/audio/speech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'irodori-tts', input: 'プロキシ確認' }),
      });
      assert.equal(oaiRes.status, 200);
      assert.equal(receivedSpeechRequests[0].voice, 'me');
      assert.equal(receivedSpeechRequests[0].irodori.style_caption, '優しく');

      const del = await (await fetch(`${base}/api/voices/me`, { method: 'DELETE' })).json();
      assert.equal(del.deleted, true);
    } finally {
      ap.destroy();
      await ws.stop();
    }
  });

  // 7. plugin.js 統合テスト
  await test('plugin.js: init / filterSpeech (plugin & openai_tts) / request / destroy', async () => {
    const pDir = path.join(tmpDir, 'plugin');
    fs.mkdirSync(path.join(pDir, 'ui'), { recursive: true });
    for (const f of ['index.html', 'app.js', 'styles.css', 'player.html']) {
      fs.copyFileSync(path.join(process.cwd(), 'ui', f), path.join(pDir, 'ui', f));
    }

    receivedSpeechRequests.length = 0;
    await plugin.init({
      dir: pDir,
      store: {
        store: {
          enabled: true,
          integrationMode: 'plugin',
          playbackTarget: 'browser',
          webPort: 18792,
          ttsHost: '127.0.0.1',
          ttsPort: mockTtsPort,
          autoStartServer: true,
          firstGuideShown: true,
          warmupOnStart: false,
          // 稼働中の本物のコンテナを止めないよう、テスト専用の名前にする
          server: { wsl3ContainerName: 'onecom-irodori-verify' },
        },
        get() { return this.store; },
        set(v) { this.store = v; },
      },
    });

    try {
      let reqInfo = null;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        reqInfo = await plugin.request({ method: 'GET' });
        if (reqInfo.code === 200 && reqInfo.response.server.state === 'ready') break;
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(reqInfo.code, 200);
      assert.equal(reqInfo.response.server.state, 'ready');

      const ret1 = await plugin.filterSpeech('こんにちは', null, {}, {});
      assert.equal(ret1, false);
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(receivedSpeechRequests.some((r) => r && r.input === 'こんにちは'));

      const giftRules = { voiceRules: { gift: { style: 'excited' } } };
      await fetch(`${reqInfo.response.uiUrl}api/config`, { method: 'POST', body: JSON.stringify(giftRules) });
      await plugin.filterSpeech('ギフトです', null, {}, { service: 'youtube', data: { userId: 'g1', name: '贈り主', hasGift: true } });
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(receivedSpeechRequests.some((r) => r && r.input === '[excited, energetic]ギフトです'));
      const recent = await (await fetch(`${reqInfo.response.uiUrl}api/commenters`)).json();
      assert.deepEqual(recent.commenters, [{ service: 'youtube', userId: 'g1', name: '贈り主' }]);

      await fetch(`${reqInfo.response.uiUrl}api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ integrationMode: 'openai_tts' }),
      });
      const ret2 = await plugin.filterSpeech('そのまま渡す', null, {}, {});
      assert.equal(ret2, 'そのまま渡す');
    } finally {
      await plugin.destroy();
    }
  });

  // 8. SAC検知 & WSL 3 実行プラン・YouTube抽出コマンド検証
  await test('sac-detector & wsl3: SAC状態/ブロック検知・wslc run引数・auto優先・YTコンテナ実行', () => {
    assert.deepEqual(parseSacRegistryOutput('    VerifiedAndReputablePolicyState    REG_DWORD    0x0'), {
      code: 0, state: 'off', label: 'OFF（無効）',
    });
    assert.equal(parseSacRegistryOutput('VerifiedAndReputablePolicyState REG_DWORD 0x1').state, 'on');
    assert.equal(parseSacRegistryOutput('VerifiedAndReputablePolicyState REG_DWORD 0x2').state, 'evaluation');

    assert.equal(detectSacBlockError('OSError: [WinError 4551] Application Control policy has blocked this file').blocked, true);
    assert.equal(detectSacBlockError('Error 0xC0E90009').blocked, true);
    assert.equal(detectSacBlockError('スマート アプリ コントロールによりブロックされました').blocked, true);
    assert.equal(detectSacBlockError('normal info log').blocked, false);

    assert.equal(parseWslcVersion('wslc 3.0.5.0'), '3.0.5.0');
    assert.equal(
      parseWslcImagesJson(JSON.stringify([{ Repository: 'onecom-irodori', Tag: 'latest' }]), 'onecom-irodori:latest'),
      true
    );
    assert.equal(
      parseWslcImagesJson('{"Repository":"other","Tag":"v1"}\n{"Repository":"onecom-irodori","Tag":"latest"}', 'onecom-irodori:latest'),
      true
    );
    assert.equal(parseWslcImagesJson('[]', 'onecom-irodori:latest'), false);
    assert.equal(parseImageRevision('[{"Config":{"Labels":{"onecom-irodori.revision":"2"}}}]'), 2);
    assert.equal(parseImageRevision('[{"Config":{"Labels":null}}]'), 0);
    assert.equal(parseImageRevision('broken'), null);
    for (const image of ['onecom-irodori:latest', 'onecom-irodori:igpu']) assert.ok(readRequiredImageRevision(image) >= 2);

    const logger = new RingLogger(20);
    const cm = new ConfigManager({ pluginDir: path.join(tmpDir, 'wsl3-sm') });
    const sm = new ServerManager({ pluginDir: path.join(tmpDir, 'wsl3-sm'), configManager: cm, logger });
    const hw = { dgpus: [{ name: 'NVIDIA GeForce RTX 5090' }], igpus: [], vulkanDevices: [] };
    const sacOnReady = {
      sac: { state: 'on' },
      wsl3: { available: true, wslcPath: 'C:\\Program Files\\WSL\\wslc.exe', imageBuilt: true },
    };

    const planAuto = sm.resolveExecutionPlan(cm.get(), hw, { installed: true, speechCppInstalled: true }, sacOnReady);
    assert.equal(planAuto.activeBackend, 'wsl3');
    assert.equal(planAuto.effectiveDevice, 'dgpu');
    assert.ok(planAuto.args.includes('--gpus') && planAuto.args.includes('all'));
    assert.ok(planAuto.args.some((a) => a.endsWith(':8088')));
    assert.ok(planAuto.args.some((a) => a.includes('IRODORI_CODEC_DEVICE=cpu')));

    // iGPU: SAC有効なら専用イメージ + XPU。未構築でも speech.exe ではなく WSL 3 のセットアップへ案内する
    const igpuHw = { ...hw, igpus: [{ name: 'Intel(R) Graphics' }] };
    const igpuCfg = cm.update({ server: { backend: 'auto', computeDevice: 'igpu' } }).config;
    const planIgpu = sm.resolveExecutionPlan(igpuCfg, igpuHw, { installed: true, speechCppInstalled: true }, sacOnReady);
    assert.equal(planIgpu.activeBackend, 'wsl3');
    assert.equal(planIgpu.effectiveDevice, 'igpu');
    assert.equal(planIgpu.args.at(-1), 'onecom-irodori:igpu');
    assert.ok(planIgpu.args.includes('IRODORI_EMPTY_CACHE_INTERVAL=0'));
    assert.ok(planIgpu.args.includes('IRODORI_MODEL_DEVICE=xpu') && planIgpu.args.includes('IRODORI_CODEC_DEVICE=xpu'));
    const planIgpuUnbuilt = sm.resolveExecutionPlan(igpuCfg, igpuHw, { installed: true, speechCppInstalled: true },
      { ...sacOnReady, wsl3: { ...sacOnReady.wsl3, imageBuilt: false } });
    assert.equal(planIgpuUnbuilt.activeBackend, 'wsl3');
    assert.equal(planIgpuUnbuilt.command, null);
    cm.update({ server: { computeDevice: 'auto' } });

    const yt = new YoutubeExtractor({ pluginDir: path.join(tmpDir, 'wsl3-sm'), configManager: cm, logger });
    const ytCmd = yt.buildExtractCommand({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      safeVoiceId: 'my_voice',
      startSec: 30,
      duration: 40,
      maxClip: 20,
      removeBgm: true,
      sacInfo: sacOnReady,
    });
    assert.equal(ytCmd.mode, 'wsl3');
    // イメージの ENTRYPOINT はサーバー起動なので、抽出では差し替える
    assert.equal(ytCmd.args[ytCmd.args.indexOf('--entrypoint') + 1], '/opt/extractor-venv/bin/python');
    assert.ok(ytCmd.args.indexOf('--entrypoint') < ytCmd.args.indexOf('onecom-irodori:latest'));
    assert.ok(ytCmd.args.includes('/app/voices/my_voice.wav'));
  });

  await test('Docker Desktop: 状態の読み取り・起動の条件・引数・声の抽出', () => {
    const info = (kernel) => JSON.stringify({ KernelVersion: kernel, OSType: 'linux', ServerVersion: '29.1' });
    assert.deepEqual(parseDockerInfo(info('6.6.87.2-microsoft-standard-WSL2')), { running: true, wsl2: true, version: '29.1' });
    assert.equal(parseDockerInfo(info('6.12.5-linuxkit')).wsl2, false);
    assert.equal(parseDockerInfo('{"ServerVersion":"","ServerErrors":["failed"]}').running, false);
    assert.equal(parseDockerInfo('').running, false);

    const dir = path.join(tmpDir, 'docker-sm');
    const cm = new ConfigManager({ pluginDir: dir, initialData: { server: { backend: 'docker' } } });
    assert.equal(cm.get().server.backend, 'docker');
    const sm = new ServerManager({ pluginDir: dir, configManager: cm, logger: new RingLogger(20) });
    const dockerPath = 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe';
    const ready = { installed: true, dockerPath, queried: true, running: true, wsl2: true, imageBuilt: true };
    const plan = (server, docker, gpu = 'NVIDIA GeForce RTX 5090') => sm.resolveExecutionPlan(
      cm.update({ server: { computeDevice: 'auto', ...server } }).config,
      { dgpus: [{ name: gpu, memoryMiB: 24000 }], igpus: [{ name: 'Intel(R) Graphics' }], vulkanDevices: [] },
      { installed: true, speechCppInstalled: true },
      { sac: { state: 'on' }, wsl3: { available: true, wslcPath: 'wslc.exe', imageBuilt: true }, docker },
    );
    const ok = plan({}, ready);
    assert.deepEqual([ok.activeBackend, ok.effectiveDevice, ok.command], ['docker', 'dgpu', dockerPath]);
    assert.deepEqual(ok.args.slice(0, 3), ['--context', 'desktop-linux', 'run']);
    assert.ok(ok.args.includes('--gpus') && ok.args.includes('onecom-irodori:latest'));
    // 使えない状態では、ほかの方式へ黙って切り替えず、理由を示す
    for (const [change, reason] of [[{ installed: false }, /見つかりません/], [{ running: false }, /起動できません/], [{ wsl2: false }, /WSL 2/], [{ imageBuilt: false }, /自動セットアップ/]]) {
      const blocked = plan({}, { ...ready, ...change });
      assert.deepEqual([blocked.activeBackend, blocked.command], ['docker', null]);
      assert.match(blocked.deviceReason, reason);
    }
    const igpu = plan({ computeDevice: 'igpu' }, ready);
    assert.deepEqual([igpu.effectiveDevice, igpu.fallbackUsed, igpu.args.includes('--gpus')], ['cpu', true, false]);
    assert.equal(igpu.args.at(-1), 'onecom-irodori:latest');
    assert.equal(plan({}, ready, 'AMD Radeon RX 7900 XTX').args.includes('--gpus'), false);

    const yt = new YoutubeExtractor({ pluginDir: dir, configManager: cm, logger: new RingLogger(20) });
    const cmd = yt.buildExtractCommand({ url: 'https://youtu.be/x', safeVoiceId: 'v', startSec: 0, duration: 10, maxClip: 10, sacInfo: { sac: { state: 'off' }, docker: ready } });
    assert.deepEqual([cmd.mode, cmd.command, cmd.args[1]], ['docker', dockerPath, 'desktop-linux']);
  });

  // 9. 再生経路（実際の PowerShell ワーカーで無音WAVを再生する）
  await test('audio-player: 音量適用・開始/停止・古い応答との照合', async () => {
    const wav = Buffer.concat([makeDummyWav().subarray(0, 44), Buffer.alloc(48000 * 2)]);
    wav.writeUInt32LE(36 + 48000 * 2, 4);
    wav.writeUInt32LE(48000 * 2, 40);
    wav.writeInt16LE(1000, 44);
    const prepared = prepareWav(wav, 0.5);
    assert.equal(prepared.buffer.readInt16LE(44), 500);
    assert.equal(prepared.durationMs, 2000);
    assert.throws(() => prepareWav(Buffer.from('garbage'), 1));
    if (process.platform !== 'win32') return;

    const cm = new ConfigManager({ pluginDir: path.join(tmpDir, 'ap') });
    const ap = new AudioPlayer({ pluginDir: process.cwd(), configManager: cm, ttsClient: null, logger: new RingLogger(20) });
    const silent = Buffer.from(wav).fill(0, 44);
    try {
      let started = false;
      const playing = ap._playOnPc(silent, 1, () => {
        started = true;
        ap._sendWorkerCommand({ action: 'stop' });
      });
      await playing;
      assert.equal(started, true);
      // 停止中の stop は、次の再生を途中で終わらせない
      ap._sendWorkerCommand({ action: 'stop' });
      const t0 = Date.now();
      await ap._playOnPc(silent, 1);
      assert.ok(Date.now() - t0 >= 1900);
    } finally {
      ap.destroy();
    }
  });

  await test('server-manager: GPUエラーで自動再起動し、失敗したコメントを読み直す', async () => {
    const dir = path.join(tmpDir, 'lost');
    let broken = true;
    const srv = http.createServer((req, res) => {
      req.resume();
      if (broken) { res.writeHead(500); res.end('{"error":{"message":"UR_RESULT_ERROR_DEVICE_LOST"}}'); return; }
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      res.end(makeDummyWav());
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const logger = new RingLogger(50);
    const cm = new ConfigManager({ pluginDir: dir, initialData: { ttsPort: srv.address().port } });
    const tc = new TtsClient({ voicesDir: path.join(dir, 'voices'), logger });
    const sm = new ServerManager({ pluginDir: dir, configManager: cm, logger, ttsClient: tc });
    const ap = new AudioPlayer({ pluginDir: dir, configManager: cm, ttsClient: tc, serverManager: sm, logger });
    let restarts = 0;
    sm.state = 'ready';
    sm.restart = async () => { restarts += 1; sm.state = 'stopped'; await new Promise((r) => setTimeout(r, 150)); broken = false; sm.state = 'ready'; };
    let played = 0;
    ap._playOnPc = async (_b, _v, onStarted) => { played += 1; onStarted(); };
    try {
      ap.enqueue('一件目');
      ap.enqueue('二件目');
      for (let i = 0; i < 60 && played < 2; i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(restarts, 1);
      assert.equal(played, 2);
    } finally {
      ap.destroy();
      srv.closeAllConnections();
      srv.close();
    }
  });

  await test('audio-player: 句読点で区切り、できた部分から順に再生（GPU の種類を問わない）', async () => {
    const long = '昨日のアーカイブも見ました！最後の逆転すごかったので、また同じメンバーでやってほしいです';
    assert.deepEqual(splitForPlayback(long), ['昨日のアーカイブも見ました！', '最後の逆転すごかったので、また同じメンバーでやってほしいです']);
    for (const t of ['さっきの回避うますぎてびっくりした', 'this is a long english comment', '[笑い]昨日のアーカイブも見ました！最後すごかった', '昨日のアーカイブも見ました！！w', '初見です、よろしく！']) {
      assert.deepEqual(splitForPlayback(t), [t]);
    }
    assert.equal(splitForPlayback('わこつです 今日は何時まで配信しますか').length, 2);
    for (const t of [long, 'えっ！？「まじで。」って言ってた…すごい、すごすぎる、ほんとに。次も見ます']) assert.equal(splitForPlayback(t).join(''), t);

    const cm = new ConfigManager({ pluginDir: path.join(tmpDir, 'split') });
    const server = { state: 'ready', activeBackend: 'wsl3', effectiveDevice: 'dgpu', getBaseUrl: () => '' };
    const asked = [];
    const ttsClient = { synthesize: async (text) => { asked.push(text); return { buffer: makeDummyWav(), synthMs: 1 }; } };
    const ap = new AudioPlayer({ pluginDir: tmpDir, configManager: cm, ttsClient, serverManager: server, logger: new RingLogger(50) });
    let played = 0;
    ap._playOnPc = async (_b, _v, onStarted) => { played += 1; onStarted(); };
    try {
      ap.enqueue(long);
      ap.enqueue('こんにちは');
      for (let i = 0; i < 40 && played < 3; i++) await new Promise((r) => setTimeout(r, 25));
      assert.deepEqual(asked, [...splitForPlayback(long), 'こんにちは']);
      assert.equal(ap.getLatencyStats().count, 2); // コメント単位で数える
      cm.update({ splitPlayback: false });
      ap.enqueue(long);
      for (let i = 0; i < 40 && played < 4; i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(asked.at(-1), long);
    } finally {
      ap.destroy();
    }
  });

  await test('audio-player: 句読点のない長文は文節で区切る', async () => {
    const plain = '昨日の夜からずっと楽しみにしていたんですけど仕事が長引いて途中からしか見られなくて本当に残念です';
    const cases = {
      [plain]: ['昨日の夜からずっと楽しみにしていたんですけど', '仕事が長引いて途中からしか見られなくて本当に残念です'],
      'このゲームの楽しみ方がよくわからないので初心者向けのおすすめ装備とか立ち回りを教えてもらえると嬉しいです':
        ['このゲームの楽しみ方がよくわからないので', '初心者向けのおすすめ装備とか立ち回りを教えてもらえると嬉しいです'],
    };
    for (const [text, parts] of Object.entries(cases)) assert.deepEqual(splitForPlayback(text), parts);
    for (const t of ['草'.repeat(50), 'あ'.repeat(50), 'thank you for the stream today it was really fun to watch and see you next time']) {
      assert.deepEqual(splitForPlayback(t), [t]);
    }
  });

  await test('audio-player: 一時停止・スキップ・混雑時の話速', async () => {
    const cm = new ConfigManager({ pluginDir: path.join(tmpDir, 'queue'), initialData: { playbackTarget: 'pc' } });
    const spoken = []; // 合成した文と話速
    const ttsClient = {
      async synthesize(text, cfg, o) {
        spoken.push([text, o.speed]);
        return { buffer: Buffer.from(text), synthMs: 1 };
      },
    };
    const server = { state: 'ready', activeBackend: 'wsl3', effectiveDevice: 'dgpu', getBaseUrl: () => '' };
    const ap = new AudioPlayer({ pluginDir: tmpDir, configManager: cm, ttsClient, serverManager: server, logger: new RingLogger(50) });
    const played = [];
    let finish = null; // 再生中の音声を終わらせる
    ap._playOnPc = (buf) => new Promise((resolve) => { played.push(buf.toString()); finish = resolve; });
    ap._sendWorkerCommand = (c) => { if (c.action === 'stop' && finish) finish(); };
    const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));

    ['一', '二', '三', '四'].forEach((x) => ap.enqueue(x));
    await wait();
    assert.deepStrictEqual(played, ['一']);
    ap.pause();
    await wait();
    ap.enqueue('五');
    assert.strictEqual(ap.getQueueInfo().paused, true);
    assert.deepStrictEqual(played, ['一'], '一時停止中は次へ進まない');
    ap.resume();
    await wait();
    assert.deepStrictEqual(played, ['一', '一'], '中断したコメントを始めから読み直す');
    assert.strictEqual(ap.skip(), true);
    await wait();
    assert.deepStrictEqual(played, ['一', '一', '二'], '1件だけ飛ばす');

    // 一時停止中のスキップは、中断したコメントを飛ばす
    ap.pause();
    await wait();
    ap.skip();
    ap.resume();
    await wait(150);
    assert.strictEqual(played.at(-1), '三');
    ap.pause();
    ap.clearQueue();
    ap.resume();
    await wait(150);
    assert.strictEqual(played.at(-1), '三', 'クリアしたコメントは再開しても読まない');
    assert.strictEqual(ap.skip(), false);

    // 区切り再生では、同じコメントの続きも飛ばす
    server.effectiveDevice = 'igpu';
    ap.enqueue('初見です、いつもアーカイブで見てます！よろしくお願いします。');
    ap.enqueue('次');
    await wait(150);
    ap.skip();
    await wait(150);
    assert.strictEqual(played.at(-1), '次');
    ap.clearQueue();
    await wait();

    // 話速: 待ちが増えると上がり、上限で止まり、途中では変わらない
    const cfg = { speed: 1, autoSpeed: true, autoSpeedStart: 3, autoSpeedMax: 1.3 };
    assert.deepStrictEqual([0, 2, 3, 4, 30].map((n) => autoSpeed(n, cfg)), [1, 1, 1.1, 1.15, 1.3]);
    assert.strictEqual(autoSpeed(30, { ...cfg, autoSpeed: false }), 1);
    assert.strictEqual(autoSpeed(30, { ...cfg, speed: 1.2 }), 1.3, '上限は倍率ではなく実際の話速');
    assert.strictEqual(autoSpeed(30, { ...cfg, speed: 1.6 }), 1.6);
    server.effectiveDevice = 'dgpu';
    spoken.length = 0;
    for (let i = 0; i < 6; i++) ap.enqueue(`混雑${i}`);
    for (let i = 0; i < 6; i++) { await wait(); finish(); }
    await wait();
    assert.strictEqual(spoken[0][1], 1, '待ちがなければ通常の話速');
    assert.ok(spoken[1][1] > 1.1 && spoken[1][1] <= 1.3);
    assert.strictEqual(spoken[5][1], 1, '待ちが減れば元に戻る');
    ap.destroy();
  });

  await test('OBS 再生: 再生の終わりまで待ち、止めた後も次を再生できる', async () => {
    const cm = new ConfigManager({ pluginDir: path.join(tmpDir, 'obs'), initialData: { playbackTarget: 'browser' } });
    const wav = makeDummyWav(48000); // 1秒
    const ap = new AudioPlayer({
      pluginDir: tmpDir, configManager: cm, logger: new RingLogger(50),
      ttsClient: { async synthesize() { return { buffer: wav, synthMs: 1 }; } },
      serverManager: { state: 'ready', activeBackend: 'wsl3', effectiveDevice: 'dgpu', getBaseUrl: () => '' },
    });
    const events = [];
    ap.addSseClient({ write: (s) => events.push(s.match(/event: (\w+)/)[1]), on() {}, end() {} });
    ap.enqueue('一');
    ap.enqueue('二');
    await new Promise((r) => setTimeout(r, 50));
    assert.deepStrictEqual(events, ['audio'], '1件目の再生中は2件目を送らない');
    ap.skip();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepStrictEqual(events, ['audio', 'clear', 'audio']);
    ap.destroy();

    // 再生ページ: 止めても ended は届かないが、次の音声へ進む
    const code = fs.readFileSync(new URL('../ui/player.html', import.meta.url), 'utf8').match(/<script>([\s\S]*)<\/script>/)[1];
    const handlers = {};
    let plays = 0;
    vm.runInNewContext(code, {
      URLSearchParams, atob, Blob, Uint8Array, Math, Number, JSON, Promise,
      location: { search: '' },
      document: { getElementById: () => ({}) },
      Audio: class { play() { plays += 1; return Promise.resolve(); } pause() {} },
      EventSource: class { addEventListener(name, fn) { handlers[name] = fn; } },
      URL: { createObjectURL: () => 'x', revokeObjectURL() {} },
    });
    const audio = { data: JSON.stringify({ text: 'a', audioBase64: 'AA==' }) };
    handlers.audio(audio);
    handlers.clear({});
    await new Promise((r) => setTimeout(r, 10));
    handlers.audio(audio);
    assert.strictEqual(plays, 2);
  });

  await test('声の使い分け: 優先順位・削除した声・最近のコメント', () => {
    const styles = [{ id: 'calm', inlineTag: '[calm]', styleCaption: '落ち着いた' }];
    const voices = [{ id: 'A' }, { id: 'B' }];
    const cfg = { voiceRules: normalizeVoiceRules({
      gift: { voice: '', style: 'calm' },
      member: { voice: 'A' },
      owner: { voice: '消した声' },
      users: [{ service: 'youtube', userId: 'u1', name: '常連', voice: 'B' }, { service: 'youtube', userId: 'u1' }, { userId: '' }],
    }) };
    assert.strictEqual(cfg.voiceRules.users.length, 1, '重複と空は除く');
    const resolve = (data, service = 'youtube') => resolveVoiceOverrides({ service, data }, cfg, voices, styles);
    assert.deepStrictEqual(resolve({ userId: 'x' }), {});
    assert.deepStrictEqual(resolve({ userId: 'x', isMember: true }), { voice: 'A' });
    assert.deepStrictEqual(resolve({ userId: 'x', subscriber: '1' }, 'twitch'), { voice: 'A' });
    assert.deepStrictEqual(resolve({ userId: 'u1', isMember: true }), { voice: 'B' }, '人の指定を優先');
    assert.deepStrictEqual(resolve({ userId: 'u1' }, 'twitch'), {}, '別サイトの同じIDには使わない');
    assert.deepStrictEqual(resolve({ userId: 'u1', hasGift: true }), { voice: 'B', inlineTag: '[calm]', styleCaption: '落ち着いた' });
    assert.deepStrictEqual(resolve({ userId: 'x', isOwner: true }), {}, '削除した声は通常の声に戻す');
    assert.deepStrictEqual(resolveVoiceOverrides(undefined, cfg, voices, styles), {});

    const recent = new RecentCommenters();
    for (let i = 0; i < 60; i++) recent.add({ service: 'youtube', data: { userId: `id${i}`, name: `名前${i}` } });
    recent.add({ service: 'youtube', data: { userId: 'id30', name: '改名' } });
    recent.add({ service: 'niconama', data: { userId: 'x', isAnonymous: true } });
    assert.strictEqual(recent.list().length, 50);
    assert.strictEqual(recent.list()[0].name, '改名');
  });

  await test('診断ログ: 個人に関わる部分を伏せ、重要な記録を残す', async () => {
    const clean = createSanitizer({ voiceNames: ['閣下', 'v'], userName: 'taro', hostName: 'TARO-PC' });
    const cases = {
      'C:\\Users\\Taro Yamada\\AppData\\x.js': 'C:\\Users\\[ユーザー]\\AppData\\x.js',
      '{"d":"C:\\\\Users\\\\other\\\\a"}': '{"d":"C:\\\\Users\\\\[ユーザー]\\\\a"}',
      'speech synthesis started: voice=v format=wav': 'speech synthesis started: voice=[声] format=wav',
      'ジョブ開始 (1): voice=ある 声, start=0s': 'ジョブ開始 (1): voice=[声], start=0s',
      'saved /app/voices/消した声.wav': 'saved /app/voices/[声].wav',
      '声は閣下です v5 taro@example.com TARO-PC taro': '声は[声]です v5 [メールアドレス] [PC名] [ユーザー]',
      'see https://youtu.be/abcdefghijk?t=1 [youtube] abcdefghijk: unavailable': 'see [YouTube の URL] [youtube] [動画]: unavailable',
      '応答エラー (422): {"input":"秘密の\\"本文': '応答エラー (422): {"input":"[省略]"',
      'PCI\\VEN_10DE&DEV_2B85&REV_A1\\F24596CF4E2D': 'PCI\\VEN_10DE&DEV_2B85&REV_A1\\[省略]',
      '"PCI\\\\VEN_8086&DEV_1\\\\3&115&0&10"': '"PCI\\\\VEN_8086&DEV_1\\\\[省略]"',
      'token hf_abcdefghijklmnopqrstu': 'token [トークン]',
    };
    for (const [from, to] of Object.entries(cases)) assert.equal(clean(from), to);

    const dir = path.join(tmpDir, 'diag');
    const logger = new RingLogger(50);
    logger.error('最初のエラー');
    logger.info(`読んだ文「${privateText('秘密\u2063のコメント')}」`);
    for (let i = 0; i < 80; i++) logger.info(`[TTS] 定型${i}`);
    const cm = new ConfigManager({ pluginDir: dir, initialData: {
      voice: '秘密の声', styleCaption: '秘密の指示', voiceRules: { users: [{ userId: 'secret-id', name: '秘密の人' }] },
    } });
    const tc = new TtsClient({ voicesDir: path.join(dir, 'voices'), logger });
    fs.writeFileSync(path.join(dir, 'voices', '秘密の声.wav'), makeDummyWav());
    const sm = new ServerManager({ pluginDir: dir, configManager: cm, logger, ttsClient: tc });
    sm.lastError = '秘密の声 を読み込めません';
    const ap = new AudioPlayer({ pluginDir: dir, configManager: cm, ttsClient: tc, serverManager: sm, logger });
    ap.recordLatency({ synthMs: 600, queueWaitMs: 1, totalMs: 1601, text: '秘密の本文', timing: { playMs: 1000 } });
    const report = await buildDiagnosticsReport({
      pluginDir: dir, configManager: cm, serverManager: sm, audioPlayer: ap, ttsClient: tc, logger, version: '9.9.9',
      hardwareDetector: { getCached: () => { throw new Error('検出失敗'); } },
    });
    assert.ok(!/秘密|secret-id/.test(report), '本文・声・人の名前を含まない');
    assert.ok(!report.includes('\u2063'));
    for (const s of ['9.9.9', '最初のエラー', '定型79', '取得できませんでした: 検出失敗', '[声] を読み込めません', 'いちばん長い工程: 再生の開始（62%）', '[超過] 5文字 前のコメント待ち 1ms / 合成（内訳なし） 600ms / 再生の開始 1000ms']) assert.ok(report.includes(s), s);
    assert.ok(!report.includes('定型5\r\n'), '古い定型の記録は残さない');
    assert.ok(report.indexOf('最初のエラー') < report.indexOf('定型79'));
    ap.destroy();
  });

  await test('応答時間の解析: 工程への分解・ログとの突き合わせ・原因の判定', async () => {
    const log = (bytes) => [
      'INFO:irodori_openai_tts.app:speech synthesis started: model=irodori-tts voice=v format=wav chars=23',
      'INFO:irodori_openai_tts.app:irodori runtime: [runtime] start synthesize model_device=cuda seconds=None steps=40',
      'INFO:irodori_openai_tts.app:irodori runtime: [runtime] tokenize_text: 1.7 ms',
      'INFO:irodori_openai_tts.app:irodori runtime: [runtime] prepare_reference: 20.0 ms',
      'INFO:irodori_openai_tts.app:irodori runtime: [runtime] predict_duration: 8.3 ms',
      'INFO:irodori_openai_tts.app:irodori runtime: [runtime] sample_rf: 100.0 ms',
      'INFO:irodori_openai_tts.app:irodori runtime: [runtime] decode_latent (sequential): 300.0 ms',
      'INFO:irodori_openai_tts.app:irodori runtime: [runtime] silentcipher_watermark: 50.0 ms',
      'INFO:irodori_openai_tts.app:irodori runtime: [runtime] total_to_decode: 0.480 s',
      `INFO:irodori_openai_tts.app:speech synthesis completed: elapsed=0.49s audio_seconds=0.84 bytes=${bytes} seed=42`,
    ];
    const collector = new StageCollector();
    log(100).forEach((l) => collector.add(l, 1000));
    assert.equal(collector.find(101, 1000), null);
    assert.equal(collector.find(100, 9000), null, '離れた時刻の同じ長さの音声とは結び付けない');
    const stages = collector.find(100, 1005);
    assert.deepEqual(splitSteps({ totalMs: 700, synthMs: 500, serverMs: 50, playMs: 30, stages }), {
      server: 50, queue: 120, reference: 20, duration: 10, sample: 100, decode: 300, watermark: 50, other: 20, play: 30,
    });
    assert.deepEqual(splitSteps({ totalMs: 100, synthMs: 90, serverMs: 999, pauseMs: 999 }), { server: 10, synth: 90 }, '合計を超えない');

    const entry = (steps, queued = false) => {
      const totalMs = Object.values(steps).reduce((a, b) => a + b, 0);
      return { steps, totalMs, queued, withinTarget: totalMs <= 1000 };
    };
    const slow = [entry({ sample: 100, decode: 1200 }), entry({ sample: 200, decode: 100 }), entry({ queue: 5000, sample: 100 }, true)];
    const result = analyzeLatency(slow, { device: 'dgpu', codecDevice: 'cpu' });
    assert.equal(result.initial.main, 'decode');
    assert.match(result.initial.advice, /デコーダー実行デバイス/);
    assert.equal(result.over.count, 1);
    assert.equal(result.queued.main, 'queue');
    assert.match(analyzeLatency([entry({ sample: 2000 })], { device: 'dgpu', fastModel: false }).initial.advice, /4ステップ/);

    // 音声より後にログが届いても、次に見たときには内訳が入る
    const sm = new EventEmitter();
    Object.assign(sm, { state: 'starting', activeBackend: 'wsl3', effectiveDevice: 'dgpu', getBaseUrl: () => '' });
    const cm = new ConfigManager({ pluginDir: path.join(tmpDir, 'steps'), initialData: {} });
    const wav = makeDummyWav();
    const ap = new AudioPlayer({
      pluginDir: tmpDir, configManager: cm, serverManager: sm, logger: new RingLogger(20),
      ttsClient: { async synthesize() { return { buffer: wav, synthMs: 500 }; } },
    });
    ap._playOnPc = async (buf, volume, started) => started();
    ap.enqueue('起動中に届いた');
    await new Promise((r) => setTimeout(r, 120));
    sm.state = 'ready';
    await new Promise((r) => setTimeout(r, 250));
    ap.latencyHistory[0].totalMs += 500; // 模擬の合成は待たずに返るため、その分を足す
    assert.ok(ap.getLatencyStats().last.steps.synth);
    log(wav.length).forEach((l) => sm.emit('serverLine', l));
    const { steps, main } = ap.getLatencyStats().last;
    assert.equal(steps.decode, 300);
    assert.equal(main, 'decode');
    assert.ok(steps.server >= 100 && !steps.synth, JSON.stringify(steps));
    for (const [checkpoint, slow] of [
      ['Aratako/Irodori-TTS-v5-Small', true], ['Aratako/Irodori-TTS-v5-Small-Quantized/int8-weight-only', true],
      ['Aratako/Irodori-TTS-v5-Small-MF', false], ['dena-ai/Irodori-TTS-v5-Small-PDD-4step', false],
    ]) {
      sm.modelSetup = { checkpoint, codecDevice: 'cuda' };
      ap.latencyHistory[0].timing.stages = { sample: 400 };
      assert.equal(ap.getLatencyStats().analysis.initial.advice.includes('ステップ数の多い'), slow, checkpoint);
    }
    ap.destroy();
  });

  await test('updater: 確認・照合・入れ替え・復元（声と設定は残す）', async () => {
    const makeZip = (files) => {
      const locals = [];
      const centrals = [];
      let offset = 0;
      for (const [name, text] of Object.entries(files)) {
        const nameBuf = Buffer.from(name);
        const raw = Buffer.from(text);
        const data = zlib.deflateRawSync(raw);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(nameBuf.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(8, 10);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(raw.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42);
        locals.push(local, nameBuf, data);
        centrals.push(central, nameBuf);
        offset += 30 + nameBuf.length + data.length;
      }
      const dir = Buffer.concat(centrals);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(Object.keys(files).length, 10);
      end.writeUInt32LE(dir.length, 12);
      end.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, dir, end]);
    };
    const tree = (v) => Object.fromEntries(MANAGED_ENTRIES.map((e) => [
      /^(src|ui|scripts|docker)$/.test(e) ? `${e}/a.txt` : e,
      e === 'package.json' ? JSON.stringify({ version: v }) : v,
    ]));
    const dir = path.join(tmpDir, 'upd');
    for (const [name, text] of Object.entries({ ...tree('1.0.0'), 'src/old.txt': 'x', 'state.json': 'keep', 'voices/me.wav': 'keep' })) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), text);
    }
    const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');

    let zip = makeZip(Object.fromEntries(Object.entries(tree('1.10.0')).map(([k, v]) => [`onecom-irodori/${k}`, v])));
    let digest = crypto.createHash('sha256').update(zip).digest('hex');
    const base = 'https://github.com/Maximilian2022/onecomme-irodori-plugin/releases/download/v1.10.0/';
    const fetchImpl = async (url) => (url.includes('api.github.com')
      ? Response.json({ tag_name: 'v1.10.0', body: 'notes', assets: [{ name: 'onecomme-irodori-plugin-v1.10.0.zip', browser_download_url: `${base}x.zip`, digest: `sha256:${digest}` }] })
      : new Response(zip));
    const up = new Updater({ pluginDir: dir, logger: new RingLogger(20), fetchImpl });
    assert.equal((await up.check()).available, true);
    assert.equal(read('src/a.txt'), '1.0.0'); // 確認だけでは何も変えない

    const good = digest;
    digest = '0'.repeat(64);
    await assert.rejects(up.apply(), /ハッシュ値が一致しない/);
    assert.equal(read('src/a.txt'), '1.0.0');
    digest = good;

    // 途中で失敗したら元の版に戻る
    const rename = fs.renameSync;
    fs.renameSync = (a, b) => { if (String(a).includes('staging') && String(a).endsWith('package.json')) throw new Error('locked'); return rename(a, b); };
    try { await assert.rejects(up.apply(), /元の版に戻しました/); } finally { fs.renameSync = rename; }
    assert.equal(read('src/a.txt') + read('package.json'), '1.0.0{"version":"1.0.0"}');
    assert.ok(fs.existsSync(path.join(dir, 'src/old.txt')));

    const applied = await up.apply();
    assert.equal(applied.restartRequired, true);
    assert.equal(applied.available, false);
    assert.equal(applied.previous, '1.0.0');
    assert.equal(read('src/a.txt'), '1.10.0');
    assert.equal(fs.existsSync(path.join(dir, 'src/old.txt')), false);
    assert.equal(read('state.json') + read('voices/me.wav'), 'keepkeep');
    // わんコメは全階層の plugin.js を起動するため、本体の1つだけでなければならない
    const pluginFiles = () => fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => path.basename(f) === 'plugin.js');
    assert.deepEqual(pluginFiles(), ['plugin.js']);

    const back = await up.rollback();
    assert.equal(back.installed, '1.0.0');
    // 自分で前に戻した版は自動では入れ直さず、さらに新しい版は入れる
    assert.equal(await up.applyOnStartup(), false);
    assert.equal(read('plugin.js'), '1.0.0');
    assert.equal(back.previous, '1.10.0');
    assert.deepEqual(pluginFiles(), ['plugin.js']);
    assert.equal(read('plugin.js'), '1.0.0');

    // v1.1.1 以前が残した退避を無害化し、復元と、退避側に登録された声は残す
    const old = path.join(dir, 'runtime/update/previous');
    for (const [name, text] of Object.entries({ ...tree('0.9.0'), 'state.json': 'old', 'voices/new.wav': 'new', 'voices/me.wav': 'old' })) {
      fs.mkdirSync(path.dirname(path.join(old, name)), { recursive: true });
      fs.writeFileSync(path.join(old, name), text);
    }
    assert.equal(pluginFiles().length, 2);
    disarmOldBackups(dir);
    disarmOldBackups(dir);
    assert.deepEqual(pluginFiles(), ['plugin.js']);
    assert.equal(fs.existsSync(old), false);
    assert.equal(read('voices/new.wav') + read('voices/me.wav') + read('state.json'), 'newkeepkeep');
    assert.equal(up.getStatus().previous, '0.9.0');
    await up.rollback();
    assert.equal(read('plugin.js') + read('src/a.txt'), '0.9.00.9.0');
    await up.rollback();
    assert.ok(fs.existsSync(path.join(dir, 'src/old.txt')));

    assert.ok(compareVersions('v1.10.0', '1.9.9') > 0);
    assert.throws(() => readZip(makeZip({ 'onecom-irodori/../../evil.js': 'x' })), /不正なパス/);
    const offline = new Updater({ pluginDir: dir, logger: new RingLogger(20), fetchImpl: async () => { throw new Error('offline'); } });
    assert.equal((await offline.check()).available, false);
    assert.equal(await offline.applyOnStartup(), false);
    const slow = new Updater({ pluginDir: dir, logger: new RingLogger(20), fetchImpl: () => new Promise(() => {}) });
    assert.equal(await slow.applyOnStartup(20), false, '回線が遅いときは待ち続けない');
    fs.mkdirSync(path.join(dir, '.git'));
    await assert.rejects(up.apply(), /Git/);
  });

  await test('更新の反映: わんコメを再起動せずに読み直し、失敗したら前の版へ戻す', async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const dir = path.join(tmpDir, 'reload');
    const staging = path.join(dir, 'runtime', 'update', 'staging');
    // 9.0.1 を導入済み、9.0.0 を「1つ前の版」として用意する
    for (const [base, version, rename] of [[dir, '9.0.0', (x) => x], [staging, '9.0.1', storedName]]) {
      for (const entry of MANAGED_ENTRIES) {
        fs.cpSync(path.join(root, entry), path.join(base, rename(entry)), { recursive: true });
      }
      const pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
      fs.writeFileSync(path.join(base, 'package.json'), JSON.stringify({ ...pkg, version }));
    }
    new Updater({ pluginDir: dir, logger: new RingLogger(5) })._swap(staging);

    // わんコメと同じ読み込み方: require した後、plugin.js の記憶だけを消す
    const load = () => {
      const file = fs.realpathSync(path.join(dir, 'plugin.js'));
      const loaded = require(file);
      delete require.cache[file];
      return loaded;
    };
    const held = load();
    const store = { store: { webPort: 18798, autoStartServer: false, checkUpdates: false, playbackTarget: 'browser', firstGuideShown: true }, get() { return this.store; }, set(v) { this.store = v; } };
    const base = 'http://127.0.0.1:18798';
    // 止めた版への接続を使い回さないよう、毎回新しく接続する
    const call = (method, url) => new Promise((resolve, reject) => {
      http.request(base + url, { method, agent: false }, async (res) => {
        const chunks = [];
        for await (const c of res) chunks.push(c);
        resolve([res.statusCode, Buffer.concat(chunks).toString('utf8')]);
      }).on('error', reject).end();
    });
    const rollback = () => call('POST', '/api/update/rollback');
    const waitFor = async (version) => {
      for (let i = 0; i < 100; i++) {
        if (held.version === version) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.fail(`${version} に切り替わらない（${held.version}）`);
    };
    const listeners = process.listenerCount('exit');

    try {
      await held.init({ dir, store });
      assert.equal(held.version, '9.0.1');
      const [status, body] = await rollback();
      assert.equal(status, 200, body);
      assert.equal(JSON.parse(body).reloading, true);
      await waitFor('9.0.0');
      assert.equal((await held.request({ method: 'GET' })).response.version, '9.0.0', 'わんコメが持つオブジェクトから新しい版が応答する');
      assert.equal(held.url, `${base}/`);
      await rollback();
      await waitFor('9.0.1');

      // 壊れた版へ切り替えようとしたら、動いていた版に戻る
      fs.writeFileSync(path.join(dir, 'runtime', 'update', 'rollback', 'src', 'tts-client.js'), '壊れた {');
      await rollback();
      let notice = '';
      for (let i = 0; i < 100 && !notice; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const page = await call('GET', '/api/diagnostics').catch(() => null);
        notice = page && page[1].includes('前の版に戻しました');
      }
      assert.ok(notice);
      assert.equal(held.version, '9.0.1');
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '9.0.1');
      assert.equal(process.listenerCount('exit') - listeners, 1, '終了時の処理が重ならない');

      // わんコメの「再読み込み」: 入れ替え後の src が使われる
      await held.destroy();
      fs.appendFileSync(path.join(dir, 'src', 'config.js'), '\nmodule.exports.DEFAULT_CONFIG.reloadMark = 1;\n');
      assert.equal(load().defaultState.reloadMark, 1);

      // 読み直しの途中で停止されたら、起動したままにしない
      await held.init({ dir, store });
      fs.rmSync(path.join(dir, 'runtime', 'update', 'rollback', 'src'), { recursive: true });
      fs.cpSync(path.join(root, 'src'), path.join(dir, 'runtime', 'update', 'rollback', 'src'), { recursive: true });
      await rollback();
      await new Promise((r) => setTimeout(r, 110));
      await held.destroy();
      await new Promise((r) => setTimeout(r, 1500));
      await assert.rejects(call('GET', '/api/config'));
    } finally {
      await held.destroy();
    }
  });

  await test('起動時に設定画面を開く: 設定・初回だけの案内・開いている場合', async () => {
    const run = async ({ config = {}, voices = [{}], state = 'ready', uiSeen = false }) => {
      const cm = new ConfigManager({ pluginDir: path.join(tmpDir, crypto.randomUUID()), initialData: config });
      const opened = [];
      scheduleOpenUi({
        configManager: cm, ttsClient: { listVoices: () => voices }, serverManager: { state },
        webServer: { uiSeen, getBaseUrl: () => 'http://127.0.0.1:1' }, logger: new RingLogger(5),
        open: (url) => opened.push(url), waitMs: 0,
      });
      await new Promise((r) => setTimeout(r, 20));
      return [opened.length, cm.get().firstGuideShown];
    };
    assert.deepEqual(await run({}), [0, false], '初期設定では開かない');
    assert.deepEqual(await run({ config: { openUiOnStart: true } }), [1, false]);
    assert.deepEqual(await run({ config: { openUiOnStart: true }, uiSeen: true }), [0, false], '開いていれば開かない');
    assert.deepEqual(await run({ voices: [] }), [1, true], '声が未登録なら1回だけ開く');
    assert.deepEqual(await run({ voices: [], config: { firstGuideShown: true } }), [0, true]);
    assert.deepEqual(await run({ state: 'not_installed' }), [1, true]);
  });

  await test('起動時の片付け: 残った一時音声だけを消す', () => {
    const dir = path.join(tmpDir, 'stale');
    const temp = path.join(dir, 'temp');
    const wav = () => `onecom-irodori-${crypto.randomUUID()}.wav`;
    const [old, recent] = [wav(), wav()];
    const files = {
      [path.join(temp, old)]: true,
      [path.join(temp, recent)]: false,
      [path.join(temp, 'onecom-irodori-memo.wav')]: true,
      [path.join(temp, 'other.wav')]: true,
      [path.join(dir, 'runtime', 'voice-input', 'job', 'input.wav')]: true,
      [path.join(dir, 'voices', 'me.wav')]: true,
    };
    const past = new Date(Date.now() - 3600 * 1000);
    for (const [file, isOld] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
      if (isOld) fs.utimesSync(file, past, past);
    }
    fs.utimesSync(path.join(dir, 'runtime', 'voice-input', 'job'), past, past);
    assert.equal(removeStaleAudio(dir, temp), 2);
    assert.deepEqual(fs.readdirSync(temp).sort(), [recent, 'onecom-irodori-memo.wav', 'other.wav'].sort());
    assert.deepEqual(fs.readdirSync(path.join(dir, 'runtime', 'voice-input')), []);
    assert.ok(fs.existsSync(path.join(dir, 'voices', 'me.wav')));
    assert.equal(removeStaleAudio(path.join(dir, 'none'), path.join(dir, 'none')), 0);
  });

  await test('モデルとデコーダー: GPU に合う組み合わせ・PDD の起動・設定の移行', () => {
    const { resolveModelSetup, MODEL_PRESETS, CODEC_PRESETS } = require('../src/config.js');
    const model = (id) => MODEL_PRESETS.find((m) => m.id === id).hfCheckpoint;
    const codec = (id) => CODEC_PRESETS.find((m) => m.id === id).codecRepo;
    const setup = (server, gpu) => {
      const r = resolveModelSetup({ codecRepo: codec('fast'), codecDevice: 'auto', ...server }, gpu);
      return [r.codecRepo === codec('standard') ? 'standard' : 'fast', r.codecDevice, r.notes.length].join();
    };
    const big = { cuda: true, memoryMiB: 32607 };
    const small = { cuda: true, memoryMiB: 8188 };
    assert.equal(setup({}, big), 'fast,cuda,0');
    assert.equal(setup({}, small), 'fast,cpu,0');
    assert.equal(setup({ codecDevice: 'cuda' }, small), 'fast,cuda,0');
    assert.equal(setup({ codecDevice: 'cpu' }, big), 'fast,cpu,0');
    assert.equal(setup({ codecDevice: 'cuda' }, {}), 'fast,cpu,0');
    assert.equal(setup({ codecRepo: codec('standard') }, small), 'standard,cuda,0');
    assert.equal(setup({ codecRepo: codec('standard') }, { igpu: true }), 'fast,xpu,1');
    assert.equal(setup({ codecRepo: codec('standard'), codecDevice: 'cpu' }, big), 'fast,cpu,1');
    assert.equal(resolveModelSetup({ hfCheckpoint: model('v5-small-int8') }, { igpu: true }).checkpoint, model('v5-small-mf'));
    assert.equal(resolveModelSetup({ hfCheckpoint: model('v5-small-int8') }, big).checkpoint, model('v5-small-int8'));

    const dir = path.join(tmpDir, 'models');
    const cm = new ConfigManager({ pluginDir: dir, initialData: { server: { backend: 'wsl3', hfCheckpoint: model('v5-small-pdd4') } } });
    const sm = new ServerManager({ pluginDir: dir, configManager: cm, logger: new RingLogger(20) });
    const hw = { dgpus: [{ name: 'NVIDIA GeForce RTX 5090', memoryMiB: 32607 }], igpus: [], vulkanDevices: [] };
    const wsl3 = { sac: { state: 'on' }, wsl3: { available: true, wslcPath: 'wslc.exe', imageBuilt: true } };
    const plan = sm.resolveExecutionPlan(cm.get(), hw, { installed: false }, wsl3);
    assert.ok(plan.args.includes('IRODORI_CODEC_DEVICE=cuda'));
    assert.ok(plan.args.some((a) => a.endsWith('scripts:/app/plugin-scripts')));
    assert.equal(plan.args[plan.args.indexOf('onecom-irodori:latest') + 1], '/app/plugin-scripts/irodori_server.py');
    const prepare = sm.buildWsl3RunArgs(cm.get(), hw, true, true);
    assert.equal(prepare.at(-1), '/app/plugin-scripts/prepare_models.py');
    assert.equal(prepare.filter((a) => a === '--entrypoint').length, 1);
    const native = cm.update({ server: { backend: 'irodori-server' } }).config;
    const nativePlan = sm.resolveExecutionPlan(native, hw, { installed: true });
    assert.ok(nativePlan.args[0].endsWith('irodori_server.py') && !nativePlan.args.includes('-m'));
    assert.equal(nativePlan.env.IRODORI_CODEC_DEVICE, 'cuda');

    const saved = (data) => new ConfigManager({ pluginDir: path.join(dir, 'x'), initialData: data }).get().server.codecDevice;
    assert.equal(saved({ server: { codecDevice: 'cpu' } }), 'auto');
    assert.equal(saved({ server: { codecDevice: 'cuda' } }), 'cuda');
    assert.equal(saved({ settingsRevision: 1, server: { codecDevice: 'cpu' } }), 'cpu');
  });

  await test('まっさらな PC: PowerShell 7 の検出と WSL 3 の導入', async () => {
    const saved = { ProgramFiles: process.env.ProgramFiles, LOCALAPPDATA: process.env.LOCALAPPDATA, PATH: process.env.PATH };
    const lstat = fs.lstatSync;
    try {
      const alias = path.join(tmpDir, 'local', 'Microsoft', 'WindowsApps', 'pwsh.exe');
      Object.assign(process.env, { ProgramFiles: tmpDir, LOCALAPPDATA: path.join(tmpDir, 'local'), PATH: '' });
      // MSIX 版の実体は existsSync では見えないため、lstat だけで判断する
      fs.lstatSync = (p, ...rest) => { if (p === alias) return {}; if (String(p).endsWith('pwsh.exe')) throw new Error('ENOENT'); return lstat(p, ...rest); };
      assert.equal(findPwsh(), alias);
      fs.lstatSync = () => { throw new Error('ENOENT'); };
      assert.equal(findPwsh(), '');
    } finally {
      fs.lstatSync = lstat;
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    // Windows PowerShell 5.1 は BOM がないと日本語を読み違える
    const script = fs.readFileSync(new URL('../scripts/install-wsl3.ps1', import.meta.url), 'utf8');
    assert.equal(script.charCodeAt(0), 0xFEFF);
    if (process.platform !== 'win32') return;
    const dir = path.join(tmpDir, 'wsl3-install');
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    const mgr = new Wsl3SetupManager({ pluginDir: dir, configManager: null, sacDetector: null, logger: new RingLogger(20) });
    for (const [code, ok, message] of [[0, true, /使えるように/], [1, false, /導入できません/], [2, false, /再起動/]]) {
      fs.writeFileSync(path.join(dir, 'scripts', 'install-wsl3.ps1'), `exit ${code}`);
      const result = await mgr.runWslUpdate();
      assert.equal(result.ok, ok);
      assert.match(result.message, message);
    }
  });

  await test('venv の作り直し: 失敗したら元へ戻し、SAC有効時は実行しない', async () => {
    const dir = path.join(tmpDir, 'venv');
    const venv = path.join(dir, 'runtime', 'Irodori-TTS-Server', '.venv');
    const extractor = path.join(dir, 'runtime', 'extractor-venv');
    const install = (mark) => {
      for (const [d, probe] of [[venv, 'irodori_tts'], [extractor, 'audio_separator']]) {
        fs.mkdirSync(path.join(d, 'Lib', 'site-packages', probe), { recursive: true });
        fs.writeFileSync(path.join(d, 'mark'), mark);
      }
    };
    install('old');
    const sac = { state: 'off' };
    const mgr = new Wsl3SetupManager({ pluginDir: dir, configManager: null, sacDetector: { detect: async () => ({ sac }) }, logger: new RingLogger(20) });
    mgr._resolvePwsh = () => 'pwsh.exe';
    const run = async (script) => {
      mgr._runSetupScript = script;
      let job;
      await new Promise((resolve, reject) => { mgr.startVenvRebuild({ afterFinish: resolve }).then((j) => { job = j; }, reject); });
      return job;
    };
    const mark = () => fs.readFileSync(path.join(venv, 'mark'), 'utf8') + fs.readFileSync(path.join(extractor, 'mark'), 'utf8');

    assert.equal((await run(async () => { fs.mkdirSync(venv, { recursive: true }); return 1; })).status, 'error');
    assert.equal(mark(), 'oldold');
    assert.equal((await run(async () => 0)).status, 'error'); // 終了コード0でも中身が無ければ失敗とみなす
    assert.equal(mark(), 'oldold');
    assert.equal((await run(async () => { install('new'); return 0; })).status, 'completed');
    assert.equal(mark(), 'newnew');
    assert.equal(fs.existsSync(`${venv}.old`), false);
    sac.state = 'on';
    await assert.rejects(mgr.startVenvRebuild(), /Smart App Control/);
    assert.equal(mark(), 'newnew');
  });

  await test('audio-player: 合成中のクリア・起動待ち・無制限キュー・初動評価', async () => {
    const cm = new ConfigManager({ pluginDir: path.join(tmpDir, 'ap2') });
    const server = { state: 'starting', activeBackend: 'wsl3', getBaseUrl: () => '' };
    const ttsClient = { synthesize: () => new Promise((r) => setTimeout(() => r({ buffer: makeDummyWav(), synthMs: 50 }), 50)) };
    const ap = new AudioPlayer({ pluginDir: tmpDir, configManager: cm, ttsClient, serverManager: server, logger: new RingLogger(50) });
    let played = 0;
    ap._playOnPc = async (_b, _v, onStarted) => { played += 1; onStarted(); };

    for (let i = 0; i < 12; i++) ap.enqueue(`コメント${i}`);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(played, 0);
    server.state = 'ready';
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(played, 12);
    assert.equal(ap.getLatencyStats().initialCount, 1);

    ap.enqueue('消去対象');
    setTimeout(() => ap.clearQueue(), 20);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(played, 12);
    ap.destroy();
  });

  // 10. ローカルAPIの保護と、SSE接続中の停止
  await test('web-server: 他サイトからの操作を拒否・SSE接続中でも停止できる', async () => {
    const dir = path.join(tmpDir, 'sec');
    const logger = new RingLogger(20);
    const cm = new ConfigManager({ pluginDir: dir, initialData: { webPort: 18793 } });
    const tc = new TtsClient({ voicesDir: path.join(dir, 'voices'), logger });
    const sm = new ServerManager({ pluginDir: dir, configManager: cm, logger, ttsClient: tc });
    const ap = new AudioPlayer({ pluginDir: dir, configManager: cm, ttsClient: tc, serverManager: sm, logger });
    const ws = new WebServer({ pluginDir: dir, configManager: cm, serverManager: sm, ttsClient: tc, audioPlayer: ap, logger });
    const base = await ws.start();
    const post = (headers) => fetch(`${base}/api/config`, {
      method: 'POST', headers, body: JSON.stringify({ server: { speechExePath: 'evil.exe' } }),
    });
    assert.equal((await post({ Origin: 'https://evil.example', 'Content-Type': 'text/plain' })).status, 403);
    assert.equal((await post({ Origin: 'null', 'Content-Type': 'text/plain' })).status, 403);
    assert.equal(cm.get().server.speechExePath, '');
    assert.equal((await post({ Origin: base, 'Content-Type': 'application/json' })).status, 200);
    const rebound = await new Promise((resolve) => {
      http.get(`${base}/api/config`, { headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
    });
    assert.equal(rebound, 403);

    // 読み上げの操作は GET でも呼べるが、他サイトからは断る
    const control = (action, headers = {}) => fetch(`${base}/api/queue/${action}`, { headers });
    assert.equal((await (await control('toggle')).json()).queue.paused, true);
    assert.equal((await control('toggle', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal(ap.paused, true);
    assert.equal((await (await control('resume')).json()).queue.paused, false);
    assert.equal((await (await control('skip')).json()).skipped, false);
    assert.equal((await control('constructor')).status, 404);

    const sse = await fetch(`${base}/api/player/events`);
    sse.body.getReader().read().catch(() => {});
    const t0 = Date.now();
    await ws.stop();
    assert.ok(Date.now() - t0 < 1000);
    ap.destroy();
  });

  await test('回帰: speech.exe の起動を SAC に拒否されても止まらず、失敗時は理由を表示', async () => {
    const childProcess = require('node:child_process');
    const modules = ['utils', 'hardware-detector'].map((m) => require.resolve(`../src/${m}.js`));
    const saved = modules.map((m) => require.cache[m]);
    const original = childProcess.execFile;
    // Windows は拒否を callback ではなく、その場の例外 (spawn UNKNOWN) で返す
    childProcess.execFile = () => { throw new Error('spawn UNKNOWN'); };
    try {
      modules.forEach((m) => delete require.cache[m]);
      const { HardwareDetector: Fresh } = require('../src/hardware-detector.js');
      const hw = await new Fresh().detectHardware({ speechExePath: process.execPath });
      assert.deepEqual(hw.vulkanDevices, []);
    } finally {
      childProcess.execFile = original;
      modules.forEach((m, i) => { if (saved[i]) require.cache[m] = saved[i]; else delete require.cache[m]; });
    }

    const dir = path.join(tmpDir, 'sac-spawn');
    const cm = new ConfigManager({ pluginDir: dir, initialData: { ttsPort: 1, webPort: 18794, server: { backend: 'wsl3' } } });
    let checkedExe = null;
    const hardwareDetector = {
      getCached: () => null,
      detectHardware: async ({ speechExePath }) => { checkedExe = speechExePath; throw new Error('spawn UNKNOWN'); },
    };
    const logger = new RingLogger(20);
    const sm = new ServerManager({ pluginDir: dir, configManager: cm, logger, hardwareDetector });
    await sm.start();
    assert.equal(checkedExe, '');
    assert.equal(sm.state, 'error');
    assert.match(sm.lastError, /spawn UNKNOWN/);

    const tc = new TtsClient({ voicesDir: path.join(dir, 'voices'), logger });
    const ap = new AudioPlayer({ pluginDir: dir, configManager: cm, ttsClient: tc, serverManager: sm, logger });
    const ws = new WebServer({ pluginDir: dir, configManager: cm, serverManager: sm, ttsClient: tc, audioPlayer: ap, logger });
    const base = await ws.start();
    try {
      const res = await fetch(`${base}/api/test-speech`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'テスト' }),
      });
      assert.equal(res.status, 503);
      assert.match((await res.json()).error, /動いていません/);
    } finally {
      await ws.stop();
    }
  });

  await test('セットアップでのモデル準備・録音とファイルの雑音除去', async () => {
    const dir = path.join(tmpDir, 'prepare');
    const cm = new ConfigManager({ pluginDir: dir, initialData: { webPort: 18795, server: { backend: 'wsl3' } } });
    const logger = new RingLogger(50);
    const sm = new ServerManager({ pluginDir: dir, configManager: cm, logger });

    // 準備用のコンテナは、本番と別名・ポート非公開・同じ合成設定で動かす
    const live = sm.buildWsl3RunArgs(cm.get(), null, true);
    const prep = sm.buildWsl3RunArgs(cm.get(), null, true, true);
    assert.equal(prep[prep.indexOf('--name') + 1], 'onecom-irodori-tts-setup');
    assert.ok(!prep.includes('-p') && prep.includes('--gpus'));
    assert.equal(prep.at(-1), '/app/plugin-scripts/prepare_models.py');
    const settings = (args) => args.filter((v) => v.startsWith('IRODORI_'));
    assert.deepEqual(settings(prep), settings(live));

    const mgr = new Wsl3SetupManager({ pluginDir: process.cwd(), configManager: cm, sacDetector: null, logger });
    const job = { percent: 50, message: '', lastLogLine: '' };
    const run = (code) => mgr._prepareModels(containerRuntime('wsl3', process.execPath), ['-e', code], job, (l) => { job.lastLogLine = l; });
    assert.equal(await run("console.log('PREPARE:100:完了')"), '');
    assert.deepEqual([job.percent, job.message], [99, '完了']);
    assert.equal(await run("console.log('PREPARE_ERROR:通信エラー');process.exit(1)"), '通信エラー');

    const tc = new TtsClient({ voicesDir: path.join(dir, 'voices'), logger });
    const ap = new AudioPlayer({ pluginDir: dir, configManager: cm, ttsClient: tc, serverManager: sm, logger });
    const yt = new YoutubeExtractor({ pluginDir: dir, configManager: cm, logger });
    const ws = new WebServer({ pluginDir: dir, configManager: cm, serverManager: sm, ttsClient: tc, audioPlayer: ap, youtubeExtractor: yt, logger });
    const base = await ws.start();
    const upload = () => fetch(`${base}/api/voices/upload?name=mic&ext=.wav&select=1&clean=1`, { method: 'POST', body: makeDummyWav() });
    try {
      // 除去の環境が無いときは、元の音声のまま登録して知らせる
      const plain = await (await upload()).json();
      assert.equal(plain.voice.id, 'mic');
      assert.match(plain.warning, /元の音声のまま/);

      yt.canExtract = () => true;
      let received = null;
      yt.buildExtractCommand = (o) => {
        received = { file: o.inputFile, bytes: fs.readFileSync(o.inputFile).length, removeBgm: o.removeBgm };
        return { mode: 'native', command: process.execPath, args: ['-e', ''] };
      };
      const started = await upload();
      assert.equal(started.status, 202);
      let cur = (await started.json()).job;
      while (cur.status === 'running') {
        await new Promise((r) => setTimeout(r, 50));
        cur = (await (await fetch(`${base}/api/voices/youtube/${cur.id}`)).json()).job;
      }
      assert.equal(cur.status, 'completed');
      assert.equal(received.bytes, makeDummyWav().length);
      assert.equal(received.removeBgm, true);
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(!fs.existsSync(received.file)); // 録音の一時ファイルを残さない
    } finally {
      await ws.stop();
    }
  });

  await test('server-manager: 二重起動の防止・検出中の停止で起動を中止', async () => {
    const dir = path.join(tmpDir, 'race');
    const cm = new ConfigManager({ pluginDir: dir, initialData: { ttsPort: mockTtsPort, warmupOnStart: false } });
    let detections = 0;
    const hardwareDetector = {
      getCached: () => null,
      detectHardware: () => { detections += 1; return new Promise((r) => setTimeout(() => r(null), 80)); },
    };
    const sm = new ServerManager({ pluginDir: dir, configManager: cm, logger: new RingLogger(20), hardwareDetector });
    const first = sm.start();
    assert.equal(sm.start(), first);
    sm.stopSync();
    await first;
    assert.equal(sm.state, 'stopped');
    assert.equal(detections, 1);
    await sm.start();
    assert.equal(sm.state, 'ready');
  });

  await test('回帰: 絵文字の切り詰め・PDDのsteps・speech.cppの声・SAC検知', () => {
    assert.equal(preprocessText(`${'あ'.repeat(79)}👨‍👩‍👧😀`, DEFAULT_CONFIG), `${'あ'.repeat(79)}👨‍👩‍👧、以下略`);

    const tc = new TtsClient({ voicesDir: path.join(tmpDir, 'voices-reg'), logger: new RingLogger(5) });
    tc.saveVoiceFile('me', makeDummyWav(), '.mp3');
    const cfg = { ...DEFAULT_CONFIG, voice: 'me', numSteps: 4, server: { ...DEFAULT_CONFIG.server, speechModel: 'irodori-tts-v5-pdd2' } };
    const payload = tc.buildSpeechPayload('テスト', cfg, {}, 'speech-cpp');
    assert.equal(payload.voice, 'none');
    assert.equal('steps' in payload, false);
    assert.equal(tc.buildSpeechPayload('テスト', cfg, {}, 'wsl3').voice, 'me');

    assert.equal(detectSacBlockError('INFO: 127.0.0.1:4551 - "POST /v1/audio/speech"').blocked, false);
    assert.equal(detectSacBlockError('(os error 4551)').blocked, true);
    assert.equal(detectSacExitCode(3236495362).blocked, true); // 0xC0E90002
    assert.equal(detectSacExitCode(1).blocked, false);
  });
} finally {
  mockTtsServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n結果: ${results.length - failed.length} / ${results.length} PASS`);
process.exit(failed.length === 0 ? 0 : 1);
