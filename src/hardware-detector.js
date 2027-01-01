'use strict';

const fs = require('fs');
const { resolvePowerShellExe, safeExecFile } = require('./utils');

/**
 * GPU名とベンダー名から dGPU / iGPU を分類する純粋関数
 * @param {string} name
 * @param {string} [vendor]
 * @returns {'dgpu' | 'igpu'}
 */
function classifyGpu(name, vendor = '') {
  const n = String(name || '').toLowerCase();
  const v = String(vendor || '').toLowerCase();

  // NVIDIA は常に dGPU 扱い（仮想アダプタ等を除く）
  if (n.includes('nvidia') || n.includes('geforce') || n.includes('quadro') || n.includes('rtx') || n.includes('gtx') || v.includes('nvidia')) {
    return 'dgpu';
  }
  // Intel Arc 専用GPU（A/Bシリーズ）は dGPU
  if (/\barc\b/.test(n) && (/\ba\d{3}/i.test(n) || /\bb\d{3}/i.test(n))) {
    return 'dgpu';
  }
  // Intel 内蔵グラフィックス
  if (n.includes('intel') || v.includes('intel')) {
    if (n.includes('uhd') || n.includes('iris') || n.includes('hd graphics') || n.includes('intel(r) graphics')) {
      return 'igpu';
    }
    return 'igpu';
  }
  // AMD Radeon 内蔵 vs 専用GPU
  if (n.includes('amd') || n.includes('radeon') || v.includes('amd') || v.includes('advanced micro')) {
    if (/\brx\s*\d{3,4}/i.test(n) || /\bpro\s+w\d/i.test(n) || /\bvega\s+(56|64)\b/i.test(n)) {
      return 'dgpu';
    }
    if (/\bradeon\(tm\)\s+graphics\b/i.test(n) || /\bradeon\s+\d{3}m\b/i.test(n) || /\bvega\s+\d{1,2}\b/i.test(n)) {
      return 'igpu';
    }
    return 'dgpu';
  }
  // 仮想・不明系はとりあえず igpu 寄りに分類せず、一般名は igpu
  if (n.includes('microsoft basic') || n.includes('virtual')) {
    return 'igpu';
  }
  return 'dgpu';
}

// 同梱する PyTorch (CUDA 12.8) が対応する最小の Compute Capability（GTX 10 シリーズ以前は 6.x 以下）
const MIN_CUDA_CAPABILITY = 7;
const OLD_NVIDIA_NAME = /\bgt\s*\d|\bgtx\s*(titan|[4-9]\d{2}\b|10\d{2})|\bmx[123]\d0\b|titan x|quadro\s+[kmp]\d|tesla\s+[kmp]\d/i;

/**
 * Irodori-TTS-Server (CUDA) を動かせる GPU か。AMD と古い NVIDIA は false
 * @param {{ name?: string, vendor?: string, computeCap?: number }} gpu
 */
function isCudaGpu(gpu) {
  if (Number.isFinite(gpu.computeCap)) return gpu.computeCap >= MIN_CUDA_CAPABILITY;
  const label = `${gpu.name || ''} ${gpu.vendor || ''}`;
  return /nvidia|geforce|quadro|rtx|gtx/i.test(label) && !OLD_NVIDIA_NAME.test(label);
}

/**
 * iGPU 版 (PyTorch XPU) を自動で選んでよい、新しい Intel 内蔵 GPU（Core Ultra 世代）か
 */
function isModernIntelIgpu(gpu) {
  return /^Intel\(R\) (Arc\(TM\) )?(Graphics|Pro Graphics|1[34]\dV)/i.test(gpu.name || '');
}

/**
 * `nvidia-smi` の "名前, Compute Capability, 総メモリ(MiB)" 出力を読む純粋関数
 * @returns {Map<string, { computeCap: number, memoryMiB: number }>}
 */
function parseNvidiaInfo(stdout) {
  const info = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = line.match(/^(.+?),\s*(\d+\.\d+)\s*(?:,\s*(\d+))?/);
    if (m) info.set(m[1].trim(), { computeCap: Number(m[2]), memoryMiB: Number(m[3]) || 0 });
  }
  return info;
}

