#!/usr/bin/env python3
"""
セットアップの最後に、初回起動で待たされる処理をすべて済ませる（標準ライブラリのみ使用）。
- 読み上げモデルのダウンロード
- GPU 向けの初回コンパイル（結果はモデルと同じ場所に保存され、次回以降は再利用される）
- YouTube 声抽出の BGM 除去モデルのダウンロード

本番と同じサーバーを一度だけ起動して合成するため、設定は本番と同じ IRODORI_* 環境変数で渡す。
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

SERVER_PYTHONS = ("/app/server/.venv/bin/python", "/app/venv/bin/python")
EXTRACTOR_PYTHON = "/opt/extractor-venv/bin/python"
BGM_MODEL = "UVR-MDX-NET-Inst_HQ_3.onnx"
IDLE_LIMIT_SEC = 20 * 60
# 文の長さごとに初回だけ遅いため、短いものから長いものまで一度ずつ合成しておく
WARMUP_TEXTS = (
    "あ",
    "こんにちは",
    "今日もおつかれさまでした",
    "はじめまして、これからよろしくお願いします",
    "ナイスです、次のダンジョンもこの調子で頑張っていきましょう",
    "いつも楽しく見ています。今日の配信もとても面白かったので、また明日も必ず見に来ますね。応援しています",
)


def report(percent: int, message: str) -> None:
    print(f"PREPARE:{percent}:{message}", flush=True)


def folder_gb(folder: Path) -> float:
    total = 0
    for root, _, files in os.walk(folder):
        for name in files:
            path = os.path.join(root, name)
            try:
                if not os.path.islink(path):
                    total += os.path.getsize(path)
            except OSError:
                pass
    return total / 1e9


def prepare_tts(python: str, port: int) -> None:
    voices = Path(tempfile.mkdtemp())
    env = {**os.environ, "IRODORI_HOST": "127.0.0.1", "IRODORI_PORT": str(port), "IRODORI_PRELOAD": "true",
           "IRODORI_VOICES_DIR": str(voices),
           "IRODORI_ALLOW_NO_REF_VOICE": "true", "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8"}
    if env.get("NEO_CACHE_DIR"):
        os.makedirs(env["NEO_CACHE_DIR"], exist_ok=True)
    hub = Path(env.get("HF_HOME") or Path.home() / ".cache" / "huggingface") / "hub"

    # PDD 蒸留モデルは、専用の起動スクリプトを通す
    pdd = "PDD-" in env.get("IRODORI_HF_CHECKPOINT", "")
    server_module = [str(Path(__file__).with_name("irodori_server.py"))] if pdd else ["-m", "irodori_openai_tts"]

    report(5, "読み上げモデルを確認中...")
    server = subprocess.Popen(
        [python, *server_module, "--host", "127.0.0.1", "--port", str(port)],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
    )
    state = {"active": time.time(), "last": ""}

    def pump() -> None:
        for line in server.stdout:
            state["active"] = time.time()
            if line.strip():
                state["last"] = line.strip()
                print(line.rstrip(), flush=True)

    threading.Thread(target=pump, daemon=True).start()
    base = f"http://127.0.0.1:{port}"
    try:
        size = folder_gb(hub)
        while True:
            if server.poll() is not None:
                raise RuntimeError(f"サーバーが終了しました (code={server.returncode}): {state['last']}")
            try:
                with urllib.request.urlopen(f"{base}/health", timeout=3):
                    break
            except OSError:
                pass
            now = folder_gb(hub)
            if now > size + 0.01:
                size = now
                state["active"] = time.time()
                report(min(60, 5 + int(size * 11)), f"読み上げモデルをダウンロード中... {size:.1f}GB（初回のみ・全体で約5GB）")
            if time.time() - state["active"] > IDLE_LIMIT_SEC:
                raise RuntimeError("モデルの準備が進まないため中断しました")
            time.sleep(2)

        def speak(text: str, options: dict) -> bytes:
            body = json.dumps({"model": "irodori-tts", "input": text, "response_format": "wav", **options}).encode()
            request = urllib.request.Request(f"{base}/v1/audio/speech", data=body, headers={"Content-Type": "application/json"})
            started = time.time()
            with urllib.request.urlopen(request, timeout=IDLE_LIMIT_SEC) as response:
                audio = response.read()
            print(f"warmup {len(text)}字: {time.time() - started:.2f}秒", flush=True)
            return audio

        report(62, "初回の処理を済ませています（数分かかることがあります）...")
        # 声を使う処理も準備できるよう、合成した音声を仮の声として使う
        (voices / "setup.wav").write_bytes(speak(WARMUP_TEXTS[-1], {"voice": "none", "no_ref": True}))
        for i, text in enumerate(WARMUP_TEXTS):
            report(65 + i * 5, f"初回の処理を済ませています ({i + 1}/{len(WARMUP_TEXTS)})...")
            speak(text, {"voice": "setup"})
    finally:
        server.terminate()
        try:
            server.wait(15)
        except subprocess.TimeoutExpired:
            server.kill()


def prepare_extractor(python: str) -> None:
    report(96, "YouTube 声抽出の BGM 除去モデルをダウンロード中...")
    model_dir = os.environ.get("AUDIO_SEPARATOR_MODEL_DIR")
    if model_dir:
        os.makedirs(model_dir, exist_ok=True)
    code = f"from audio_separator.separator import Separator; Separator().load_model(model_filename={BGM_MODEL!r})"
    subprocess.run([python, "-c", code], check=True)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--server-python", default=next((p for p in SERVER_PYTHONS if os.path.exists(p)), ""))
    parser.add_argument("--extractor-python", default=EXTRACTOR_PYTHON)
    parser.add_argument("--port", type=int, default=18089)
    args = parser.parse_args()

    failures = []
    for label, python, run in (
        ("読み上げモデル", args.server_python, lambda p: prepare_tts(p, args.port)),
        ("BGM除去モデル", args.extractor_python, prepare_extractor),
    ):
        if not python or not os.path.exists(python):
            continue
        try:
            run(python)
        except Exception as error:  # noqa: BLE001 - 片方が失敗しても、もう片方は済ませる
            failures.append(f"{label}: {error}")
    if failures:
        print(f"PREPARE_ERROR:{' / '.join(failures)}", flush=True)
        return 1
    report(100, "モデルの準備が完了しました")
    return 0


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(main())
