# ==============================================================================
# THE FOUNDER QUANT - UPDATE mt5_bridge.py DI KEDUA BRIDGE (port 8000 & 8001)
# ------------------------------------------------------------------------------
# Perubahan berkas terkunci, disetujui user 12 Des 2026:
#   1. Riwayat deal ditarik sampai BESOK. Waktu deal tercatat dalam jam server
#      broker, sedangkan batas lama memakai jam VPS, sehingga deal yang baru
#      ditutup tidak terbaca selama 2-3 jam.
#   2. Setoran/penarikan asli dari MT5 (deal BALANCE): netDeposits,
#      totalDeposits, totalWithdrawals, tradingNetPnl, nonTradeAdjustments.
#      initialDeposit = setoran bersih (bukan lagi saldo - profit).
#   3. Tanpa angka contoh saat terminal_info kosong (dulu True / 18 ms / 6075).
#
# Per bridge: cek akun & posisi -> staging + SHA256 -> menit aman -> backup ->
# pasang -> hentikan proses Python bridge (launcher .bat menyalakan ulang 10
# detik kemudian) -> verifikasi (akun benar, field baru ada) -> rollback
# otomatis bila gagal. Bridge akun utama dulu; bila gagal, akun kedua tidak
# disentuh.
#
# Tidak memuat token atau password (dibaca dari env Machine VPS).
# Jalankan di PowerShell ADMINISTRATOR:
#   powershell -ExecutionPolicy Bypass -File C:\TheFounderQuantBridge\vps_update_bridge_history.ps1
# ==============================================================================

#Requires -RunAsAdministrator
$ErrorActionPreference = 'Stop'
$TotalSteps = 6

function Step($n, $t) { Write-Host "`n=== [$n/$TotalSteps] $t" -ForegroundColor Cyan }
function Ok($m)       { Write-Host "[OK]    $m" -ForegroundColor Green }
function Warn($m)     { Write-Host "[WARN]  $m" -ForegroundColor Yellow }
function Fail($m)     { Write-Host "[GAGAL] $m" -ForegroundColor Red; exit 1 }

# @@EMBEDDED_FILE@@

$Bridges = @(
    @{ Name = 'Akun utama'; Dir = 'C:\TheFounderQuantBridge'; Port = 8000; Script = 'mt5_fastapi_bridge.py';
       Task = 'TheFounderQuantBridge'; TokenVar = 'MT5_BRIDGE_TOKEN'; LoginVar = 'MT5_LOGIN';
       Log = 'C:\TheFounderQuantBridge\logs\bridge.log' },
    @{ Name = 'Akun kedua'; Dir = 'C:\TheFounderQuantBridgeAcc2'; Port = 8001; Script = 'mt5_bridge_server.py';
       Task = 'TheFounderQuantBridgeAcc2'; TokenVar = 'MT5_ACC2_BRIDGE_TOKEN'; LoginVar = 'MT5_ACC2_LOGIN';
       Log = 'C:\TheFounderQuantBridgeAcc2\logs\bridge_acc2.log' }
)
$NewFields = @('netDeposits', 'totalDeposits', 'totalWithdrawals', 'tradingNetPnl', 'nonTradeAdjustments', 'balanceOperationsCount')

function Get-Live($b, [string]$token) {
    return Invoke-RestMethod "http://127.0.0.1:$($b.Port)/api/mt5/live" -TimeoutSec 60 -Headers @{ 'X-Bridge-Token' = $token }
}

function Get-BridgeProcesses($b) {
    $pattern = "*$($b.Script)*"
    return @(Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
        Where-Object { $_.CommandLine -like $pattern })
}

function Restart-Bridge($b) {
    foreach ($p in Get-BridgeProcesses $b) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    # Launcher .bat menyalakan ulang dalam 10 detik. Bila launcher-nya sendiri
    # tidak jalan, nyalakan lewat Scheduled Task.
    Start-Sleep -Seconds 15
    if (-not (Get-BridgeProcesses $b)) {
        Start-ScheduledTask -TaskName $b.Task -ErrorAction SilentlyContinue
    }
}

function Test-Bridge($b, [string]$token, [string]$login) {
    $deadline = (Get-Date).AddSeconds(120)
    $live = $null
    while ((Get-Date) -lt $deadline) {
        try { $live = Get-Live $b $token; if ($live.success) { break } } catch { }
        Start-Sleep -Seconds 4
    }
    if (-not $live -or -not $live.success) { return @{ Ok = $false; Why = 'bridge tidak menjawab /api/mt5/live' } }
    if ("$($live.account.login)" -ne $login) { return @{ Ok = $false; Why = "bridge melayani #$($live.account.login), bukan #$login" } }
    $names = @($live.account.PSObject.Properties.Name)
    $missing = @($NewFields | Where-Object { $names -notcontains $_ })
    if ($missing.Count) { return @{ Ok = $false; Why = "field baru belum ada: $($missing -join ', ')" } }
    return @{ Ok = $true; Live = $live }
}

