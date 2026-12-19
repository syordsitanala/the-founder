# ==============================================================================
#  MT5 BRIDGE - BOOTSTRAP VPS (langkah 4-8 docs/PROGRESS_MT5_VPS.md)
# ------------------------------------------------------------------------------
#  DIHASILKAN OLEH scripts\build_vps_bootstrap.ps1 - JANGAN SUNTING LANGSUNG.
#  Sunting scripts\vps_bootstrap.template.ps1 lalu generate ulang.
#
#  Berkas ini mandiri: keenam berkas bridge tertanam sebagai base64, jadi tidak
#  ada transfer berkas terpisah yang bisa terlewat. Cukup bawa satu berkas ini
#  ke VPS, lalu jalankan di PowerShell ADMINISTRATOR:
#
#      powershell -ExecutionPolicy Bypass -File C:\vps_bootstrap.ps1
#
#  Yang dikerjakan, berurutan dan berhenti pada kegagalan pertama:
#    1. menulis berkas bridge ke C:\TheFounderQuantBridge
#    2. memastikan Python 3.11 ada di C:\Python311 (mengunduh bila perlu)
#    3. memasang dependensi dan membuktikan semuanya bisa diimpor
#    4. mencari terminal64.exe yang sebenarnya terpasang
#    5. menulis env var scope Machine DAN ke proses ini
#    6. membuka port 8000 di Windows Firewall
#    7. memverifikasi login MT5
#    8. memasang Scheduled Task lalu menyalakan bridge
#    9. menguji bridge dari dalam VPS sendiri
#
#  MEMUAT KREDENSIAL AKUN ASLI. Hapus dari VPS setelah selesai:
#      Remove-Item C:\vps_bootstrap.ps1
# ==============================================================================

#Requires -RunAsAdministrator

$ErrorActionPreference = 'Stop'

$WorkDir = 'C:\TheFounderQuantBridge'
$Python  = 'C:\Python311\python.exe'
$PyUrl   = 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe'

function Step($n, $t) { Write-Host "`n=== [$n/9] $t" -ForegroundColor Cyan }
function Ok($m)       { Write-Host "[OK]    $m" -ForegroundColor Green }
function Warn($m)     { Write-Host "[WARN]  $m" -ForegroundColor Yellow }
function Fail($m)     { Write-Host "[GAGAL] $m" -ForegroundColor Red; exit 1 }

$EMBEDDED = @{}
@@FILES@@

# ---------------------------------------------------------------------- 1/9 --
Step 1 'Menulis berkas bridge'

New-Item -ItemType Directory -Force -Path $WorkDir            | Out-Null
New-Item -ItemType Directory -Force -Path "$WorkDir\logs"     | Out-Null
foreach ($name in $EMBEDDED.Keys) {
    [IO.File]::WriteAllBytes((Join-Path $WorkDir $name),
                             [Convert]::FromBase64String($EMBEDDED[$name]))
}
Ok "$($EMBEDDED.Count) berkas ditulis ke $WorkDir"

# ---------------------------------------------------------------------- 2/9 --
Step 2 'Python 3.11'

if (-Not (Test-Path $Python)) {
    Warn "Belum ada di $Python - mengunduh installer (~25 MB)..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $inst = Join-Path $env:TEMP 'python-3.11.9-amd64.exe'
    Invoke-WebRequest -Uri $PyUrl -OutFile $inst -UseBasicParsing

    # TargetDir wajib C:\Python311 - path itu di-hardcode di 3_START_API_BRIDGE.bat,
    # yang dipakai Scheduled Task. Instalasi ke tempat lain membuat auto-start mati
    # diam-diam setelah reboot.
    Start-Process -FilePath $inst -Wait -ArgumentList @(
        '/quiet', 'InstallAllUsers=1', 'TargetDir=C:\Python311',
        'PrependPath=0', 'Include_pip=1', 'Include_test=0'
    )
    if (-Not (Test-Path $Python)) { Fail 'Instalasi Python gagal.' }
}
Ok ((& $Python --version 2>&1) -join ' ')

# ---------------------------------------------------------------------- 3/9 --
Step 3 'Dependensi Python'

& $Python -m pip install --upgrade pip --quiet --disable-pip-version-check
& $Python -m pip install --quiet --disable-pip-version-check `
    MetaTrader5 fastapi uvicorn pillow pandas mplfinance matplotlib
if ($LASTEXITCODE -ne 0) { Fail 'pip install gagal - gulir ke atas untuk pesannya.' }

# Exit code pip tidak cukup: fastapi/uvicorn/pillow pernah "terpasang" tapi gagal
# diimpor, dan baru ketahuan saat bridge mati. Buktikan impornya sekarang.
$probe = & $Python -c "import MetaTrader5,fastapi,uvicorn,PIL,pandas,mplfinance,matplotlib;print('IMPORT_OK')" 2>&1
if ("$probe" -notmatch 'IMPORT_OK') { Fail "Impor dependensi gagal:`n$probe" }
Ok 'Semua dependensi terpasang dan bisa diimpor.'

# ---------------------------------------------------------------------- 4/9 --
Step 4 'Mencari terminal64.exe'

