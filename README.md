# onecom-irodori（わんコメ × Irodori-TTS ボイスクローン読み上げプラグイン）

わんコメのコメント読み上げを **Irodori-TTS**（ボイスクローン対応）で行い、**自分の声** で読み上げられるプラグインです。  
詳しくない配信者でも迷わず導入・操作できるように設計しています。

## 主な特徴

- **わんコメと完全自動連動**：わんコメを起動すると推論サーバーが自動で立ち上がり、終了すると自動で停止します。
- **コメント受信 → 読み上げ開始 1秒以内を目標に最適化**：
  - `Aratako/Irodori-TTS-v5-Small-MF`（MeanFlow 4ステップ蒸留）＋ `Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder`（軽量・高速デコーダー）をデフォルト採用
  - iGPU / CPU では長いコメントを句読点で区切り、できた部分から読み始めて初動を短縮
  - 起動時ウォームアップ推論、再生ワーカー事前起動、先読み並列合成、`.voice.gguf` 参照音声キャッシュ
  - 設定画面ヘッダーと診断タブで **応答時間（ms）と1秒以内達成率** を確認可能
- **Windows Smart App Control (SAC) 完全対策（WSL 3 モード搭載）**：
  - Docker Desktop 不要・Microsoft 署名済みの **WSL 3 (`wslc.exe`)** で `Irodori-TTS-Server` と YouTube BGM 除去を Linux コンテナ内実行するため、**SAC を無効化せずに安全に動作**
  - `.bat` / `.ps1` を一切使わず、**設定画面からワンクリックで WSL 3 自動セットアップ**（動くストライプ進捗バー・経過時間・ビルドログ付き）
  - PC の SAC 状態（ON / 評価 / OFF）と `WinError 4551` 等のブロックを自動診断して案内
- **dGPU / iGPU / CPU を選択可能**：
  - **WSL 3 コンテナ（SAC完全対応・おすすめ）**：`wslc.exe` 経由で GPU パススルーまたは CPU 動作
  - **dGPU（専用GPU）**：`Irodori-TTS-Server`（PyTorch CUDA）＋ **`Aratako/Irodori-TTS-v5-Small-MF`** ＋ **`Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder`**（デフォルト `cpu` 実行で省VRAM＆高速デコード）
  - **iGPU（内蔵GPU）**：ゲーム＋OBS用の dGPU を使わずに合成します。SAC が ON の PC では WSL 3 の **Intel iGPU 版**（PyTorch XPU）、OFF の PC では `nyosegawa/speech.cpp`（Vulkan）で動作します。WSL 3 版は GPU 向けの初回コンパイルに10分ほどかかりますが、セットアップの中で済ませます
  - **CPU のみ**：GPUを使わずに動作
- **カンタン3通りの自分の声登録（GUI）**：
  1. 音声ファイルのドラッグ＆ドロップ（WAV / MP3 / FLAC / M4A 等）
  2. その場でマイク録音
  3. YouTube URL から指定区間のみ取得
  - **どの方法でも、AIでBGM・雑音を除去してから登録します**（CPU処理でGPU負荷ゼロ。ファイルと録音はチェックを外すと元の音声のまま登録）
- **2つの連携モード**：
  - **プラグイン完結モード（おすすめ）**：PCスピーカー再生、または OBS ブラウザソース（`http://127.0.0.1:18765/player.html`）で音声分離
  - **わんコメ v9 標準 OpenAI TTS 連携モード**：Base URL `http://127.0.0.1:18765/v1` / Model `irodori-tts`

---

## かんたん導入手順（初回のみ・1ステップ完結！）

