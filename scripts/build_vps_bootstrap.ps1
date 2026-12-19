# ==============================================================================
#  GENERATOR: scripts\vps_bootstrap.ps1
# ------------------------------------------------------------------------------
#  Merakit SATU berkas mandiri yang menjalankan langkah 4-8 migrasi MT5 bridge
#  di VPS (lihat docs/PROGRESS_MT5_VPS.md). Berkas hasilnya memuat:
#
#    - keenam berkas bridge, ditanam sebagai base64 (jadi tidak perlu transfer
#      berkas terpisah lewat RDP - cukup bawa satu .ps1)
#    - kredensial akun, dibaca dari .env lokal saat generate
#
#  Generator ini sendiri TIDAK memuat kredensial, jadi aman disimpan di repo.
#  Keluarannya memuat kredensial, karena itu di-.gitignore.
#
#  Jalankan dari akar repo:
#      powershell -ExecutionPolicy Bypass -File scripts\build_vps_bootstrap.ps1
# ==============================================================================

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$envPath  = Join-Path $repoRoot '.env'
$outPath  = Join-Path $PSScriptRoot 'vps_bootstrap.ps1'

if (-Not (Test-Path $envPath)) { throw ".env tidak ditemukan di $envPath" }

# ------------------------------------------------------- baca kredensial .env --
# Kredensial hanya mengalir dari .env; tidak pernah jadi literal di berkas ini.
$envMap = @{}
foreach ($line in Get-Content $envPath) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
        $envMap[$Matches[1]] = $Matches[2].Trim()
    }
}

$needed = @('MT5_LOGIN', 'MT5_PASSWORD', 'MT5_SERVER', 'GOLD_SYMBOL', 'MT5_BRIDGE_TOKEN')
$blank  = $needed | Where-Object { [string]::IsNullOrWhiteSpace($envMap[$_]) }
if ($blank) { throw "Kunci berikut kosong/absen di .env: $($blank -join ', ')" }

# Kutip tunggal PowerShell: satu-satunya escape adalah '' untuk '
function Quote([string]$s) { "'" + $s.Replace("'", "''") + "'" }

# ----------------------------------------------- tanam berkas bridge (base64) --
$bridgeFiles = @(
    'mt5_account.py',
    'mt5_bridge.py',
    'mt5_fastapi_bridge.py',
    'generate_candlestick_chart.py',
    '3_START_API_BRIDGE.bat',
    'setup_bridge_autostart.ps1'
)

$sb = New-Object System.Text.StringBuilder
foreach ($name in $bridgeFiles) {
    $src = Join-Path $repoRoot "scripts\$name"
    if (-Not (Test-Path $src)) { throw "Berkas bridge hilang: $src" }
    $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($src))
    [void]$sb.AppendLine("`$EMBEDDED[$(Quote $name)] = '$b64'")
}

# ------------------------------------------------------------------- template --
$template = Get-Content (Join-Path $PSScriptRoot 'vps_bootstrap.template.ps1') -Raw

$out = $template.
    Replace('@@FILES@@',    $sb.ToString().TrimEnd()).
    Replace('@@LOGIN@@',    (Quote $envMap['MT5_LOGIN'])).
    Replace('@@PASSWORD@@', (Quote $envMap['MT5_PASSWORD'])).
    Replace('@@SERVER@@',   (Quote $envMap['MT5_SERVER'])).
    Replace('@@GOLD@@',     (Quote $envMap['GOLD_SYMBOL'])).
    Replace('@@TOKEN@@',    (Quote $envMap['MT5_BRIDGE_TOKEN']))

# BOM UTF-8: PowerShell 5.1 di Windows Server salah menebak encoding tanpa ini,
# dan karakter non-ASCII di pesan jadi rusak.
[IO.File]::WriteAllText($outPath, $out, (New-Object System.Text.UTF8Encoding $true))

$kb = [math]::Round((Get-Item $outPath).Length / 1KB, 1)
Write-Host "[OK] $outPath ditulis ($kb KB, $($bridgeFiles.Count) berkas tertanam)." -ForegroundColor Green
Write-Host "     Berkas ini memuat kredensial asli - jangan dibagikan." -ForegroundColor Yellow