# Tiap broker memasang ke folder bermerek, jadi path tidak boleh ditebak.
$roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:APPDATA) |
         Where-Object { $_ -and (Test-Path $_) }
$found = foreach ($r in $roots) {
    Get-ChildItem $r -Filter terminal64.exe -Recurse -Depth 4 -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty FullName
}
$found = @($found | Select-Object -Unique)

if ($found.Count -eq 0) {
    Fail "terminal64.exe tidak ditemukan. MetaTrader 5 belum terpasang, atau ada di lokasi tidak lazim - cari manual lalu set MT5_TERMINAL_PATH sendiri."
}
$TerminalPath = $found[0]
if ($found.Count -gt 1) {
    Warn "Ada $($found.Count) terminal terpasang; dipilih yang pertama."
    $found | ForEach-Object { Write-Host "        $_" -ForegroundColor Gray }
}
Ok $TerminalPath

# ---------------------------------------------------------------------- 5/9 --
Step 5 'Env var scope Machine'

$vars = [ordered]@{
    MT5_LOGIN         = @@LOGIN@@
    MT5_PASSWORD      = @@PASSWORD@@
    MT5_SERVER        = @@SERVER@@
    GOLD_SYMBOL       = @@GOLD@@
    MT5_BRIDGE_TOKEN  = @@TOKEN@@
    MT5_TERMINAL_PATH = $TerminalPath
}
foreach ($k in $vars.Keys) {
    [Environment]::SetEnvironmentVariable($k, $vars[$k], 'Machine')
    # Juga ke proses ini: scope Machine baru terbaca oleh proses yang lahir
    # SETELAH ini, jadi tanpa baris ini verifikasi di langkah 7 akan gagal
    # walau variabelnya sudah benar.
    Set-Item -Path "Env:$k" -Value $vars[$k]
}
Ok "$($vars.Count) variabel diset (Machine + proses ini)."

# ---------------------------------------------------------------------- 6/9 --
Step 6 'Windows Firewall port 8000'

if (Get-NetFirewallRule -DisplayName 'MT5 Bridge 8000' -ErrorAction SilentlyContinue) {
    Ok 'Aturan sudah ada.'
} else {
    New-NetFirewallRule -DisplayName 'MT5 Bridge 8000' -LocalPort 8000 `
        -Protocol TCP -Direction Inbound -Action Allow | Out-Null
    Ok 'Aturan inbound dibuat.'
}
Warn 'Ini baru lapis pertama. Firewall/security group di panel penyedia VPS harus dibuka terpisah.'

# ---------------------------------------------------------------------- 7/9 --
Step 7 'Verifikasi login MT5'

Push-Location $WorkDir
try { & $Python mt5_account.py } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) {
    Fail 'mt5_account.py gagal. Pastikan akun sudah login di terminal MT5 dan terminalnya tidak sedang menampilkan dialog.'
}
Ok 'Akun terbaca.'

# ---------------------------------------------------------------------- 8/9 --
Step 8 'Scheduled Task + menyalakan bridge'

& powershell -ExecutionPolicy Bypass -File (Join-Path $WorkDir 'setup_bridge_autostart.ps1')

# ---------------------------------------------------------------------- 9/9 --
Step 9 'Uji dari dalam VPS'

# Panggilan pertama memicu cold-start MT5 (initialize() meluncurkan terminal64.exe
# lalu login) - pernah terukur ~17 detik. Beri 90 detik sebelum menyerah.
$root = $null
$deadline = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $deadline) {
    try   { $root = Invoke-RestMethod 'http://127.0.0.1:8000/' -TimeoutSec 10; break }
    catch { Start-Sleep -Seconds 3 }
}
if (-Not $root) {
    Write-Host '--- 40 baris terakhir bridge.log ---' -ForegroundColor Yellow
    Get-Content "$WorkDir\logs\bridge.log" -Tail 40 -ErrorAction SilentlyContinue
    Fail 'Bridge tidak menjawab di localhost:8000.'
}
Ok "GET / -> $($root.status)"

try {
    $live = Invoke-RestMethod 'http://127.0.0.1:8000/api/mt5/live' -TimeoutSec 60 `
                -Headers @{ 'X-Bridge-Token' = $env:MT5_BRIDGE_TOKEN }
    Ok "GET /api/mt5/live -> success=$($live.success)"
} catch {
    Warn "GET /api/mt5/live gagal: $_"
    Warn "Cek: Get-Content $WorkDir\logs\bridge.log -Tail 40"
}

# ------------------------------------------------------------------ ringkas --
Write-Host ''
Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' BOOTSTRAP SELESAI' -ForegroundColor Green
Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' Berikutnya, dari mesin lokal (langkah 9-11):' -ForegroundColor White
Write-Host '   curl http://43.128.110.55:8000/' -ForegroundColor Gray
Write-Host ''
Write-Host ' Kalau dari luar masih buntu padahal uji lokal di atas lulus,' -ForegroundColor White
Write-Host ' penyebabnya hampir pasti firewall panel penyedia VPS, bukan Windows.' -ForegroundColor White
Write-Host ''
Write-Host ' Hapus berkas ini - memuat kredensial:' -ForegroundColor Red
Write-Host "   Remove-Item '$PSCommandPath'" -ForegroundColor Gray
Write-Host ''
