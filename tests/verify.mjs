'use strict';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sanitizeVoiceId, parseTimeToSeconds, RingLogger } = require('../src/utils.js');
const { DEFAULT_CONFIG, ConfigManager, requiresServerRestart } = require('../src/config.js');
const { classifyGpu, parseSpeechDevicesOutput, selectVulkanDevice } = require('../src/hardware-detector.js');
const {
  parseSacRegistryOutput,
  detectSacBlockError,
  parseWslcVersion,
  parseWslcImagesJson,
} = require('../src/sac-detector.js');
const { ServerManager } = require('../src/server-manager.js');
const { TtsClient, preprocessText } = require('../src/tts-client.js');
const { AudioPlayer } = require('../src/audio-player.js');
const { YoutubeExtractor, isValidYoutubeUrl } = require('../src/youtube-extractor.js');
const { WebServer } = require('../src/web-server.js');
const plugin = require('../plugin.js');

function makeDummyWav() {
  const buf = Buffer.alloc(44 + 32);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + 32, 4);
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
  buf.writeUInt32LE(32, 40);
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
    assert.equal(cfg.server.codecDevice, 'cpu');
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

  // 4. ServerManager: 環境変数生成 & dGPU/iGPU/NPU/CPU 実行プラン解決
  await test('server-manager: buildEnv & resolveExecutionPlan (dGPU/iGPU/NPU/CPU)', () => {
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
      npus: [{ name: 'Intel(R) AI Boost', status: 'OK' }],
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

    const npuCfg = cm.update({ server: { computeDevice: 'npu', npuFallback: 'igpu', npuExternalUrl: '', npuCommand: '' } }).config;
    const planNpuFb = sm.resolveExecutionPlan(npuCfg, hw, bothInstalled);
    assert.equal(planNpuFb.fallbackUsed, true);
    assert.equal(planNpuFb.effectiveDevice, 'igpu');
    assert.equal(planNpuFb.activeBackend, 'speech-cpp');

    const npuExtCfg = cm.update({ server: { computeDevice: 'npu', npuExternalUrl: 'http://127.0.0.1:18090' } }).config;
    const planNpuExt = sm.resolveExecutionPlan(npuExtCfg, hw, bothInstalled);
    assert.equal(planNpuExt.activeBackend, 'custom-npu');
    assert.equal(planNpuExt.fallbackUsed, false);
    assert.equal(planNpuExt.externalUrl, 'http://127.0.0.1:18090');

    const cpuCfg = cm.update({ server: { backend: 'auto', computeDevice: 'cpu', npuExternalUrl: '' } }).config;
    const planCpu = sm.resolveExecutionPlan(cpuCfg, hw, bothInstalled);
    assert.equal(planCpu.activeBackend, 'speech-cpp');
    assert.equal(planCpu.effectiveDevice, 'cpu');
    assert.ok(planCpu.args.includes('CPU'));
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
      getCached: () => ({ dgpus: [{ name: 'RTX 5090' }], igpus: [{ name: 'Intel Graphics' }], npus: [{ name: 'Intel AI Boost' }], vulkanDevices: [] }),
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
      assert.equal(statusJson.hardware.npus[0].name, 'Intel AI Boost');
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
          warmupOnStart: false,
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

    const logger = new RingLogger(20);
    const cm = new ConfigManager({ pluginDir: path.join(tmpDir, 'wsl3-sm') });
    const sm = new ServerManager({ pluginDir: path.join(tmpDir, 'wsl3-sm'), configManager: cm, logger });
    const hw = { dgpus: [{ name: 'NVIDIA GeForce RTX 5090' }], igpus: [], npus: [], vulkanDevices: [] };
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
    assert.ok(ytCmd.args.includes('/opt/extractor-venv/bin/python'));
    assert.ok(ytCmd.args.includes('/app/voices/my_voice.wav'));
  });
} finally {
  mockTtsServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n結果: ${results.length - failed.length} / ${results.length} PASS`);
process.exit(failed.length === 0 ? 0 : 1);
