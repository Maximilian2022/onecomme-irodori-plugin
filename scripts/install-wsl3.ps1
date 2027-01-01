# WSL 3（wslc.exe）を導入・更新する。インストーラーと設定画面の両方から使う
# まっさらな PC では PowerShell 7 が無いため、Windows PowerShell 5.1 でも動く書き方にすること
# 終了コード 0=使える状態 / 1=導入できなかった / 2=Windows の再起動が必要
param(
    [string]$WslDir = 'C:\Program Files\WSL',
    [string]$WslExe = "$env:SystemRoot\System32\wsl.exe"
)

function Test-Wslc {
    $wslc = Join-Path $WslDir 'wslc.exe'
    if (-not (Test-Path -LiteralPath $wslc)) { return $false }
    & $wslc images *> $null
    return $LASTEXITCODE -eq 0
}

if (Test-Wslc) { exit 0 }

# 古い WSL があるときだけ --update を使う。WSL が入っていない PC の wsl.exe は導入用の入口だけで、
# --update では導入できない。wslc.exe があるのに動かないときは、--install で必要な Windows の機能を有効にする
$hasWslc = Test-Path -LiteralPath (Join-Path $WslDir 'wslc.exe')
$onlyUpdate = -not $hasWslc -and (Test-Path -LiteralPath (Join-Path $WslDir 'wsl.exe'))
$wslArgs = if ($onlyUpdate) { '--update' } else { '--install --no-distribution' }
try {
    # 失敗したときだけ、理由を読めるように画面を残す
    Start-Process -FilePath "$env:SystemRoot\System32\cmd.exe" -Verb RunAs -Wait -ErrorAction Stop `
        -ArgumentList "/c `"`"$WslExe`" $wslArgs || pause`""
} catch {
    exit 1 # 管理者の確認画面で「いいえ」が選ばれた
}

if (Test-Wslc) { exit 0 }
if (-not $onlyUpdate -or (Test-Path -LiteralPath (Join-Path $WslDir 'wslc.exe'))) { exit 2 }
exit 1
