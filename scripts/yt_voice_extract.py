#!/usr/bin/env python3
"""
YouTube URL から指定区間のみをダウンロードし、BGM・雑音除去＋無音カット＋正規化を行って
Irodori-TTS の参照音声用 48kHz モノラル WAV を生成するスクリプト。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def emit_progress(step: str, percent: int, message: str, warning: str = "") -> None:
    payload = {"step": step, "percent": percent, "message": message}
    if warning:
        payload["warning"] = warning
    print(f"PROGRESS:{json.dumps(payload, ensure_ascii=False)}", flush=True)


def emit_result(output_path: str, warning: str = "") -> None:
    payload = {"output": output_path}
    if warning:
        payload["warning"] = warning
    print(f"RESULT:{json.dumps(payload, ensure_ascii=False)}", flush=True)


def find_ffmpeg(explicit: str | None) -> str:
    if explicit and os.path.isfile(explicit):
        return explicit
    found = shutil.which("ffmpeg")
    if found:
        return found
    raise FileNotFoundError("ffmpeg が見つかりません。setup.bat を実行するか PATH に ffmpeg を追加してください。")


def format_hhmmss(seconds: float) -> str:
    total = max(0, int(round(seconds)))
    h = total // 3600
    m = (total % 3600) // 60
    s = total % 60
    return f"{h:02d}:{m:02d}:{s:02d}"


def download_section(url: str, start_sec: float, duration_sec: float, out_dir: Path, ffmpeg_bin: str) -> Path:
    end_sec = start_sec + duration_sec
    section = f"*{format_hhmmss(start_sec)}-{format_hhmmss(end_sec)}"
    out_template = str(out_dir / "raw.%(ext)s")

    emit_progress("download", 15, f"YouTubeから区間音声を取得中 ({format_hhmmss(start_sec)}〜{format_hhmmss(end_sec)})...")

    # 同一環境の yt-dlp Pythonモジュールを優先利用
    cmd = [
        sys.executable, "-m", "yt_dlp",
        "--no-playlist",
        "--force-keyframes-at-cuts",
        "--download-sections", section,
        "-f", "bestaudio/best",
        "--extract-audio",
        "--audio-format", "wav",
        "--audio-quality", "0",
        "--ffmpeg-location", str(Path(ffmpeg_bin).parent),
        "-o", out_template,
        url,
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        # もし python -m yt_dlp が無ければ PATH の yt-dlp へフォールバック
        ytdlp_bin = shutil.which("yt-dlp")
        if ytdlp_bin:
            cmd[0:3] = [ytdlp_bin]
            res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            err = (res.stderr or res.stdout or "yt-dlp 実行エラー").strip()
            raise RuntimeError(f"YouTube音声のダウンロードに失敗しました: {err[-400:]}")

    wav_files = sorted(out_dir.glob("raw*.wav"))
    if not wav_files:
        # 念のため任意の音声ファイルを探す
        candidates = [p for p in out_dir.iterdir() if p.is_file() and p.stem.startswith("raw")]
        if not candidates:
            raise RuntimeError("ダウンロードされた音声ファイルが見つかりませんでした。")
        src = candidates[0]
        converted = out_dir / "raw.wav"
        subprocess.run(
            [ffmpeg_bin, "-y", "-i", str(src), "-ac", "1", "-ar", "48000", str(converted)],
            check=True,
            capture_output=True,
        )
        return converted

    # 48kHz モノラル WAV に揃えて後続処理を安定化
    normalized = out_dir / "raw_48k.wav"
    subprocess.run(
        [ffmpeg_bin, "-y", "-i", str(wav_files[0]), "-ac", "1", "-ar", "48000", str(normalized)],
        check=True,
        capture_output=True,
    )
    return normalized


def load_input(source: Path, duration_sec: float, out_dir: Path, ffmpeg_bin: str) -> Path:
    emit_progress("load", 15, "音声を読み込んでいます...")
    normalized = out_dir / "raw_48k.wav"
    res = subprocess.run(
        [ffmpeg_bin, "-y", "-i", str(source), "-t", str(duration_sec), "-vn", "-ac", "1", "-ar", "48000", str(normalized)],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    if res.returncode != 0:
        raise RuntimeError(f"音声ファイルを読み込めませんでした: {(res.stderr or '').strip()[-300:]}")
    return normalized


def separate_vocals(input_wav: Path, out_dir: Path, ffmpeg_bin: str) -> tuple[Path, str]:
    emit_progress("separate", 50, "AIモデルでBGM・ゲーム音・雑音を除去しています（CPU処理のためGPU負荷ゼロ）...")
    warning = ""
    try:
        from audio_separator.separator import Separator

        # 保存先が指定されているのにフォルダが無いと audio-separator が失敗するため、先に作る
        if os.environ.get("AUDIO_SEPARATOR_MODEL_DIR"):
            os.makedirs(os.environ["AUDIO_SEPARATOR_MODEL_DIR"], exist_ok=True)
        sep_dir = out_dir / "sep"
        sep_dir.mkdir(parents=True, exist_ok=True)
        separator = Separator(
            output_dir=str(sep_dir),
            output_format="WAV",
            output_single_stem="Vocals",
        )
        separator.load_model(model_filename="UVR-MDX-NET-Inst_HQ_3.onnx")
        outputs = separator.separate(str(input_wav))
        if outputs:
            out_path = Path(outputs[0])
            if not out_path.is_absolute():
                out_path = sep_dir / out_path
            if out_path.exists():
                return out_path, ""
        warning = "ボーカル分離出力が見つからなかったため、軽量ノイズ除去 (ffmpeg afftdn) に切り替えました。"
    except Exception as exc:
        warning = f"AIボーカル分離に失敗したため軽量ノイズ除去にフォールバックしました: {exc}"

    emit_progress("separate", 60, "軽量ノイズ除去 (ffmpeg afftdn) を適用中...", warning=warning)
    denoised = out_dir / "denoised.wav"
    subprocess.run(
        [
            ffmpeg_bin, "-y", "-i", str(input_wav),
            "-af", "highpass=f=85,lowpass=f=12000,afftdn=nf=-25",
            "-ac", "1", "-ar", "48000", str(denoised),
        ],
        check=True,
        capture_output=True,
    )
    return denoised, warning


def finalize_reference_wav(input_wav: Path, output_path: Path, max_clip_sec: int, ffmpeg_bin: str) -> None:
    emit_progress("finalize", 82, "無音区間カット・音量正規化 (-16 LUFS)・トリミングを実行中...")
    output_path.parent.mkdir(parents=True, exist_ok=True)

    # ハイパス → 無音除去 → ラウドネス正規化 → 最大秒数で切り出し
    af_chain = (
        "highpass=f=80,"
        "silenceremove=start_periods=1:start_silence=0.15:start_threshold=-42dB:"
        "stop_periods=-1:stop_duration=0.35:stop_threshold=-42dB,"
        "loudnorm=I=-16:TP=-1.5:LRA=11"
    )
    cmd = [
        ffmpeg_bin, "-y", "-i", str(input_wav),
        "-af", af_chain,
        "-t", str(max(5, max_clip_sec)),
        "-ac", "1",
        "-ar", "48000",
        "-c:a", "pcm_s16le",
        str(output_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0 or not output_path.exists() or output_path.stat().st_size < 4096:
        # 無音カットが厳しすぎた場合は緩い設定でリトライ
        fallback_cmd = [
            ffmpeg_bin, "-y", "-i", str(input_wav),
            "-af", "highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11",
            "-t", str(max(5, max_clip_sec)),
            "-ac", "1",
            "-ar", "48000",
            "-c:a", "pcm_s16le",
            str(output_path),
        ]
        subprocess.run(fallback_cmd, check=True, capture_output=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="YouTube URL から Irodori-TTS 参照音声を抽出・最適化する")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--url", help="YouTube URL")
    source.add_argument("--input", help="録音・音声ファイルのパス")
    parser.add_argument("--output", required=True, help="出力WAVファイルパス")
    parser.add_argument("--start", type=float, default=0.0, help="開始秒")
    parser.add_argument("--duration", type=float, default=45.0, help="取得する長さ（秒）")
    parser.add_argument("--max-clip", type=int, default=30, help="最終参照音声の最大秒数")
    parser.add_argument("--remove-bgm", action="store_true", help="BGM・雑音を除去する")
    parser.add_argument("--ffmpeg", default=None, help="ffmpeg 実行パス")
    args = parser.parse_args()

    try:
        ffmpeg_bin = find_ffmpeg(args.ffmpeg)
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    output_path = Path(args.output).resolve()
    warning = ""

    with tempfile.TemporaryDirectory(prefix="onecom_irodori_yt_") as tmp_str:
        tmp_dir = Path(tmp_str)
        try:
            if args.input:
                raw_wav = load_input(Path(args.input), args.duration, tmp_dir, ffmpeg_bin)
            else:
                raw_wav = download_section(args.url, args.start, args.duration, tmp_dir, ffmpeg_bin)
            source_for_final = raw_wav
            if args.remove_bgm:
                source_for_final, warning = separate_vocals(raw_wav, tmp_dir, ffmpeg_bin)
            finalize_reference_wav(source_for_final, output_path, args.max_clip, ffmpeg_bin)
            emit_progress("done", 100, "参照音声の最適化と登録が完了しました！", warning=warning)
            emit_result(str(output_path), warning=warning)
            return 0
        except Exception as exc:
            print(f"ERROR: {exc}", file=sys.stderr)
            return 1


if __name__ == "__main__":
    raise SystemExit(main())
