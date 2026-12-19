# ==============================================================================
#  MT5 BRIDGE AKUN KEDUA - BOOTSTRAP VPS
# ------------------------------------------------------------------------------
#  DIHASILKAN OLEH scripts\build_vps_bootstrap_acc2.ps1 - JANGAN SUNTING LANGSUNG.
#
#  Memasang bridge KEDUA untuk akun @@LOGIN_PLAIN@@ di samping bridge akun utama:
#    - folder sendiri   C:\TheFounderQuantBridgeAcc2
#    - terminal sendiri (instalasi MT5 kedua yang login akun ini)
#    - port lokal 8001, Scheduled Task TheFounderQuantBridgeAcc2
#    - Caddy: https://@@DOMAIN_PLAIN@@/acc2/* -> 127.0.0.1:8001
#  Bridge, task, terminal, dan port akun utama TIDAK disentuh. Satu-satunya
#  berkas bersama yang diubah adalah Caddyfile (dicadangkan, divalidasi, dan
#  dikembalikan otomatis bila bridge akun utama tidak menjawab setelahnya).
#
#  Jalankan di PowerShell ADMINISTRATOR:
#      powershell -ExecutionPolicy Bypass -File C:\vps_bootstrap_acc2.ps1
#
#  Password MT5 akun ini DIKETIK di VPS saat diminta (tidak ada di berkas ini).
#  Berkas ini memuat token bridge & rahasia HMAC. Hapus setelah selesai.
# ==============================================================================

#Requires -RunAsAdministrator

$ErrorActionPreference = 'Stop'

$WorkDir    = 'C:\TheFounderQuantBridgeAcc2'
$Python     = 'C:\Python311\python.exe'
$Acc2Login  = @@LOGIN@@
$Acc2Server = @@SERVER@@
$Acc2Token  = @@TOKEN@@
$Acc2Hmac   = @@HMAC@@
$Acc2Port   = '8001'
$Domain     = @@DOMAIN@@
$CaddyDir   = 'C:\Caddy'
$CaddyExe   = Join-Path $CaddyDir 'caddy.exe'
$CaddyFile  = Join-Path $CaddyDir 'Caddyfile'
$CaddyTask  = 'TheFounderCaddyTLS'
$TotalSteps = 9

function Step($n, $t) { Write-Host "`n=== [$n/$TotalSteps] $t" -ForegroundColor Cyan }
function Ok($m)       { Write-Host "[OK]    $m" -ForegroundColor Green }
function Warn($m)     { Write-Host "[WARN]  $m" -ForegroundColor Yellow }
function Fail($m)     { Write-Host "[GAGAL] $m" -ForegroundColor Red; exit 1 }

