# 常駐 WAV 再生ワーカー（再生中の stop 割り込み対応）
# 標準入力から 1行JSON { "action": "play"|"stop"|"exit", "id": "...", "path": "...", "durationMs": 1234 } を受け取る
# 標準出力へは READY / STARTED <id> / DONE <id> / ERROR <id> <message> を1行ずつ返す
# ※ 音量は送信側（audio-player.js）で波形に適用済み。MediaPlayer は再生開始まで約180msかかるため使わない
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8

# [Console]::KeyAvailable はリダイレクトされた標準入力では例外になるため、
# 生ストリームの非同期読み取りで再生中もコマンドを監視する
$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$readTask = $reader.ReadLineAsync()
$player = New-Object System.Media.SoundPlayer

function Send-Line {
    param([string]$Text)
    [Console]::Out.WriteLine(($Text -replace '[\r\n]+', ' '))
    [Console]::Out.Flush()
}

Send-Line 'READY'

$running = $true
while ($running) {
    $line = $readTask.GetAwaiter().GetResult()
    if ($null -eq $line) { break }
    $readTask = $reader.ReadLineAsync()
    if (-not $line.Trim()) { continue }

    $id = '-'
    try {
        $cmd = $line | ConvertFrom-Json
        if ($cmd.id) { $id = [string]$cmd.id }
        switch ($cmd.action) {
            'exit' { $running = $false }
            'stop' { }  # 再生中なら下の Wait が既に中断している
            'play' {
                $player.SoundLocation = [string]$cmd.path
                $player.Load()
                $player.Play()
                Send-Line "STARTED $id"
                # 再生が終わるか、次のコマンド（stop / exit / 切断）が届くまで待つ
                $null = $readTask.Wait([int]$cmd.durationMs)
                $player.Stop()
                Send-Line "DONE $id"
            }
            default { throw "未対応アクション: $($cmd.action)" }
        }
    } catch {
        Send-Line "ERROR $id $($_.Exception.Message)"
    }
}

$player.Stop()
