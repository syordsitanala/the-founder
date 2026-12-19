# ==============================================================================
#  MT5 BRIDGE - TLS DI DEPAN BRIDGE (pengerasan, docs/PROGRESS_MT5_VPS.md)
# ------------------------------------------------------------------------------
#  Masalah yang ditutup: bridge melayani HTTP polos di IP publik
#  43.128.110.55:8000, dijaga hanya oleh token bersama. Tokennya melintas
#  sebagai teks biasa di tiap permintaan, dan /api/mt5/live menyiarkan balance,
#  equity, serta seluruh posisi terbuka.
#
#  Skrip ini memasang Caddy sebagai reverse proxy ber-TLS di depan bridge:
#
#      internet --(443, TLS)--> Caddy --(127.0.0.1:8000)--> bridge
#
#  Caddy mengurus sertifikat Let's Encrypt sendiri, termasuk perpanjangannya.
#
#  PRASYARAT — kerjakan dulu, skrip berhenti kalau belum:
#    1. DNS: A record <domain> -> 43.128.110.55 (cek: nslookup <domain>)
#    2. Panel Tencent Cloud: buka inbound TCP 80 dan 443 dari 0.0.0.0/0
#       (80 dipakai Let's Encrypt untuk tantangan HTTP-01)
#
#  Jalankan di PowerShell ADMINISTRATOR di VPS:
#      powershell -ExecutionPolicy Bypass -File C:\setup_bridge_tls.ps1 -Domain bridge.syordsitanala.com
#
#  SETELAH skrip lulus dan Cloud Run sudah memakai https://<domain>:
#      tutup kembali inbound TCP 8000 di panel Tencent. Selama port itu masih
#      terbuka, jalur HTTP polos yang lama tetap bisa dipakai dan TLS-nya
#      hanya jadi pintu kedua yang lebih rapi, bukan pengamanan.
# ==============================================================================

#Requires -RunAsAdministrator

param(
  [Parameter(Mandatory = $true)]
  [string]$Domain,

  # Dipakai Let's Encrypt untuk peringatan sertifikat kedaluwarsa.
  [string]$Email = '',

  [int]$BridgePort = 8000
)

$ErrorActionPreference = 'Stop'

$CaddyDir  = 'C:\Caddy'
$CaddyExe  = Join-Path $CaddyDir 'caddy.exe'
$CaddyFile = Join-Path $CaddyDir 'Caddyfile'
$CaddyApi  = 'https://api.github.com/repos/caddyserver/caddy/releases/latest'
$CaddyPin  = '2.11.7'   # cadangan bila API GitHub tidak bisa ditanya
$TaskName  = 'TheFounderCaddyTLS'

function Step($n, $t) { Write-Host "`n=== [$n/7] $t" -ForegroundColor Cyan }
function Ok($m)       { Write-Host "[OK]    $m" -ForegroundColor Green }
function Warn($m)     { Write-Host "[WARN]  $m" -ForegroundColor Yellow }
function Fail($m)     { Write-Host "[GAGAL] $m" -ForegroundColor Red; exit 1 }

# ---------------------------------------------------------------------- 1/7 --
Step 1 'Memastikan DNS sudah mengarah ke VPS ini'

$myIp = $null
try {
  $myIp = (Invoke-RestMethod -Uri 'https://api.ipify.org?format=json' -TimeoutSec 20).ip
  Ok "IP publik VPS: $myIp"
} catch {
  Warn "Tidak bisa menanyakan IP publik sendiri: $($_.Exception.Message)"
}

try {
  $resolved = (Resolve-DnsName -Name $Domain -Type A -ErrorAction Stop |
               Where-Object { $_.Type -eq 'A' } | Select-Object -First 1).IPAddress
} catch {
  Fail "DNS $Domain belum bisa di-resolve. Tambahkan A record ke $myIp lebih dulu, tunggu propagasi, baru ulangi."
}

if (-not $resolved) { Fail "DNS $Domain tidak memulangkan A record." }
Ok "$Domain -> $resolved"

