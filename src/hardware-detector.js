'use strict';

const fs = require('fs');
const { execFile } = require('child_process');
const { resolvePowerShellExe } = require('./utils');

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
  const hasNpu = hw.npus.length > 0;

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
  if (hasNpu) {
    return {
      device: 'cpu',
      message: `NPU (${hw.npus[0].name}) を検出しましたが、現在は標準対応外のため CPU またはカスタム NPU ランタイム設定が必要です。`,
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
      resolve({ dgpus: [], igpus: [], npus: [] });
      return;
    }

    const psScript = [
      '$ErrorActionPreference = "SilentlyContinue"',
      '$gpus = @(Get-CimInstance Win32_VideoController | Select-Object Name, AdapterCompatibility, PNPDeviceID)',
      '$npus = @(Get-PnpDevice -PresentOnly | Where-Object { $_.Class -eq "ComputeAccelerator" -or $_.FriendlyName -match "NPU|Neural|AI Boost|XDNA|IPU|Hexagon" } | Select-Object FriendlyName, Manufacturer, Status, Class)',
      '@{ gpus = $gpus; npus = $npus } | ConvertTo-Json -Depth 4 -Compress',
    ].join('; ');

    execFile(
      resolvePowerShellExe(),
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout || !stdout.trim()) {
          resolve({ dgpus: [], igpus: [], npus: [] });
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          const rawGpus = Array.isArray(parsed.gpus) ? parsed.gpus : (parsed.gpus ? [parsed.gpus] : []);
          const rawNpus = Array.isArray(parsed.npus) ? parsed.npus : (parsed.npus ? [parsed.npus] : []);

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

          const npus = [];
          const seenNpu = new Set();
          for (const n of rawNpus) {
            const name = String(n.FriendlyName || '').trim();
            if (!name || seenNpu.has(name.toLowerCase())) continue;
            seenNpu.add(name.toLowerCase());
            npus.push({
              name,
              vendor: String(n.Manufacturer || '').trim(),
              status: String(n.Status || 'OK').trim(),
            });
          }

          resolve({ dgpus, igpus, npus });
        } catch {
          resolve({ dgpus: [], igpus: [], npus: [] });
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
    execFile(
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

    const [winHw, vulkanDevices] = await Promise.all([
      queryWindowsHardware(),
      querySpeechDevices(speechExePath),
    ]);

    const result = {
      platform: process.platform,
      dgpus: winHw.dgpus,
      igpus: winHw.igpus,
      npus: winHw.npus,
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
  parseSpeechDevicesOutput,
  selectVulkanDevice,
  buildRecommendation,
};