# ---------------------------------------------------------------------- 1 --
Step 1 'Cek kedua bridge (akun & posisi)'
$plan = @()
foreach ($b in $Bridges) {
    $target = Join-Path $b.Dir $FILE_NAME
    if (-not (Test-Path $target)) { Fail "$target tidak ada." }
    $token = [Environment]::GetEnvironmentVariable($b.TokenVar, 'Machine')
    $login = [Environment]::GetEnvironmentVariable($b.LoginVar, 'Machine')
    if ([string]::IsNullOrWhiteSpace($token) -or [string]::IsNullOrWhiteSpace($login)) {
        Fail "Env Machine $($b.TokenVar) / $($b.LoginVar) kosong."
    }
    try { $before = Get-Live $b $token } catch { Fail "$($b.Name) tidak menjawab sebelum update: $($_.Exception.Message)" }
    if ("$($before.account.login)" -ne $login) { Fail "$($b.Name): bridge melayani #$($before.account.login), bukan #$login. Dibatalkan." }
    $open = @($before.positions).Count
    Ok ("{0} #{1} | equity {2} | posisi terbuka {3} | initialDeposit lama {4}" -f $b.Name, $login, $before.account.equity, $open, $before.account.initialDeposit)
    $plan += @{ B = $b; Token = $token; Login = $login; Open = $open }
}
$totalOpen = 0
foreach ($p in $plan) { $totalOpen += $p.Open }
if ($totalOpen -gt 0) {
    Warn "Ada $totalOpen posisi terbuka. SL/TP tersimpan di server broker, jadi posisi tetap terlindungi selama bridge restart (+-30 detik per bridge)."
    $ans = Read-Host 'Tetap lanjut? Ketik YA'
    if ($ans -ne 'YA') { Fail 'Dibatalkan.' }
}

# ---------------------------------------------------------------------- 2 --
Step 2 'Tulis berkas baru ke staging + cek SHA256'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$staging = Join-Path $env:TEMP "tfq_update_$stamp"
New-Item -ItemType Directory -Path $staging -Force | Out-Null
$newFile = Join-Path $staging $FILE_NAME
[IO.File]::WriteAllBytes($newFile, [Convert]::FromBase64String($FILE_B64))
$newHash = (Get-FileHash $newFile -Algorithm SHA256).Hash.ToLower()
if ($newHash -ne $FILE_SHA) { Fail 'SHA256 berkas baru tidak cocok. Berkas rusak saat disalin - salin ulang skrip ini.' }
Ok "$FILE_NAME baru terverifikasi (SHA256 $($FILE_SHA.Substring(0, 12))...)"

# ---------------------------------------------------------------------- 3 --
Step 3 'Menunggu menit aman (bukan saat tick bot tiap 15 menit)'
while (@(13, 14, 0, 1, 2) -contains ((Get-Date).Minute % 15)) {
    Write-Host '        menunggu...' -ForegroundColor Gray
    Start-Sleep -Seconds 20
}
Ok "Sekarang $(Get-Date -Format 'HH:mm:ss')"

# ---------------------------------------------------------------------- 4 --
Step 4 'Pasang & verifikasi per bridge (rollback otomatis bila gagal)'
$results = @()
foreach ($p in $plan) {
    $b = $p.B
    $target = Join-Path $b.Dir $FILE_NAME
    $curHash = (Get-FileHash $target -Algorithm SHA256).Hash.ToLower()

    if ($curHash -eq $FILE_SHA) {
        $check = Test-Bridge $b $p.Token $p.Login
        if (-not $check.Ok) {
            # Berkas sudah baru tapi proses masih memuat versi lama.
            Warn "$($b.Name): berkas sudah baru tapi bridge belum memuatnya ($($check.Why)). Restart."
            Restart-Bridge $b
            $check = Test-Bridge $b $p.Token $p.Login
            if (-not $check.Ok) { Fail "$($b.Name) bermasalah: $($check.Why). Periksa $($b.Log)" }
        }
        Ok "$($b.Name): sudah versi baru."
        $results += @{ B = $b; Live = $check.Live }
        continue
    }

    $backup = Join-Path $b.Dir "backup_$stamp"
    New-Item -ItemType Directory -Path $backup -Force | Out-Null
    Copy-Item $target (Join-Path $backup $FILE_NAME) -Force
    Copy-Item $newFile $target -Force
    Restart-Bridge $b
    $check = Test-Bridge $b $p.Token $p.Login
    if (-not $check.Ok) {
        Warn "$($b.Name): verifikasi gagal ($($check.Why)) - MENGEMBALIKAN berkas lama."
        Copy-Item (Join-Path $backup $FILE_NAME) $target -Force
        Restart-Bridge $b
        try {
            $after = Get-Live $b $p.Token
            Warn "$($b.Name): bridge lama kembali (akun #$($after.account.login))."
        } catch {
            Warn "$($b.Name): bridge lama belum menjawab - periksa $($b.Log)"
        }
        Fail "Update $($b.Name) dibatalkan; berkas lama dipulihkan."
    }
    Ok "$($b.Name): versi baru aktif. Backup: $backup"
    $results += @{ B = $b; Live = $check.Live }
}
Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue

# ---------------------------------------------------------------------- 5 --
Step 5 'Angka baru langsung dari MT5'
foreach ($r in $results) {
    $a = $r.Live.account
    Ok ("{0} #{1}: setoran {2} | penarikan {3} | setoran bersih {4}" -f $r.B.Name, $a.login, $a.totalDeposits, $a.totalWithdrawals, $a.netDeposits)
    Ok ("        P/L trading {0} | biaya non-trading {1} | saldo {2} | transaksi tertutup {3}" -f $a.tradingNetPnl, $a.nonTradeAdjustments, $a.balance, $a.closedTradesCount)
}

# ---------------------------------------------------------------------- 6 --
Step 6 'Selesai'
Write-Host ''
Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' KEDUA BRIDGE SUDAH MEMAKAI mt5_bridge.py BARU' -ForegroundColor Green
Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' Kabari Claude: kirim ringkasan ini.' -ForegroundColor White
Write-Host ''
