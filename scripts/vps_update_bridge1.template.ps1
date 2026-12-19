# ==============================================================================
# THE FOUNDER QUANT - UPDATE BERKAS BRIDGE AKUN UTAMA (#MT5_LOGIN, port 8000)
# ------------------------------------------------------------------------------
# Bridge akun utama di VPS masih menjalankan berkas lama: endpoint
# emergency-close, protect-weekend, dan cancel-pending-orders tidak ada (404),
# dan milestone BE_PAD_1R gagal (HTTP 500). Skrip ini memasang versi repo yang
# sama persis dengan yang sudah jalan di bridge akun kedua.
#
# Langkah: cek akun & posisi -> tulis berkas ke folder staging + cek SHA256 ->
# tunggu menit aman -> backup berkas lama -> ganti -> hentikan proses Python
# bridge utama (launcher .bat menyalakannya lagi 10 detik kemudian) ->
# verifikasi (akun, endpoint baru) -> rollback otomatis bila gagal.
#
# Tidak memuat token atau password. Bridge akun kedua tidak disentuh.
# Jalankan di PowerShell ADMINISTRATOR:
#   powershell -ExecutionPolicy Bypass -File .\vps_update_bridge1.ps1
# ==============================================================================

#Requires -RunAsAdministrator
$ErrorActionPreference = 'Stop'

$WorkDir = 'C:\TheFounderQuantBridge'
$Port = 8000
$TotalSteps = 7

function Step($n, $t) { Write-Host "`n=== [$n/$TotalSteps] $t" -ForegroundColor Cyan }
function Ok($m)       { Write-Host "[OK]    $m" -ForegroundColor Green }
function Warn($m)     { Write-Host "[WARN]  $m" -ForegroundColor Yellow }
function Fail($m)     { Write-Host "[GAGAL] $m" -ForegroundColor Red; exit 1 }

# @@EMBEDDED_FILES@@

function Get-Live([string]$token) {
    return Invoke-RestMethod "http://127.0.0.1:$Port/api/mt5/live" -TimeoutSec 60 -Headers @{ 'X-Bridge-Token' = $token }
}

# GET ke endpoint POST: 405 = endpoint ada (handler tidak dijalankan), 404 = tidak ada.
function Get-RouteStatus([string]$path, [string]$token) {
    try {
        $r = Invoke-WebRequest "http://127.0.0.1:$Port$path" -Method Get -UseBasicParsing -TimeoutSec 20 -Headers @{ 'X-Bridge-Token' = $token }
        return [int]$r.StatusCode
    } catch {
        if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
        return -1
    }
}

function Get-BridgeProcesses {
    return @(Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
        Where-Object { $_.CommandLine -like '*mt5_fastapi_bridge.py*' })
}

function Restart-Bridge {
    foreach ($p in Get-BridgeProcesses) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    # Launcher .bat menyalakan ulang dalam 10 detik. Bila launcher-nya sendiri
    # tidak jalan, nyalakan lewat Scheduled Task.
    Start-Sleep -Seconds 15
    if (-not (Get-BridgeProcesses)) {
        Start-ScheduledTask -TaskName 'TheFounderQuantBridge' -ErrorAction SilentlyContinue
    }
}

function Test-Bridge([string]$token, [string]$login) {
    $deadline = (Get-Date).AddSeconds(120)
    $live = $null
    while ((Get-Date) -lt $deadline) {
        try { $live = Get-Live $token; if ($live.success) { break } } catch { }
        Start-Sleep -Seconds 4
    }
    if (-not $live -or -not $live.success) { return @{ Ok = $false; Why = 'bridge tidak menjawab /api/mt5/live' } }
    if ("$($live.account.login)" -ne $login) { return @{ Ok = $false; Why = "bridge melayani #$($live.account.login), bukan #$login" } }
    $routes = @{}
    foreach ($ep in @('emergency-close', 'protect-weekend', 'cancel-pending-orders', 'manage-milestone', 'execute-signal')) {
        $routes[$ep] = Get-RouteStatus "/api/mt5/$ep" $token
    }
    $missing = @($routes.Keys | Where-Object { $routes[$_] -ne 405 })
    if ($missing.Count) { return @{ Ok = $false; Why = "endpoint belum ada: $($missing -join ', ')"; Routes = $routes } }
    return @{ Ok = $true; Live = $live; Routes = $routes }
}

# ---------------------------------------------------------------------- 1 --
Step 1 'Cek folder, akun, dan posisi akun utama'
if (-not (Test-Path $WorkDir)) { Fail "$WorkDir tidak ada." }
$token = [Environment]::GetEnvironmentVariable('MT5_BRIDGE_TOKEN', 'Machine')
$login = [Environment]::GetEnvironmentVariable('MT5_LOGIN', 'Machine')
if ([string]::IsNullOrWhiteSpace($token) -or [string]::IsNullOrWhiteSpace($login)) { Fail 'Env Machine MT5_BRIDGE_TOKEN / MT5_LOGIN kosong.' }
try { $before = Get-Live $token } catch { Fail "Bridge akun utama tidak menjawab sebelum update: $($_.Exception.Message)" }
if ("$($before.account.login)" -ne $login) { Fail "Bridge melayani #$($before.account.login), bukan #$login. Dibatalkan." }
$openCount = @($before.positions).Count
Ok "Akun #$login | equity $($before.account.equity) | posisi terbuka $openCount"
if ($openCount -gt 0) {
    Warn "Ada $openCount posisi terbuka. SL/TP tersimpan di server broker, jadi posisi tetap terlindungi selama bridge restart (+-30 detik)."
    $ans = Read-Host 'Tetap lanjut? Ketik YA'
    if ($ans -ne 'YA') { Fail 'Dibatalkan.' }
}
$oldRoutes = @{}
foreach ($ep in @('emergency-close', 'protect-weekend', 'cancel-pending-orders')) { $oldRoutes[$ep] = Get-RouteStatus "/api/mt5/$ep" $token }
Write-Host ("        sebelum: emergency-close {0} | protect-weekend {1} | cancel-pending-orders {2}" -f $oldRoutes['emergency-close'], $oldRoutes['protect-weekend'], $oldRoutes['cancel-pending-orders']) -ForegroundColor Gray