function queryNvidiaInfo() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve(new Map());
      return;
    }
    safeExecFile('nvidia-smi', ['--query-gpu=name,compute_cap,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 5000, windowsHide: true }, (err, stdout) => resolve(parseNvidiaInfo(err ? '' : stdout)));
  });
}

/**
 * `speech.exe devices` の出力をパースする純粋関数
 * さまざまな出力書式（番号付き・タブ区切り・"Vulkan0: ..." 等）に柔軟対応する
 * @param {string} stdout
 * @returns {Array<{ id: string, name: string, kind: 'dgpu'|'igpu'|'cpu' }>}
 */
function parseSpeechDevicesOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const devices = [];
  const seen = new Set();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // 見出し行をスキップ
    if (/^(available|devices?|backend|name|id|---)/i.test(line) && !/vulkan|cpu|mtl|cuda/i.test(line)) {
      continue;
    }

    let id = '';
    let name = '';

    // 例: "Vulkan0: Intel(R) Graphics (integrated)" or "Vulkan0  Intel(R) Graphics"
    const m1 = line.match(/^(Vulkan\d+|CPU|MTL\d+|CUDA\d+)\s*[:\-\s]\s*(.+)$/i);
    if (m1) {
      id = m1[1];
      name = m1[2].trim();
    } else if (/^CPU$/i.test(line)) {
      id = 'CPU';
      name = 'CPU';
    } else {
      // 例: "0: Vulkan0 - Intel(R) Graphics"
      const m2 = line.match(/(Vulkan\d+|CPU|MTL\d+|CUDA\d+)\s*[:\-–—]?\s*(.*)$/i);
      if (m2) {
        id = m2[1];
        name = (m2[2] || m2[1]).trim();
      }
    }

    if (!id) continue;
    const key = `${id}|${name}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    let kind = 'dgpu';
    const lowerAll = `${id} ${name}`.toLowerCase();
    if (/^cpu$/i.test(id) || lowerAll.includes('cpu')) {
      kind = 'cpu';
    } else if (lowerAll.includes('integrated') || lowerAll.includes('igpu')) {
      kind = 'igpu';
    } else if (lowerAll.includes('discrete') || lowerAll.includes('dgpu')) {
      kind = 'dgpu';
    } else {
      kind = classifyGpu(name);
    }

    devices.push({ id, name: name || id, kind });
  }
  return devices;
}

/**
 * 検出された Vulkan / speech.cpp デバイスから条件に合うものを選ぶ純粋関数
 * @param {Array<{ id: string, name: string, kind: string }>} vulkanDevices
 * @param {'dgpu'|'igpu'|'cpu'} targetKind
 * @param {string} [preferredName]
 * @returns {{ id: string, name: string, kind: string } | null}
 */
function selectVulkanDevice(vulkanDevices, targetKind, preferredName = '') {
  if (!Array.isArray(vulkanDevices) || vulkanDevices.length === 0) return null;
  const pref = String(preferredName || '').trim().toLowerCase();

  if (pref) {
    const exact = vulkanDevices.find(
      (d) => d.id.toLowerCase() === pref || d.name.toLowerCase().includes(pref)
    );
    if (exact) return exact;
  }

  return vulkanDevices.find((d) => d.kind === targetKind) || null;
}

/**
 * 検出結果からユーザー向けの推奨構成サマリを作成する
 */
function buildRecommendation(hw) {
  const hasDgpu = hw.dgpus.length > 0;
  const hasIgpu = hw.igpus.length > 0;

  if (hasDgpu && !hw.dgpus.some(isCudaGpu)) {
    return {
      device: hasIgpu ? 'igpu' : 'auto',
      message: `${hw.dgpus[0].name} は、高速な CUDA 版（NVIDIA RTX / GTX 16 シリーズ以降）に対応していません。SAC が OFF なら speech.cpp (Vulkan)、ON なら Intel iGPU または CPU で動作します。`,
    };
  }
  if (hasDgpu && hasIgpu) {
    return {
      device: 'dgpu',
      message: `高速重視なら dGPU (${hw.dgpus[0].name} / v5-Small-MF + Fast-Decoder CPU)、ゲーム＋OBS負荷ゼロ重視なら iGPU (${hw.igpus[0].name} / speech.cpp Vulkan) がおすすめです。`,
    };
  }
  if (hasDgpu) {
    return {
      device: 'dgpu',
      message: `dGPU (${hw.dgpus[0].name}) を利用して 1秒以内の高速読み上げが可能です。`,
    };
  }
  if (hasIgpu) {
    return {
      device: 'igpu',
      message: `iGPU (${hw.igpus[0].name}) を speech.cpp (Vulkan) で利用する構成がおすすめです。`,
    };
  }
  return {
    device: 'cpu',
    message: '専用/内蔵GPUが検出できなかったため、CPU モード（speech.cpp 推奨）を利用します。',
  };
}

/**
 * Windows ハードウェア検出を PowerShell で1回だけ実行する
 */
function queryWindowsHardware() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ dgpus: [], igpus: [] });
      return;
    }

    const psScript = [
      '$ErrorActionPreference = "SilentlyContinue"',
      '$gpus = @(Get-CimInstance Win32_VideoController | Select-Object Name, AdapterCompatibility, PNPDeviceID)',
      '@{ gpus = $gpus } | ConvertTo-Json -Depth 4 -Compress',
    ].join('; ');

    safeExecFile(
      resolvePowerShellExe(),
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout || !stdout.trim()) {
          resolve({ dgpus: [], igpus: [] });
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          const rawGpus = Array.isArray(parsed.gpus) ? parsed.gpus : (parsed.gpus ? [parsed.gpus] : []);

          const dgpus = [];
          const igpus = [];
          for (const g of rawGpus) {
            const name = String(g.Name || '').trim();
            if (!name) continue;
            const vendor = String(g.AdapterCompatibility || '').trim();
            const pnpId = String(g.PNPDeviceID || '').trim();
            const kind = classifyGpu(name, vendor);
            const item = { name, vendor, pnpId, kind };
            if (kind === 'dgpu') {
              item.index = dgpus.length;
              dgpus.push(item);
            } else {
              item.index = igpus.length;
              igpus.push(item);
            }
          }

          resolve({ dgpus, igpus });
        } catch {
          resolve({ dgpus: [], igpus: [] });
        }
      }
    );
  });
}

/**
 * `speech.exe devices` を実行して Vulkan / CPU デバイスを列挙する
 */
function querySpeechDevices(speechExePath) {
  return new Promise((resolve) => {
    if (!speechExePath || !fs.existsSync(speechExePath)) {
      resolve([]);
      return;
    }
    safeExecFile(
      speechExePath,
      ['devices'],
      { timeout: 6000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && !stdout && !stderr) {
          resolve([]);
          return;
        }
        const combined = `${stdout || ''}\n${stderr || ''}`;
        resolve(parseSpeechDevicesOutput(combined));
      }
    );
  });
}

/**
 * キャッシュ付きハードウェア検出器
 */
class HardwareDetector {
  constructor() {
    this._cache = null;
    this._cachedAt = 0;
  }

  getCached() {
    return this._cache;
  }

  async detectHardware({ speechExePath = '', force = false } = {}) {
    const ttlMs = 60 * 1000;
    if (!force && this._cache && Date.now() - this._cachedAt < ttlMs) {
      return this._cache;
    }

    const [winHw, nvidiaInfo, vulkanDevices] = await Promise.all([
      queryWindowsHardware(),
      queryNvidiaInfo(),
      querySpeechDevices(speechExePath),
    ]);

    for (const gpu of winHw.dgpus) {
      Object.assign(gpu, nvidiaInfo.get(gpu.name));
    }

    const result = {
      platform: process.platform,
      dgpus: winHw.dgpus,
      igpus: winHw.igpus,
      cudaSupported: winHw.dgpus.length === 0 ? null : winHw.dgpus.some(isCudaGpu),
      vulkanDevices,
      detectedAt: new Date().toISOString(),
    };
    result.recommended = buildRecommendation(result);

    this._cache = result;
    this._cachedAt = Date.now();
    return result;
  }
}

module.exports = {
  HardwareDetector,
  classifyGpu,
  isCudaGpu,
  isModernIntelIgpu,
  parseNvidiaInfo,
  parseSpeechDevicesOutput,
  selectVulkanDevice,
  buildRecommendation,
};
