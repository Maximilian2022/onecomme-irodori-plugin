# 開発に参加する

不具合の報告、文書の修正、コードの改善を歓迎します。大きな変更は、先に [Issue](https://github.com/Maximilian2022/onecomme-irodori-plugin/issues) でご相談ください。参加にあたっては、[行動規範](CODE_OF_CONDUCT.md)をお守りください。脆弱性は、Issue ではなく[セキュリティポリシー](SECURITY.md)の方法でお知らせください。

## 準備

Node.js 18 以降があれば始められます。npm の依存パッケージはありません。

```powershell
npm run check   # 構文の確認
npm test        # 自動テスト（音声合成サーバーは模擬のものを使用）
npm start       # わんコメを使わずに起動し、設定画面を確認
```

プルリクエストを送ると、GitHub Actions でも構文の確認と自動テストが動きます。

`npm start` は、実際に音声合成サーバーを起動します。わんコメが動いている場合は、先に終了してください。

## 構成

| 場所 | 役割 |
| --- | --- |
| `plugin.js` | わんコメとの接続（起動、終了、コメントの受け取り） |
| `src/server-manager.js` | 動作方式の決定と、音声合成サーバーの管理 |
| `src/audio-player.js` | 読み上げの順番と再生 |
| `src/tts-client.js` | 合成の依頼と、声のファイルの管理 |
| `src/web-server.js`、`ui/` | 設定画面と API |
| `src/hardware-detector.js`、`src/sac-detector.js` | GPU と Smart App Control、WSL 3 の検出 |
| `src/container-runtime.js` | WSL 3 と Docker Desktop のコマンドの違いを吸収する部分 |
| `src/wsl3-setup.js`、`docker/` | コンテナのビルドとモデルの準備 |
| `src/youtube-extractor.js`、`scripts/yt_voice_extract.py` | 声の取得と雑音の除去 |
| `src/updater.js` | 更新と、前の版への復元 |
| `scripts/` | インストーラーとセットアップ |

コメントは、`plugin.js` → `audio-player.js` → `tts-client.js` → 音声合成サーバーの順に渡り、音声が再生先へ送られます。

## 変更するときの注意

- わんコメは、`plugins` フォルダの下をすべて探し、見つけた `plugin.js` を起動します。同じ名前のファイルを、ほかの場所に置かないでください。
- `docker/` の Dockerfile を変えたら、`onecom-irodori.revision` の数字を上げます。利用者に、作り直しの案内が表示されます。
- `irodori-tts` のコミットは、2つの Dockerfile と `scripts/setup.ps1` で同じ値にそろえます。
- `.bat` には ASCII 文字だけを使います。
- 動作を変えたら、`tests/verify.mjs` にテストを加えます。

## リリース

1. `package.json` の `version` と `CHANGELOG.md` を更新します。
2. `v1.2.3` の形式でタグを付け、プッシュします。
3. GitHub Actions がテストを実行し、ZIP と SHA-256 を Releases に公開します。

タグと `package.json` の版が異なると、公開は中止されます。

## ライセンス

お送りいただいた変更は、[MIT License](LICENSE) のもとで公開されます。
