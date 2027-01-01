#!/usr/bin/env python3
"""
DeNA の PDD 蒸留モデルで Irodori-TTS-Server を起動する。

標準の irodori-tts は、ステップごとに出力層を持つ PDD の重みを読み込めない。
配布元 (https://huggingface.co/dena-ai/Irodori-TTS-v5-Small-PDD-4step, MIT) の手順に沿って、
モデルの組み立てと生成の処理だけを差し替えてから、いつものサーバーを起動する。
"""

from __future__ import annotations

import importlib.util
import math
import os
import re
import runpy
import sys

SERVER_PYTHONS = ("/app/server/.venv/bin/python", "/app/venv/bin/python")


def use_server_python() -> None:
    """コンテナでは、サーバーの入った Python で自分を起動し直す"""
    if importlib.util.find_spec("irodori_tts"):
        return
    python = next((p for p in SERVER_PYTHONS if os.path.exists(p) and p != sys.executable), "")
    if not python:
        raise SystemExit("irodori_tts が見つかりません。セットアップをやり直してください。")
    os.execv(python, [python, os.path.abspath(__file__), *sys.argv[1:]])


def enable_pdd(steps: int) -> None:
    import torch
    import irodori_tts.checkpoint as checkpoint
    import irodori_tts.generation as generation

    class PDDModel(checkpoint.TextToLatentRFDiT):
        """出力層に、ステップごとの速度をまとめて持つモデル"""

        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            out = self.out_proj
            self.out_proj = torch.nn.Linear(out.in_features, steps * out.out_features)

    # 学習時と同じ、ノイズ (t=1) から音声 (t=0) への時間の刻み
    grid = torch.cos(torch.arange(129, dtype=torch.float64) * math.pi / 256)
    grid[0], grid[-1] = 1.0, 0.0
    schedule = grid.float()[:: 128 // steps]

    @torch.inference_mode()
    def sample_pdd(model, conditions, latent_mask, *, initial_noise, use_context_kv_cache=True, **_):
        x = initial_noise.float()
        context = model.project_context(conditions) if use_context_kv_cache else None
        times = schedule.to(x.device)
        for i in range(steps):
            t = times[i].expand(x.shape[0]).to(model.dtype)
            out = model.velocity(x.to(model.dtype), t, conditions, latent_mask, context_kv=context)
            velocity = out.reshape(*x.shape[:2], steps, x.shape[2])[:, :, i].float()
            x = x + (times[i + 1] - times[i]) * velocity
        return x.to(model.dtype)

    checkpoint.TextToLatentRFDiT = PDDModel
    generation.sample_euler_rf_cfg = sample_pdd


def main() -> None:
    use_server_python()
    if os.environ.get("NEO_CACHE_DIR"):
        os.makedirs(os.environ["NEO_CACHE_DIR"], exist_ok=True)
    match = re.search(r"PDD-(\d+)step", os.environ.get("IRODORI_HF_CHECKPOINT", ""))
    if match:
        enable_pdd(int(match.group(1)))
    runpy.run_module("irodori_openai_tts", run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
