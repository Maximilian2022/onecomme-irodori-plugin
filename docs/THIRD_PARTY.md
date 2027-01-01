# 使用しているソフトウェアとモデル

このリポジトリに、モデルや外部ソフトウェアの本体は含まれていません。セットアップの際に、それぞれの配布元から取得します。下の表は、2027年1月1日時点の表示を確認したものです。利用の前に、配布元で最新の内容をご確認ください。

| 名称 | 用途 | ライセンスの表示 |
| --- | --- | --- |
| [Irodori-TTS](https://github.com/Aratako/Irodori-TTS) | 音声合成 | MIT |
| [Irodori-TTS-Server](https://github.com/Aratako/Irodori-TTS-Server) | 音声合成サーバー | MIT |
| [Irodori-TTS-v5-Small-MF](https://huggingface.co/Aratako/Irodori-TTS-v5-Small-MF) | 音声合成モデル | MIT |
| [Irodori-TTS-v5-Small](https://huggingface.co/Aratako/Irodori-TTS-v5-Small)、[同 Quantized](https://huggingface.co/Aratako/Irodori-TTS-v5-Small-Quantized) | 音声合成モデル（選んだ場合） | MIT |
| [Irodori-TTS-v5-Small-PDD-4step](https://huggingface.co/dena-ai/Irodori-TTS-v5-Small-PDD-4step) | 音声合成モデル（選んだ場合）。[起動処理](../scripts/irodori_server.py)は配布元の例をもとにしています | MIT |
| [Semantic-DACVAE-Japanese-32dim-Fast-Decoder](https://huggingface.co/Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder) | 音声デコーダー | MIT |
| [Semantic-DACVAE-Japanese-32dim](https://huggingface.co/Aratako/Semantic-DACVAE-Japanese-32dim) | 音声デコーダー（選んだ場合） | MIT |
| [speech.cpp](https://github.com/nyosegawa/speech.cpp) | Vulkan / CPU での音声合成 | MIT |
| [SilentCipher](https://github.com/sony/silentcipher) | 合成音声への電子透かし | MIT |
| [python-audio-separator](https://github.com/nomadkaraoke/python-audio-separator) | BGM・雑音の除去 | MIT |
| UVR-MDX-NET-Inst_HQ_3 | BGM・雑音の除去モデル（[Ultimate Vocal Remover](https://github.com/Anjok07/ultimatevocalremovergui) の開発者と協力者による） | 配布元の案内をご確認ください |
| [yt-dlp](https://github.com/yt-dlp/yt-dlp) | YouTube からの音声取得 | Unlicense |
| [FFmpeg](https://ffmpeg.org/legal.html) | 音声の変換 | LGPL / GPL（ビルドによる） |
| [PyTorch](https://github.com/pytorch/pytorch) | 推論 | BSD 系 |

NVIDIA CUDA と Intel oneAPI の実行ライブラリには、各社の利用条件が適用されます。

- `audio-separator` が参照する `diffq` は、非商用ライセンス（CC BY-NC 4.0）のため、導入の対象から外しています。このプラグインで使うモデルには必要ありません。
- Irodori-TTS-Server で合成した音声には、SilentCipher による電子透かしが入ります。

それぞれの開発者の皆さまに感謝します。