# ---------------------------------------------------------------------- 2 --
Step 2 'Tulis berkas baru ke staging + cek SHA256'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$staging = Join-Path $WorkDir "_update_$stamp"
New-Item -ItemType Directory -Path $staging -Force | Out-Null
foreach ($name in $EMBEDDED.Keys) {
    $bytes = [Convert]::FromBase64String($EMBEDDED[$name])
    $path = Join-Path $staging $name
    [IO.File]::WriteAllBytes($path, $bytes)
    $hash = (Get-FileHash $path -Algorithm SHA256).Hash.ToLower()
    if ($hash -ne $EXPECTED_SHA[$name]) { Fail "SHA256 $name tidak cocok. Berkas rusak saat disalin." }
}
$changed = @($EMBEDDED.Keys | Where-Object {
    $cur = Join-Path $WorkDir $_
    -not (Test-Path $cur) -or ((Get-FileHash $cur -Algorithm SHA256).Hash.ToLower() -ne $EXPECTED_SHA[$_])
})
Ok "$($EMBEDDED.Count) berkas terverifikasi; $($changed.Count) berbeda dari yang terpasang: $($changed -join ', ')"
if ($changed.Count -eq 0) {
    Remove-Item $staging -Recurse -Force
    Ok 'Berkas sudah versi terbaru. Tidak ada yang diganti.'
}

if ($changed.Count -gt 0) {
    # ------------------------------------------------------------------ 3 --
    Step 3 'Menunggu menit aman (bukan saat tick bot tiap 15 menit)'
    while (@(13, 14, 0, 1, 2) -contains ((Get-Date).Minute % 15)) {
        Write-Host '        menunggu...' -ForegroundColor Gray
        Start-Sleep -Seconds 20
    }
    Ok "Sekarang $(Get-Date -Format 'HH:mm:ss')"

    # ------------------------------------------------------------------ 4 --
    Step 4 'Backup berkas lama'
    $backup = Join-Path $WorkDir "backup_$stamp"
    New-Item -ItemType Directory -Path $backup -Force | Out-Null
    foreach ($name in $EMBEDDED.Keys) {
        $cur = Join-Path $WorkDir $name
        if (Test-Path $cur) { Copy-Item $cur (Join-Path $backup $name) -Force }
    }
    Ok "Berkas lama dicadangkan ke $backup"

    # ------------------------------------------------------------------ 5 --
    Step 5 'Pasang berkas baru & restart bridge akun utama'
    foreach ($name in $changed) { Copy-Item (Join-Path $staging $name) (Join-Path $WorkDir $name) -Force }
    Remove-Item $staging -Recurse -Force
    Restart-Bridge
    Ok 'Proses bridge dinyalakan ulang dengan berkas baru.'

    # ------------------------------------------------------------------ 6 --
    Step 6 'Verifikasi'
    $check = Test-Bridge $token $login
    if (-not $check.Ok) {
        Warn "Verifikasi gagal ($($check.Why)) - MENGEMBALIKAN berkas lama."
        foreach ($name in $EMBEDDED.Keys) {
            $old = Join-Path $backup $name
            if (Test-Path $old) { Copy-Item $old (Join-Path $WorkDir $name) -Force }
        }
        Restart-Bridge
        try { $after = Get-Live $token; Warn "Bridge lama kembali: akun #$($after.account.login)." } catch { Warn 'Bridge lama belum menjawab - periksa C:\TheFounderQuantBridge\logs\bridge.log' }
        Fail 'Update dibatalkan; berkas lama dipulihkan.'
    }
} else {
    Step 6 'Verifikasi'
    $check = Test-Bridge $token $login
    if (-not $check.Ok) { Fail "Bridge akun utama bermasalah: $($check.Why)" }
}

Ok ("Akun #{0} | equity {1}" -f $check.Live.account.login, $check.Live.account.equity)
Ok ("emergency-close {0} | protect-weekend {1} | cancel-pending-orders {2} | manage-milestone {3} (405 = ada)" -f $check.Routes['emergency-close'], $check.Routes['protect-weekend'], $check.Routes['cancel-pending-orders'], $check.Routes['manage-milestone'])

# ---------------------------------------------------------------------- 7 --
Step 7 'Selesai'
Write-Host ''
Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' BRIDGE AKUN UTAMA SUDAH VERSI TERBARU' -ForegroundColor Green
Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' Kabari Claude: kirim ringkasan ini.' -ForegroundColor White
Write-Host ''
