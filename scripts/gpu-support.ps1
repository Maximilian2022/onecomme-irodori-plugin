# 同梱する PyTorch (CUDA 12.8) が使える NVIDIA GPU があるかを調べる
# GTX 10 シリーズ以前 (Compute Capability 7.0 未満) と AMD は使えない。判定は src/hardware-detector.js と揃えること
function Test-CudaGpu {
    try {
        $caps = & nvidia-smi --query-gpu=compute_cap --format=csv,noheader 2>$null
        if ($LASTEXITCODE -eq 0) {
            foreach ($cap in @($caps)) {
                if ("$cap" -match '^\s*(\d+)\.\d+' -and [int]$Matches[1] -ge 7) { return $true }
            }
        }
    } catch {}
    return $false
}

# PyTorch の iGPU 版 (XPU) を自動で選んでよい、新しい Intel 内蔵 GPU (Core Ultra 世代) があるか
function Test-ModernIntelIgpu {
    return [bool](Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^Intel\(R\) (Arc\(TM\) )?(Graphics|Pro Graphics|1[34]\dV)' })
}