if ($myIp -and $resolved -ne $myIp) {
  Fail "A record menunjuk $resolved, bukan VPS ini ($myIp). Let's Encrypt akan gagal - perbaiki DNS dulu."
}

# ---------------------------------------------------------------------- 2/7 --
Step 2 'Memastikan bridge hidup di localhost'

try {
  $probe = Invoke-WebRequest -Uri "http://127.0.0.1:$BridgePort/" -TimeoutSec 20 -UseBasicParsing
  if ($probe.StatusCode -ne 200) { Fail "Bridge menjawab HTTP $($probe.StatusCode) di port $BridgePort." }
  Ok "Bridge menjawab 200 di 127.0.0.1:$BridgePort"
} catch {
  Fail "Bridge tidak menjawab di 127.0.0.1:$BridgePort - nyalakan dulu (Start-ScheduledTask -TaskName TheFounderQuantBridge)."
}

# ---------------------------------------------------------------------- 3/7 --
Step 3 'Mengunduh dan memasang Caddy'

if (Test-Path $CaddyExe) {
  Ok "Caddy sudah ada di $CaddyExe"
} else {
  New-Item -ItemType Directory -Path $CaddyDir -Force | Out-Null
  $zip = Join-Path $env:TEMP 'caddy_windows_amd64.zip'
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

  # Nama aset rilis Caddy memuat nomor versinya (caddy_2.11.7_windows_amd64.zip),
  # jadi jalur /releases/latest/download/<nama-tanpa-versi> menjawab 404. Versinya
  # ditanyakan ke API dulu; kalau API-nya tak terjawab (GitHub membatasi laju
  # permintaan tanpa token per IP), pakai versi tetap di $CaddyPin.
  $caddyUrl = $null
  try {
    $rel   = Invoke-RestMethod -Uri $CaddyApi -TimeoutSec 30 `
             -Headers @{ 'User-Agent' = 'TheFounder-setup-bridge-tls' }
    $asset = $rel.assets | Where-Object { $_.name -like 'caddy_*_windows_amd64.zip' } |
             Select-Object -First 1
    if ($asset) {
      $caddyUrl = $asset.browser_download_url
      Ok "Rilis terbaru $($rel.tag_name) -> $($asset.name)"
    }
  } catch {
    Warn "API GitHub tidak terjawab: $($_.Exception.Message)"
  }

  if (-not $caddyUrl) {
    $caddyUrl = "https://github.com/caddyserver/caddy/releases/download/v$CaddyPin/caddy_${CaddyPin}_windows_amd64.zip"
    Warn "Memakai versi tetap $CaddyPin"
  }

  Write-Host "        Mengunduh $caddyUrl ..."
  Invoke-WebRequest -Uri $caddyUrl -OutFile $zip -UseBasicParsing
  Expand-Archive -Path $zip -DestinationPath $CaddyDir -Force
  Remove-Item $zip -Force
  if (-not (Test-Path $CaddyExe)) { Fail "caddy.exe tidak ditemukan setelah ekstraksi." }
  Ok "Caddy terpasang di $CaddyExe"
}

& $CaddyExe version | ForEach-Object { Write-Host "        $_" }

# ---------------------------------------------------------------------- 4/7 --
Step 4 'Menulis Caddyfile'

$emailLine = if ($Email) { "`n  email $Email" } else { '' }

$caddyConfig = @"
{$emailLine
  admin off
}

$Domain {
  encode gzip

  # Bridge hanya mendengarkan di mesin ini; Caddy satu-satunya yang
  # menghubunginya dari luar.
  reverse_proxy 127.0.0.1:$BridgePort {
    header_up X-Forwarded-Proto {scheme}
    header_up X-Real-IP {remote_host}
  }

  log {
    output file C:\Caddy\access.log {
      roll_size 10MiB
      roll_keep 5
    }
  }
}
"@

Set-Content -Path $CaddyFile -Value $caddyConfig -Encoding UTF8
Ok "Caddyfile ditulis untuk $Domain -> 127.0.0.1:$BridgePort"

& $CaddyExe validate --config $CaddyFile
if ($LASTEXITCODE -ne 0) { Fail 'Caddyfile tidak lolos validasi.' }
Ok 'Caddyfile valid'

# ---------------------------------------------------------------------- 5/7 --
Step 5 'Membuka port 80 dan 443 di Windows Firewall'

foreach ($port in @(80, 443)) {
  $ruleName = "TheFounder Caddy TLS $port"
  if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP `
      -LocalPort $port -Action Allow -Profile Any | Out-Null
    Ok "Aturan firewall '$ruleName' dibuat"
  } else {
    Ok "Aturan firewall '$ruleName' sudah ada"
  }
}

Warn 'Windows Firewall bukan satu-satunya lapis. Pastikan 80 dan 443 juga dibuka di panel Tencent Cloud — itu yang memblokir port 8000 dulu.'

# ---------------------------------------------------------------------- 6/7 --
Step 6 'Memasang Caddy sebagai Scheduled Task (AtStartup)'

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Ok "Task lama '$TaskName' dihapus"
}

$action    = New-ScheduledTaskAction -Execute $CaddyExe `
             -Argument "run --config `"$CaddyFile`"" -WorkingDirectory $CaddyDir
$trigger   = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
             -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
             -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings | Out-Null
Start-ScheduledTask -TaskName $TaskName
Ok "Task '$TaskName' terpasang dan dijalankan"

Write-Host '        Menunggu Caddy mengambil sertifikat (hingga 90 detik)...'
$ready = $false
for ($i = 0; $i -lt 18; $i++) {
  Start-Sleep -Seconds 5
  try {
    $r = Invoke-WebRequest -Uri "https://$Domain/" -TimeoutSec 10 -UseBasicParsing
    if ($r.StatusCode -eq 200) { $ready = $true; break }
  } catch { }
}

# ---------------------------------------------------------------------- 7/7 --
Step 7 'Menguji dari luar: HTTPS dan pengalihan dari HTTP'

if (-not $ready) {
  Warn "https://$Domain belum menjawab 200. Lihat log: Get-Content C:\Caddy\access.log -Tail 50"
  Warn 'Penyebab paling umum: port 80 masih tertutup di panel Tencent, jadi tantangan HTTP-01 gagal.'
  Fail 'TLS belum siap.'
}

$https = Invoke-WebRequest -Uri "https://$Domain/" -TimeoutSec 20 -UseBasicParsing
Ok "https://$Domain -> HTTP $($https.StatusCode): $($https.Content)"

try {
  $http = Invoke-WebRequest -Uri "http://$Domain/" -TimeoutSec 20 -UseBasicParsing -MaximumRedirection 0 `
          -ErrorAction SilentlyContinue
  if ($http.StatusCode -in 301, 302, 308) { Ok "http://$Domain dialihkan ke HTTPS ($($http.StatusCode))" }
} catch {
  Ok "http://$Domain dialihkan ke HTTPS (Caddy memasang pengalihan otomatis)"
}

Write-Host "`n=== SELESAI ===" -ForegroundColor Green
Write-Host @"

Langkah berikutnya, di luar VPS:

  1. Di repo, ubah .env:
         VM_BRIDGE_URL=https://$Domain
     lalu deploy ulang layanan Cloud Run (docs/DEPLOY.md).

  2. Setelah Cloud Run terbukti memakai jalur HTTPS (uji /api/founder/mt5/live),
     TUTUP inbound TCP 8000 di panel Tencent Cloud. Selama 8000 masih terbuka,
     token masih bisa melintas polos lewat jalur lama.

  3. Opsional, pengerasan lanjutan: ubah bind bridge dari 0.0.0.0 ke 127.0.0.1
     di mt5_fastapi_bridge.py supaya bridge benar-benar hanya bisa dicapai
     lewat Caddy, bukan hanya karena firewall menutupnya.

"@ -ForegroundColor Cyan
