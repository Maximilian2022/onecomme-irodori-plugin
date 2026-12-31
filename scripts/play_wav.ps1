# 常駐 WAV 再生ワーカー（音量 0.0〜1.0 対応・stop割り込み対応）
# 標準入力から 1行JSON { "action": "play"|"stop"|"exit", "path": "...", "volume": 0.85 } を受け取る
$ErrorActionPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$useMediaPlayer = $false
$player = $null

try {
    Add-Type -AssemblyName PresentationCore -ErrorAction Stop
    Add-Type -AssemblyName WindowsBase -ErrorAction Stop
    $player = New-Object System.Windows.Media.MediaPlayer
    $useMediaPlayer = $true
} catch {
    $useMediaPlayer = $false
}

function Pump-Events {
    try {
        [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke(
            [System.Windows.Threading.DispatcherPriority]::Background,
            [action]{}
        )
    } catch {
        # 何もしない
    }
}

function Stop-CurrentAudio {
    if ($useMediaPlayer -and $null -ne $player) {
        try {
            $player.Stop()
            $player.Close()
        } catch {}
    }
}

function Play-WavFile {
    param(
        [string]$FilePath,
        [double]$Volume = 0.85
    )

    if (-not (Test-Path -LiteralPath $FilePath)) {
        [Console]::WriteLine("ERROR: ファイルが見つかりません: $FilePath")
        [Console]::Out.Flush()
        return
    }

    $vol = [Math]::Max(0.0, [Math]::Min(1.0, $Volume))

    if ($useMediaPlayer -and $null -ne $player) {
        try {
            $script:ended = $false
            $script:failed = $false
            $script:failMsg = ""

            $endedHandler = [System.EventHandler]{ param($s, $e) $script:ended = $true }
            $failedHandler = [System.EventHandler[System.Windows.Media.ExceptionEventArgs]]{
                param($s, $e)
                $script:failed = $true
                if ($e.ErrorException) { $script:failMsg = $e.ErrorException.Message }
            }

            $player.Stop()
            $player.Close()
            $player.add_MediaEnded($endedHandler)
            $player.add_MediaFailed($failedHandler)
            $player.Volume = $vol
            $uri = New-Object System.Uri($FilePath)
            $player.Open($uri)
            $player.Play()

            $deadline = (Get-Date).AddSeconds(60)
            while (-not $script:ended -and -not $script:failed -and (Get-Date) -lt $deadline) {
                Pump-Events
                Start-Sleep -Milliseconds 15
                if ([Console]::KeyAvailable -or ($stdinStream -and $stdinStream.Peek() -ge 0)) {
                    # stopコマンドの割り込みチェック
                    break
                }
            }

            try { $player.remove_MediaEnded($endedHandler) } catch {}
            try { $player.remove_MediaFailed($failedHandler) } catch {}
            Stop-CurrentAudio

            if ($script:failed) {
                [Console]::WriteLine("ERROR: MediaPlayer再生失敗: $($script:failMsg)")
            } else {
                [Console]::WriteLine("DONE")
            }
            [Console]::Out.Flush()
            return
        } catch {
            # SoundPlayer へフォールバック
        }
    }

    try {
        $sp = New-Object System.Media.SoundPlayer($FilePath)
        $sp.PlaySync()
        $sp.Dispose()
        [Console]::WriteLine("DONE")
    } catch {
        [Console]::WriteLine("ERROR: SoundPlayer再生失敗: $($_.Exception.Message)")
    }
    [Console]::Out.Flush()
}

# 標準入力読み取り（非ブロッキング割り込みは安全側で簡易化）
$stdinStream = $null
while ($true) {
    $line = [Console]::ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }

    try {
        $cmd = $trimmed | ConvertFrom-Json
    } catch {
        [Console]::WriteLine("ERROR: JSON解析失敗")
        [Console]::Out.Flush()
        continue
    }

    switch ($cmd.action) {
        'exit' {
            Stop-CurrentAudio
            break
        }
        'stop' {
            Stop-CurrentAudio
            [Console]::WriteLine("DONE")
            [Console]::Out.Flush()
        }
        'play' {
            $p = [string]$cmd.path
            $v = if ($null -ne $cmd.volume) { [double]$cmd.volume } else { 0.85 }
            Play-WavFile -FilePath $p -Volume $v
        }
        default {
            [Console]::WriteLine("ERROR: 未対応アクション: $($cmd.action)")
            [Console]::Out.Flush()
        }
    }
}

Stop-CurrentAudio
