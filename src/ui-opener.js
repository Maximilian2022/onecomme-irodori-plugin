'use strict';

const path = require('path');
const { spawn } = require('child_process');

// 開いたままの設定画面は3秒ごとに接続してくるため、それを待ってから判断する
const WAIT_FOR_OPEN_PAGE_MS = 7000;

/** 既定のブラウザで開く。シェルを通さないため、URL がコマンドとして解釈されることはない */
function openInBrowser(url) {
  const rundll32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
  const child = spawn(rundll32, ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

/**
 * 起動時に設定画面を開くかを決め、開く場合だけ open を呼ぶ。
 * - 設定が ON なら毎回
 * - OFF でも、声が未登録か未セットアップなら、最初の1回だけ
 * @returns {NodeJS.Timeout}
 */
function scheduleOpenUi({ configManager, ttsClient, serverManager, webServer, logger, open = openInBrowser, waitMs = WAIT_FOR_OPEN_PAGE_MS }) {
  return setTimeout(() => {
    try {
      const cfg = configManager.get();
      const needsGuide = !cfg.firstGuideShown
        && (ttsClient.listVoices().length === 0 || serverManager.state === 'not_installed');
      if (!cfg.openUiOnStart && !needsGuide) return;
      if (needsGuide) configManager.update({ firstGuideShown: true });
      if (webServer.uiSeen) return; // すでに開いている
      logger.info('設定画面をブラウザで開きます。');
      open(`${webServer.getBaseUrl()}/`);
    } catch (err) {
      logger.warn(`設定画面を自動で開けませんでした: ${err.message}`);
    }
  }, waitMs);
}

module.exports = { scheduleOpenUi, openInBrowser };