function Norm-Path([string]$p) {
    if ([string]::IsNullOrWhiteSpace($p)) { return '' }
    return [IO.Path]::GetFullPath($p).TrimEnd('\').ToLowerInvariant()
}

# PowerShell 5.1 + $ErrorActionPreference='Stop' mengubah setiap baris stderr
# program eksternal (mis. log info Caddy) menjadi error terminasi
# (NativeCommandError) walau exit code-nya 0. Di sini stderr ditangkap sebagai
# teks biasa dan berhasil/gagal dinilai dari exit code saja.
function Invoke-Native([string]$Exe, [string[]]$Arguments) {
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = @(& $Exe @Arguments 2>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevPref
    }
    return [pscustomobject]@{ ExitCode = $code; Output = $lines }
}

function Last-JsonLine($lines) {
    $text = @($lines | ForEach-Object { "$_" } | Where-Object { $_.Trim().StartsWith('{') })
    if ($text.Count -eq 0) { return $null }
    return ($text[-1] | ConvertFrom-Json)
}

$EMBEDDED = @{}
@@FILES@@

# ---------------------------------------------------------------------- 1 --
Step 1 'Menulis berkas bridge akun kedua'

New-Item -ItemType Directory -Force -Path $WorkDir        | Out-Null
New-Item -ItemType Directory -Force -Path "$WorkDir\logs" | Out-Null
foreach ($name in $EMBEDDED.Keys) {
    [IO.File]::WriteAllBytes((Join-Path $WorkDir $name), [Convert]::FromBase64String($EMBEDDED[$name]))
}
Ok "$($EMBEDDED.Count) berkas ditulis ke $WorkDir"

# ---------------------------------------------------------------------- 2 --
Step 2 'Python & dependensi'

if (-Not (Test-Path $Python)) {
    Fail "Python tidak ada di $Python. Bootstrap akun utama seharusnya sudah memasangnya."
}
$probe = & $Python -c "import MetaTrader5,fastapi,uvicorn,PIL;print('IMPORT_OK')" 2>&1
if ("$probe" -notmatch 'IMPORT_OK') {
    Warn 'Ada dependensi yang belum terpasang - memasang...'
    & $Python -m pip install --quiet --disable-pip-version-check MetaTrader5 fastapi uvicorn pillow pandas mplfinance matplotlib
    $probe = & $Python -c "import MetaTrader5,fastapi,uvicorn,PIL;print('IMPORT_OK')" 2>&1
    if ("$probe" -notmatch 'IMPORT_OK') { Fail "Impor dependensi gagal:`n$probe" }
}
Ok 'Dependensi bisa diimpor.'

# ---------------------------------------------------------------------- 3 --
Step 3 "Mencari terminal MT5 yang login #$Acc2Login"

$primaryPath = [Environment]::GetEnvironmentVariable('MT5_TERMINAL_PATH', 'Machine')
$primaryLogin = [Environment]::GetEnvironmentVariable('MT5_LOGIN', 'Machine')
Write-Host "        Terminal akun utama (#$primaryLogin): $primaryPath" -ForegroundColor Gray

$roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:APPDATA, 'C:\') | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
$found = foreach ($r in $roots) {
    $depth = if ($r -eq 'C:\') { 2 } else { 4 }
    Get-ChildItem $r -Filter terminal64.exe -Recurse -Depth $depth -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName
}
$found = @($found | Select-Object -Unique)
$candidates = @($found | Where-Object { (Norm-Path $_) -ne (Norm-Path $primaryPath) })

$howTo = @"
Akun #$Acc2Login butuh INSTALASI TERMINAL MT5 SENDIRI (bukan terminal akun utama):
  1. Jalankan lagi installer Trive MT5, pilih folder BERBEDA
     (mis. C:\Program Files\Trive MT5 Akun2).
  2. Buka terminal baru itu, File > Login to Trade Account: #$Acc2Login,
     server $Acc2Server, centang 'Save password'.
  3. Tools > Options > Expert Advisors: centang 'Allow algorithmic trading',
     dan pastikan tombol Algo Trading di toolbar HIJAU.
  4. Jalankan skrip ini lagi.
Jangan login #$Acc2Login di terminal akun utama: bridge akun utama akan
me-login-kannya kembali ke #$primaryLogin setiap 15 menit.
"@

if ($candidates.Count -eq 0) {
    Write-Host $howTo -ForegroundColor Yellow
    Fail 'Belum ada terminal MT5 kedua di VPS ini.'
}

$probeScript = Join-Path $WorkDir 'mt5_probe_terminal.py'
$TerminalPath = $null
$report = @()
foreach ($cand in $candidates) {
    Write-Host "        memeriksa $cand ..." -ForegroundColor Gray
    $res = Last-JsonLine (& $Python $probeScript $cand 2>&1)
    $report += [pscustomobject]@{ Path = $cand; Login = $res.login; Server = $res.server; Error = $res.error }
    if ($res -and $res.login -eq $Acc2Login) { $TerminalPath = $cand; break }
}
$report | Format-Table -AutoSize | Out-String | Write-Host

if (-Not $TerminalPath) {
    if ($candidates.Count -eq 1) {
        Warn "Terminal kedua ditemukan tapi tidak sedang login #$Acc2Login."
        $ans = Read-Host "Pakai terminal $($candidates[0]) untuk akun #$Acc2Login? Bridge akan me-login-kannya. Ketik YA"
        if ($ans -ne 'YA') { Write-Host $howTo -ForegroundColor Yellow; Fail 'Dibatalkan.' }
        $TerminalPath = $candidates[0]
    } else {
        Write-Host $howTo -ForegroundColor Yellow
        Fail "Tidak ada terminal yang sedang login #$Acc2Login."
    }
}
Ok "Terminal akun kedua: $TerminalPath"

# ---------------------------------------------------------------------- 4 --
Step 4 "Password MASTER (trading) akun #$Acc2Login"

$savedPw = [Environment]::GetEnvironmentVariable('MT5_ACC2_PASSWORD', 'Machine')
$plainPw = $null
if (-Not [string]::IsNullOrWhiteSpace($savedPw)) {
    $keep = Read-Host 'Password sudah tersimpan dari sebelumnya. Pakai itu? [Y/n]'
    if ($keep -eq '' -or $keep -match '^[Yy]') { $plainPw = $savedPw }
}
if (-Not $plainPw) {
    $sec = Read-Host "Ketik password MASTER akun #$Acc2Login (bukan investor password)" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { $plainPw = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
if ([string]::IsNullOrWhiteSpace($plainPw)) { Fail 'Password kosong.' }
Ok 'Password diterima (tidak ditampilkan).'

# ---------------------------------------------------------------------- 5 --
Step 5 'Env var scope Machine (nama MT5_ACC2_*, akun utama tidak berubah)'

$vars = [ordered]@{
    MT5_ACC2_LOGIN              = $Acc2Login
    MT5_ACC2_PASSWORD           = $plainPw
    MT5_ACC2_SERVER             = $Acc2Server
    MT5_ACC2_TERMINAL_PATH      = $TerminalPath
    MT5_ACC2_BRIDGE_TOKEN       = $Acc2Token
    MT5_ACC2_MANUAL_HMAC_SECRET = $Acc2Hmac
    MT5_ACC2_PORT               = $Acc2Port
}
foreach ($k in $vars.Keys) {
    [Environment]::SetEnvironmentVariable($k, $vars[$k], 'Machine')
    Set-Item -Path "Env:$k" -Value $vars[$k]
}
Ok "$($vars.Count) variabel diset."

# ---------------------------------------------------------------------- 6 --
Step 6 'Verifikasi login lewat profil bridge'

$env:BRIDGE_ACCOUNT_PREFIX = 'MT5_ACC2'
$verify = Last-JsonLine (& $Python (Join-Path $WorkDir 'mt5_verify_account_profile.py') 2>&1)
Remove-Item Env:BRIDGE_ACCOUNT_PREFIX -ErrorAction SilentlyContinue
if (-Not $verify -or -Not $verify.ok) {
    Fail "Login akun kedua gagal: $($verify.error)"
}
if ($verify.login -ne $Acc2Login) { Fail "Terminal login #$($verify.login), bukan #$Acc2Login." }
Ok ("Akun #{0} @ {1} | balance {2} {3} | equity {4} | leverage 1:{5} | {6}" -f $verify.login, $verify.server, $verify.balance, $verify.currency, $verify.equity, $verify.leverage, $verify.marginMode)
Ok ("{0}: lot minimum {1}, step {2}" -f $verify.goldSymbol, $verify.goldVolumeMin, $verify.goldVolumeStep)
if (-Not $verify.tradeAllowed) {
    Fail 'Akun login dengan INVESTOR password (read-only). Order manual & AI butuh password MASTER. Jalankan ulang skrip dan ketik password master.'
}
if (-Not $verify.algoTrading) {
    Warn 'Tombol Algo Trading di terminal akun kedua MATI. Order akan ditolak broker (retcode 10027) sampai dinyalakan.'
}
if ([double]$verify.equity -lt 9000) {
    Warn 'Ekuitas < $9.000: eksekusi AI di akun ini tidak akan jalan (RiskKernel terkunci dikalibrasi untuk modal >= $10.000). Order manual tetap bisa.'
}

# ---------------------------------------------------------------------- 7 --
Step 7 'Scheduled Task TheFounderQuantBridgeAcc2 + uji lokal'

# Dijalankan ulang setelah task terpasang (mis. gagal di langkah 8): bridge yang
# sudah sehat tidak dihentikan dan dipasang ulang.
$alreadyUp = $false
if (Get-ScheduledTask -TaskName 'TheFounderQuantBridgeAcc2' -ErrorAction SilentlyContinue) {
    try {
        $probeLive = Invoke-RestMethod "http://127.0.0.1:$Acc2Port/api/mt5/live" -TimeoutSec 30 -Headers @{ 'X-Bridge-Token' = $Acc2Token }
        $alreadyUp = ("$($probeLive.account.login)" -eq $Acc2Login)
    } catch { $alreadyUp = $false }
}
if ($alreadyUp) {
    Ok 'Task & bridge akun kedua sudah jalan - tidak dipasang ulang.'
} else {
    & powershell -ExecutionPolicy Bypass -File (Join-Path $WorkDir 'setup_bridge_acc2_autostart.ps1')
    if ($LASTEXITCODE -ne 0) { Fail 'Pemasangan Scheduled Task gagal.' }
}

$root = $null
$deadline = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $deadline) {
    try { $root = Invoke-RestMethod "http://127.0.0.1:$Acc2Port/" -TimeoutSec 10; break }
    catch { Start-Sleep -Seconds 3 }
}
if (-Not $root) {
    Write-Host '--- 40 baris terakhir bridge_acc2.log ---' -ForegroundColor Yellow
    Get-Content "$WorkDir\logs\bridge_acc2.log" -Tail 40 -ErrorAction SilentlyContinue
    Fail "Bridge akun kedua tidak menjawab di 127.0.0.1:$Acc2Port."
}
$live = Invoke-RestMethod "http://127.0.0.1:$Acc2Port/api/mt5/live" -TimeoutSec 60 -Headers @{ 'X-Bridge-Token' = $Acc2Token }
if ("$($live.account.login)" -ne $Acc2Login) { Fail "Bridge lokal melayani #$($live.account.login), bukan #$Acc2Login." }
$ident = Invoke-RestMethod "http://127.0.0.1:$Acc2Port/api/mt5/manual/identity" -TimeoutSec 15 -Headers @{ 'X-Bridge-Token' = $Acc2Token }
if (-Not $ident.manualEnabled) { Fail 'Rute order manual nonaktif (MT5_ACC2_MANUAL_HMAC_SECRET kosong?).' }
Ok "Bridge lokal: akun #$($live.account.login), rute manual aktif (magic $($ident.magic))."

# ---------------------------------------------------------------------- 8 --
Step 8 "Caddy: https://$Domain/acc2/* -> 127.0.0.1:$Acc2Port"

if (-Not (Test-Path $CaddyFile)) { Fail "$CaddyFile tidak ada. Bridge akun utama mestinya sudah memakai Caddy." }
if (-Not (Test-Path $CaddyExe))  { Fail "$CaddyExe tidak ada." }

function Get-Https([string]$path, [hashtable]$headers = @{}) {
    $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
    if ($curl) {
        $curlArgs = @('-s', '-m', '20', '--resolve', "${Domain}:443:127.0.0.1")
        foreach ($k in $headers.Keys) { $curlArgs += @('-H', "${k}: $($headers[$k])") }
        $curlArgs += "https://$Domain$path"
        $out = & curl.exe @curlArgs
        if ($LASTEXITCODE -ne 0) { return $null }
        return ($out -join "`n")
    }
    try { return (Invoke-WebRequest "https://$Domain$path" -Headers $headers -TimeoutSec 20 -UseBasicParsing).Content }
    catch { return $null }
}

function Test-Routes {
    $primaryToken = [Environment]::GetEnvironmentVariable('MT5_BRIDGE_TOKEN', 'Machine')
    $r1 = Get-Https '/'
    $r2 = Get-Https '/acc2/'
    $l2 = Get-Https '/acc2/api/mt5/live' @{ 'X-Bridge-Token' = $Acc2Token }
    $l1 = if ($primaryToken) { Get-Https '/api/mt5/live' @{ 'X-Bridge-Token' = $primaryToken } } else { $null }
    $okPrimary = ($r1 -match 'MT5 Bridge API is running')
    $okAcc2 = ($r2 -match 'MT5 Bridge API is running') -and ($l2 -match ('"login":"' + $Acc2Login + '"'))
    $crossed = $l1 -and ($l1 -match ('"login":"' + $Acc2Login + '"'))
    return [pscustomobject]@{ Primary = $okPrimary; Acc2 = $okAcc2; Crossed = $crossed; PrimaryLogin = $l1 }
}

$current = Get-Content $CaddyFile -Raw
if ($current -match 'handle_path\s+/acc2/\*') {
    Ok 'Route /acc2 sudah ada di Caddyfile - tidak diubah.'
} else {
    if ($current -notmatch [regex]::Escape($Domain)) { Fail "Caddyfile tidak memuat domain $Domain. Sunting manual." }
    # Alamat situs ada di kolom 0; direktif bersarang (log {, reverse_proxy ... {) selalu berindentasi.
    $siteLines = ([regex]::Matches($current, '(?m)^[A-Za-z0-9*.:-]+(\s*,\s*[A-Za-z0-9*.:-]+)*\s*\{')).Count
    if ($siteLines -gt 1) { Fail 'Caddyfile memuat lebih dari satu situs (disunting manual). Tambahkan route /acc2 sendiri - skrip tidak menimpa konfigurasi yang tidak dikenalnya.' }
    $emailLine = ''
    $m = [regex]::Match($current, '(?m)^\s*email\s+(\S+)')
    if ($m.Success) { $emailLine = "`n  email $($m.Groups[1].Value)" }

    $newConfig = @"
{$emailLine
  admin off
}

$Domain {
  encode gzip

  # Akun kedua (#$Acc2Login): /acc2/* -> bridge 127.0.0.1:$Acc2Port (prefix /acc2 dibuang)
  handle_path /acc2/* {
    reverse_proxy 127.0.0.1:$Acc2Port {
      header_up X-Forwarded-Proto {scheme}
      header_up X-Real-IP {remote_host}
    }
  }

  # Akun utama: semua jalur lain -> bridge 127.0.0.1:8000 (tidak berubah)
  handle {
    reverse_proxy 127.0.0.1:8000 {
      header_up X-Forwarded-Proto {scheme}
      header_up X-Real-IP {remote_host}
    }
  }

  log {
    output file C:\Caddy\access.log {
      roll_size 10MiB
      roll_keep 5
    }
  }
}
"@
    $newFile = "$CaddyFile.acc2-new"
    Set-Content -Path $newFile -Value $newConfig -Encoding ASCII
    $validation = Invoke-Native $CaddyExe @('validate', '--config', $newFile, '--adapter', 'caddyfile')
    $validation.Output | Select-Object -Last 3 | ForEach-Object { Write-Host "        caddy: $_" -ForegroundColor Gray }
    if ($validation.ExitCode -ne 0) { Remove-Item $newFile -ErrorAction SilentlyContinue; Fail 'Caddyfile baru tidak lolos validasi. Caddyfile lama TIDAK diubah.' }
    Ok 'Caddyfile baru lolos validasi.'

    # Cron Cloud Run berjalan tiap :00/:15/:30/:45. Restart Caddy hanya di
    # menit aman supaya tick akun utama tidak kehilangan bridge.
    while (@(13, 14, 0, 1, 2) -contains ((Get-Date).Minute % 15)) {
        Write-Host '        menunggu menit aman (bukan saat cron tick)...' -ForegroundColor Gray
        Start-Sleep -Seconds 20
    }

    $backup = "$CaddyFile.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Copy-Item $CaddyFile $backup
    Move-Item $newFile $CaddyFile -Force
    Ok "Caddyfile lama dicadangkan ke $backup"

    Stop-ScheduledTask -TaskName $CaddyTask -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    Get-Process caddy -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName $CaddyTask

    $routes = $null
    for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Seconds 3
        $routes = Test-Routes
        if ($routes.Primary -and $routes.Acc2) { break }
    }
    if (-Not $routes.Primary -or $routes.Crossed) {
        Warn 'Bridge akun utama tidak menjawab benar setelah Caddy diubah - MENGEMBALIKAN Caddyfile lama.'
        Copy-Item $backup $CaddyFile -Force
        Stop-ScheduledTask -TaskName $CaddyTask -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
        Get-Process caddy -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-ScheduledTask -TaskName $CaddyTask
        Fail 'Route /acc2 dibatalkan; Caddy kembali ke konfigurasi lama.'
    }
}

$routes = Test-Routes
if (-Not $routes.Primary) { Fail "https://$Domain/ (akun utama) tidak menjawab." }
if ($routes.Crossed) { Fail 'BAHAYA: jalur akun utama melayani akun kedua. Periksa Caddyfile.' }
if (-Not $routes.Acc2) { Fail "https://$Domain/acc2/ belum melayani akun #$Acc2Login." }
Ok "Akun utama  : https://$Domain/       -> tetap akun #$primaryLogin"
Ok "Akun kedua  : https://$Domain/acc2/  -> akun #$Acc2Login"

# ---------------------------------------------------------------------- 9 --
Step 9 'Selesai'

Write-Host ''
Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' BRIDGE AKUN KEDUA AKTIF' -ForegroundColor Green
Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ("  Akun     : #{0} ({1})" -f $verify.login, $verify.server)
Write-Host ("  Equity   : {0} {1}" -f $verify.equity, $verify.currency)
Write-Host ("  Algo     : {0}" -f $(if ($verify.algoTrading) { 'HIJAU (siap trading)' } else { 'MATI - nyalakan di terminal akun kedua' }))
Write-Host "  Terminal : $TerminalPath"
Write-Host ''
Write-Host ' Berikutnya: kabari Claude bahwa bridge akun kedua sudah jalan.' -ForegroundColor White
Write-Host ''
Write-Host ' Hapus berkas ini - memuat token bridge & rahasia HMAC:' -ForegroundColor Red
Write-Host "   Remove-Item '$PSCommandPath'" -ForegroundColor Gray
Write-Host ''
