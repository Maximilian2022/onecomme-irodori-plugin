# わんコメ用 Irodori-TTS 読み上げプラグイン

[わんコメ（OneComme）](https://onecomme.com/)に届いた配信コメントを、登録した声で読み上げる Windows 用プラグインです。音声合成には、日本語のボイスクローンに対応した [Irodori-TTS](https://github.com/Aratako/Irodori-TTS) を使います。合成は手元の PC で行い、コメントや声のデータを外部の音声合成サービスへ送りません。

[ダウンロード](https://github.com/Maximilian2022/onecomme-irodori-plugin/releases/latest) ・ [マニュアル](https://github.com/Maximilian2022/onecomme-irodori-plugin/blob/main/docs/MANUAL.md) ・ [困ったときは](https://github.com/Maximilian2022/onecomme-irodori-plugin/blob/main/docs/TROUBLESHOOTING.md) ・ [更新履歴](https://github.com/Maximilian2022/onecomme-irodori-plugin/blob/main/CHANGELOG.md)

![設定画面。使用する声の選択と、音声ファイル・マイク録音・YouTube からの声の登録](https://raw.githubusercontent.com/Maximilian2022/onecomme-irodori-plugin/main/docs/images/settings-voice.png)

## できること

- **自分の声でコメントを読み上げる**：30秒ほどの音声から声を登録できます。登録の方法は、音声ファイル、マイク録音、YouTube の URL の3つです。
- **登録する音声から BGM や雑音を減らす**：声の登録時に、CPU で音声を分離します。
- **わんコメと一緒に起動・終了する**：音声合成サーバーを手で操作する必要はありません。
- **コメントの種類や人ごとに声を変える**：ギフト、メンバー、特定の人などに、別の声や話し方を割り当てられます。
- **配信中に読み上げを操作する**：一時停止、1件のスキップ、混雑時の自動話速に対応しています。Stream Deck などからも操作できます。
- **使う GPU を選ぶ**：ゲームや配信に使う GPU を空けるため、Intel の内蔵 GPU や CPU で合成することもできます。
- **OBS で読み上げ音声を分ける**：ブラウザソースとして追加すると、読み上げだけの音量を調整できます。
- **Smart App Control を有効にしたまま使う**：WSL 3 のコンテナで動かす方式を用意しています。Docker Desktop が入っている PC では、そちらも選べます。

## 動作環境

| 項目 | 内容 |
| --- | --- |
| OS | Windows 11（64ビット） |
| わんコメ | プラグインに対応した版 |
| 空き容量 | WSL 3 を使う場合、約16GB（コンテナ約11GB、モデル約5GB）。別のモデルを選ぶと、その分が加わります。ビルド中は、さらに空きが必要です |
| GPU | 下の表をご覧ください。GPU がなくても CPU で動作しますが、読み上げ開始までの時間は長くなります |

| GPU | Smart App Control が有効（WSL 3） | 無効（Windows ネイティブ） |
| --- | --- | --- |
| NVIDIA RTX 20 シリーズ以降、GTX 16 シリーズ | GPU（CUDA） | GPU（CUDA） |
| NVIDIA GTX 10 シリーズ以前、AMD Radeon | Intel Core Ultra 世代の内蔵 GPU、なければ CPU | GPU（speech.cpp / Vulkan） |
| Intel 内蔵 GPU のみ | Core Ultra 世代は GPU、それ以前は CPU | GPU（speech.cpp / Vulkan） |

実機で動作を確認した GPU は、NVIDIA GeForce RTX 5090 と、Intel Core Ultra 9 285K の内蔵 GPU です。GTX 10 シリーズ以前と AMD は、実機では確認していません。

### 読み上げ開始までの時間

開発機（上記の GPU、WSL 3）で、短いコメントの合成にかかった時間の目安です。

| GPU | 10字まで | 11〜20字 | 21〜30字 |
| --- | --- | --- | --- |
| RTX 5090 | 約0.1秒 | 約0.1秒 | 約0.1秒 |
| RTX 5090（デコーダーは CPU） | 約0.3秒 | 約0.4秒 | 約0.5秒 |
| Core Ultra 9 285K の内蔵 GPU | 約0.8秒 | 約1.0秒 | 約1.2秒 |

RTX 5090 では、起動直後などに約0.5秒かかることがあります。VRAM が 10GB 未満の NVIDIA GPU では、初期設定でデコーダーを CPU で動かします。

内蔵 GPU や CPU では、長いコメントを句読点で区切り、できた部分から再生します。時間は PC の構成や、ゲーム・配信の負荷によって変わります。

## 導入

1. [Releases](https://github.com/Maximilian2022/onecomme-irodori-plugin/releases/latest) から `onecomme-irodori-plugin-v*.zip` をダウンロードします。
2. ZIP を右クリックして「プロパティ」を開き、「許可する」があればチェックを入れて「OK」を押します。その後、展開します。
3. わんコメを終了し、`install-to-onecomme.bat` を実行します。画面の案内に沿って、動作方式と GPU を選びます。必要な PowerShell 7 と WSL 3 がなければ、ここで導入します。WSL 3 の導入では、管理者の確認画面が表示され、Windows の再起動が必要になることがあります。その場合は、再起動した後にもう一度実行してください。
4. わんコメを起動し、「…」→「連携」→「プラグイン」で「Irodori ボイスクローン読み上げ」を ON にします。
5. ブラウザで <http://127.0.0.1:18765/> を開き、声を登録して「テスト読み上げ」で確認します。

手順3では、コンテナのビルドとモデルのダウンロードを行います。回線や PC によって、数十分かかることがあります。声の登録や OBS の設定は、[マニュアル](https://github.com/Maximilian2022/onecomme-irodori-plugin/blob/main/docs/MANUAL.md)で説明しています。

### 更新

新しい版があると、設定画面に案内が表示されます。「今すぐ更新」を押すと、わんコメを再起動せずに新しい版へ切り替わります。切り替えの間、1分ほど読み上げが止まります。1.2.1 以前から更新するときは、わんコメを一度だけ再起動してください。登録した声と設定は引き継がれます。1つ前の版に戻すこともできます。わんコメの起動時に自動で更新する設定もあります（初期設定は OFF）。

## 声の利用について

登録する声は、ご自身の声か、本人から許可を得た声に限ってください。YouTube から取得する場合も同じです。動画の利用条件や、配信サイトの規約もあわせてご確認ください。

Irodori-TTS-Server で合成した音声には、AI による音声と判別するための電子透かし（[SilentCipher](https://github.com/sony/silentcipher)）が入ります。

## 外部との通信

コメントの内容と登録した声は、PC の外へ送信しません。次の場合に、外部のサイトへ接続します。

- セットアップと更新：GitHub、Hugging Face、パッケージの配布元
- わんコメの起動時：新しい版の確認（設定で停止できます）と、モデルの確認
- YouTube からの声の登録：YouTube

わんコメ側の「OpenAI TTS」連携を使う場合も、接続先はこの PC で動くプラグインです。

## ドキュメント

- [マニュアル](https://github.com/Maximilian2022/onecomme-irodori-plugin/blob/main/docs/MANUAL.md)：声の登録、OBS 連携、GPU の選び方、更新、削除
- [困ったときは](https://github.com/Maximilian2022/onecomme-irodori-plugin/blob/main/docs/TROUBLESHOOTING.md)：症状ごとの確認手順
- [開発に参加する](https://github.com/Maximilian2022/onecomme-irodori-plugin/blob/main/CONTRIBUTING.md)：構成、テスト、リリースの手順
- [使用しているソフトウェアとモデル](https://github.com/Maximilian2022/onecomme-irodori-plugin/blob/main/docs/THIRD_PARTY.md)

不具合の報告や要望は、[Issues](https://github.com/Maximilian2022/onecomme-irodori-plugin/issues) へお寄せください。脆弱性は、[セキュリティポリシー](https://github.com/Maximilian2022/onecomme-irodori-plugin/blob/main/SECURITY.md)の方法で、非公開でお知らせください。

## English summary

A Windows plugin for [OneComme](https://onecomme.com/), a live-stream comment viewer. It reads chat comments aloud in a voice you register, using [Irodori-TTS](https://github.com/Aratako/Irodori-TTS), a Japanese text-to-speech model with voice cloning. Synthesis runs locally on an NVIDIA GPU, an Intel integrated GPU, or the CPU, and the audio can be added to OBS as a browser source. The interface and documentation are in Japanese.

## ライセンス

このリポジトリのコードは [MIT License](https://github.com/Maximilian2022/onecomme-irodori-plugin/blob/main/LICENSE) です。モデルと外部ソフトウェアには、それぞれのライセンスが適用されます。

本プラグインは個人が開発したもので、わんコメおよび Irodori-TTS の公式の製品ではありません。
