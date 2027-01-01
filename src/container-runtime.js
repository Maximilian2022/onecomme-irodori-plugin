'use strict';

const fs = require('fs');
const path = require('path');
const { safeExecFile } = require('./utils');

/** コンテナで動く方式か（WSL 3 か Docker Desktop） */
const isContainerBackend = (backend) => backend === 'wsl3' || backend === 'docker';

/** Docker Desktop の docker.exe。全ユーザー用と、現在のユーザー用の導入先を探す */
function resolveDockerPath() {
  const roots = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'DockerDesktop'),
  ].filter(Boolean);
  return roots.map((root) => path.join(root, 'resources', 'bin', 'docker.exe')).find((file) => fs.existsSync(file)) || null;
}

/**
 * コンテナを操作するコマンド。wslc.exe と docker.exe は、使う範囲の引数が共通している
 * @param {'wsl3'|'docker'} kind
 * @param {string} command
 */
function containerRuntime(kind, command) {
  if (kind !== 'docker') return { kind: 'wsl3', label: 'WSL 3', command, args: (list) => list, env: { ...process.env } };
  // イメージの取得時に、同じフォルダの認証用コマンドを docker.exe が呼び出す
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH';
  env[pathKey] = [path.dirname(command), env[pathKey]].filter(Boolean).join(path.delimiter);
  return {
    kind: 'docker',
    label: 'Docker Desktop',
    command,
    // ほかの接続先が選ばれていても、この PC の Docker Desktop だけを使う
    args: (list) => ['--context', 'desktop-linux', ...list],
    env,
  };
}

/** `docker info` の結果から、動作中かと、WSL 2 で動いているかを読み取る */
function parseDockerInfo(stdout) {
  try {
    const info = JSON.parse(String(stdout || ''));
    return {
      running: Boolean(info.KernelVersion && info.OSType === 'linux'),
      wsl2: /microsoft/i.test(info.KernelVersion || ''),
      version: String(info.ServerVersion || ''),
    };
  } catch {
    return { running: false, wsl2: false, version: '' };
  }
}

function queryDockerInfo(dockerPath) {
  const runtime = containerRuntime('docker', dockerPath);
  return new Promise((resolve) => {
    safeExecFile(runtime.command, runtime.args(['info', '--format', '{{json .}}']), { timeout: 10000, windowsHide: true, env: runtime.env, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => resolve(parseDockerInfo(stdout)));
  });
}

/**
 * Docker Desktop を起動し、使えるようになるまで待つ
 * @returns {Promise<boolean>}
 */
async function startDockerDesktop(dockerPath, { timeoutMs = 180000, isCancelled = () => false } = {}) {
  const deadline = Date.now() + timeoutMs;
  const { env } = containerRuntime('docker', dockerPath);
  safeExecFile(dockerPath, ['desktop', 'start'], { timeout: timeoutMs, windowsHide: true, env }, () => {});
  while (Date.now() < deadline && !isCancelled()) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if ((await queryDockerInfo(dockerPath)).running) return true;
  }
  return false;
}

module.exports = { isContainerBackend, resolveDockerPath, containerRuntime, parseDockerInfo, queryDockerInfo, startDockerDesktop };
