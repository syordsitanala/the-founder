# ==============================================================================
#  GENERATOR: scripts\vps_bootstrap_acc2.ps1 (bridge akun kedua)
# ------------------------------------------------------------------------------
#  Merakit SATU berkas mandiri untuk VPS: berkas bridge ditanam base64, token
#  bridge & rahasia HMAC akun kedua dibaca dari .env lokal. Password MT5 akun
#  kedua TIDAK ikut - diketik langsung di VPS saat skrip berjalan.
#
#  Generator ini tidak memuat rahasia (aman di repo). Keluarannya memuat
#  token, karena itu di-.gitignore.
#
#  Jalankan dari akar repo:
#      powershell -ExecutionPolicy Bypass -File scripts\build_vps_bootstrap_acc2.ps1
# ==============================================================================

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$envPath  = Join-Path $repoRoot '.env'
$outPath  = Join-Path $PSScriptRoot 'vps_bootstrap_acc2.ps1'

if (-Not (Test-Path $envPath)) { throw ".env tidak ditemukan di $envPath" }

$envMap = @{}
foreach ($line in Get-Content $envPath) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
        $envMap[$Matches[1]] = $Matches[2].Trim()
    }
}

$needed = @('MT5_ACC2_LOGIN', 'MT5_ACC2_BRIDGE_URL', 'MT5_ACC2_BRIDGE_TOKEN', 'MT5_ACC2_MANUAL_HMAC_SECRET', 'VM_BRIDGE_URL', 'MT5_SERVER')
$blank  = $needed | Where-Object { [string]::IsNullOrWhiteSpace($envMap[$_]) }
if ($blank) { throw "Kunci berikut kosong/absen di .env: $($blank -join ', ')" }

$primaryUrl = $envMap['VM_BRIDGE_URL'].TrimEnd('/')
$acc2Url    = $envMap['MT5_ACC2_BRIDGE_URL'].TrimEnd('/')
if ($acc2Url -ne "$primaryUrl/acc2") { throw "MT5_ACC2_BRIDGE_URL harus $primaryUrl/acc2 (dapat $acc2Url)." }
$domain = ([Uri]$primaryUrl).Host
$server = if ($envMap['MT5_ACC2_SERVER']) { $envMap['MT5_ACC2_SERVER'] } else { $envMap['MT5_SERVER'] }
if ($envMap['MT5_ACC2_LOGIN'] -eq $envMap['MT5_LOGIN']) { throw 'MT5_ACC2_LOGIN sama dengan MT5_LOGIN (akun utama).' }

function Quote([string]$s) { "'" + $s.Replace("'", "''") + "'" }

$bridgeFiles = @(
    'mt5_account.py',
    'mt5_lock.py',
    'mt5_bridge.py',
    'mt5_fastapi_bridge.py',
    'mt5_trade_executor.py',
    'generate_candlestick_chart.py',
    'mt5_manual_order.py',
    'mt5_bridge_server.py',
    'mt5_probe_terminal.py',
    'mt5_verify_account_profile.py',
    '4_START_API_BRIDGE_ACC2.bat',
    'setup_bridge_acc2_autostart.ps1'
)

$sb = New-Object System.Text.StringBuilder
foreach ($name in $bridgeFiles) {
    $src = Join-Path $repoRoot "scripts\$name"
    if (-Not (Test-Path $src)) { throw "Berkas bridge hilang: $src" }
    $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($src))
    [void]$sb.AppendLine("`$EMBEDDED[$(Quote $name)] = '$b64'")
}

$template = Get-Content (Join-Path $PSScriptRoot 'vps_bootstrap_acc2.template.ps1') -Raw

$out = $template.
    Replace('@@FILES@@',        $sb.ToString().TrimEnd()).
    Replace('@@LOGIN_PLAIN@@',  $envMap['MT5_ACC2_LOGIN']).
    Replace('@@DOMAIN_PLAIN@@', $domain).
    Replace('@@LOGIN@@',        (Quote $envMap['MT5_ACC2_LOGIN'])).
    Replace('@@SERVER@@',       (Quote $server)).
    Replace('@@TOKEN@@',        (Quote $envMap['MT5_ACC2_BRIDGE_TOKEN'])).
    Replace('@@HMAC@@',         (Quote $envMap['MT5_ACC2_MANUAL_HMAC_SECRET'])).
    Replace('@@DOMAIN@@',       (Quote $domain))

[IO.File]::WriteAllText($outPath, $out, (New-Object System.Text.UTF8Encoding $true))

$kb = [math]::Round((Get-Item $outPath).Length / 1KB, 1)
Write-Host "[OK] $outPath ditulis ($kb KB, $($bridgeFiles.Count) berkas tertanam)." -ForegroundColor Green
Write-Host "     Akun kedua #$($envMap['MT5_ACC2_LOGIN']) -> https://$domain/acc2 (port lokal 8001)." -ForegroundColor Gray
Write-Host '     Berkas ini memuat token bridge & rahasia HMAC - jangan dibagikan.' -ForegroundColor Yellow