> **配布 ZIP のダウンロード**：[GitHub Releases 最新版](https://github.com/Maximilian2022/onecomme-irodori-plugin/releases/latest) から `onecomme-irodori-plugin-v*.zip` をダウンロードして展開してください。
>
> **まっさらな Windows PC でもそのまま実行できます**：`install-to-onecomme.bat` は **PowerShell 7 (`pwsh`)** 前提で動作し、未導入の場合は `winget` または Microsoft 公式 MSI インストーラーから自動インストールします（`setup.ps1` では `uv` や `ffmpeg` も未導入時に自動導入します）。

0. **Smart App Control (SAC) が有効なPCの場合**：ダウンロードした ZIP を**展開する前に**右クリック →「プロパティ」→ 全般タブ下部の**「許可する」にチェック** →「OK」を押してください。インターネットから入手した `.bat` は、許可しないと SAC に実行を止められます。
1. **`install-to-onecomme.bat` をダブルクリック**するだけです！
   - わんコメのプラグインフォルダへ実フォルダ配置したあと、PC の **SAC 状態・WSL 3 (`wslc.exe`)・ネイティブ環境を自動診断** し、そのままセットアップメニューが表示されます。
   - **おすすめの選び方**：
     - **`[1]` WSL 3 モード（SAC完全対応・Docker不要）**：SAC が ON でも安全に動作し、YouTube BGM除去もコンテナ内で動きます。
     - **`[2]` Windows ネイティブ（SAC が OFF のPC向け）**：SAC が有効だと、未署名の `speech.exe` や Python 仮想環境がブロックされます。dGPU CUDA + iGPU `speech.cpp` + `ffmpeg` を配置先フォルダへ自動導入します。
     - **`[3]` 両方セットアップ** / **`[4]` 後で行う（プラグイン登録のみ）**
   - 読み上げモデル（約5GB）のダウンロードと初回コンパイルも、ここで済ませます。
2. わんコメを起動し、**「…」→「連携」→「プラグイン」→「再読み込み」** で **「Irodori ボイスクローン読み上げ」** を **ON** にします。
3. **http://127.0.0.1:18765/** を開いて、自分の声を登録・テスト読み上げします。

### 新しい版への更新

起動時に新しい版が見つかると、設定画面に案内が出ます。**「今すぐ更新」を押してわんコメを再起動**すれば完了です（自動では適用しません。同じ画面から1つ前の版に戻せます）。

手動で更新する場合は、わんコメを終了 → 新しい ZIP を展開（SAC が有効なら、展開前にプロパティで「許可する」）→ `install-to-onecomme.bat` を実行 → わんコメを起動、の順で更新できます。登録した声・設定・導入済みの環境は引き継がれます。WSL 3 コンテナイメージの作り直しが必要な更新では、その場で案内が出ます。

※ 個別にセットアップだけやり直したい場合は、配置先フォルダ内の `setup.bat` または設定画面の「WSL 3 環境を自動セットアップ」からも再実行できます。

---

## バックエンド・デバイスの選び方

| 選択肢 | 使うエンジン | こんな人におすすめ |
| --- | --- | --- |
| **WSL 3 コンテナ** | `wslc.exe`（Linux コンテナ） | **Windows SAC が ON** で安全に動かしたい・Docker Desktop を使いたくない |
| **dGPU（専用GPU）** | `Irodori-TTS-Server`（CUDA） | 1秒以内の最速・最高品質重視（Fast-DecoderはCPU実行で省VRAM） |
| **iGPU（内蔵GPU）** | SAC ON：WSL 3 の Intel iGPU 版 / SAC OFF：`speech.cpp`（Vulkan） | **重いゲーム＋OBS配信中**に dGPU を使いたくない |
| **CPU のみ** | `speech.cpp` / `Irodori-TTS-Server` | GPUが無い環境・完全にGPUを空けたい環境 |

### 対応する GPU

「自動」では、使えない GPU を避けて次のように動作します。

| GPU | SAC ON（WSL 3） | SAC OFF（ネイティブ） |
| --- | --- | --- |
| NVIDIA RTX 20 シリーズ以降 / GTX 16 シリーズ | CUDA（最速） | CUDA（最速） |
| NVIDIA GTX 10 シリーズ以前・AMD Radeon | Intel iGPU（Core Ultra 世代）があれば iGPU、無ければ CPU | `speech.cpp`（Vulkan） |
| Intel 内蔵 GPU のみ | Core Ultra 世代は iGPU、それ以前は CPU | `speech.cpp`（Vulkan） |

動作を確認した実機は NVIDIA RTX 5090 と Intel Core Ultra 9 285K の内蔵 GPU です。GTX 10 シリーズ以前と AMD は実機では未確認です。CPU では、コメントから読み上げまで1秒を超えることがあります。

---

## 開発者・動作確認コマンド

```powershell
# 構文チェック
npm run check

# 自動検証テスト（モックTTSサーバー使用）
npm test

# わんコメ無しでスタンドアロン起動（UI確認用）
npm start
```

---

## ご利用上の注意

- ボイスクローン（特に YouTube URL 抽出機能）は、**ご自身の声または本人の明示的な許可を得た音声のみ** に使用してください。
- 各モデルのライセンスは Hugging Face のモデルカードをご確認ください。
  - `Aratako/Irodori-TTS-v5-Small-MF`
  - `Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder`
  - `nyosegawa/speech.cpp`
