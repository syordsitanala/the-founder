# ==============================================================================
# THE FOUNDER QUANT - AUTO-START MT5 BRIDGE AKUN KEDUA
# ------------------------------------------------------------------------------
# Mendaftarkan Scheduled Task "TheFounderQuantBridgeAcc2" yang menjalankan
# 4_START_API_BRIDGE_ACC2.bat. Polanya sama dengan task akun utama
# (setup_bridge_autostart.ps1): pemicu AtStartup + AtLogOn + berulang tiap
# 2 menit dengan -MultipleInstances IgnoreNew, berjalan sebagai akun yang
# login (bukan SYSTEM) karena paket MetaTrader5 harus menempel ke terminal
# di sesi interaktif.
#
# Task akun utama "TheFounderQuantBridge" TIDAK disentuh.
#
# Jalankan di PowerShell ADMINISTRATOR pada VPS:
#     C:\TheFounderQuantBridgeAcc2\setup_bridge_acc2_autostart.ps1
# ==============================================================================

#Requires -RunAsAdministrator

$ErrorActionPreference = 'Stop'

$workDir  = 'C:\TheFounderQuantBridgeAcc2'
$batPath  = Join-Path $workDir '4_START_API_BRIDGE_ACC2.bat'
$taskName = 'TheFounderQuantBridgeAcc2'
$port     = [Environment]::GetEnvironmentVariable('MT5_ACC2_PORT', 'Machine')
if ([string]::IsNullOrWhiteSpace($port)) { $port = '8001' }

Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' Memasang Auto-Start MT5 Bridge AKUN KEDUA' -ForegroundColor Cyan
Write-Host '==========================================================' -ForegroundColor Cyan

if (-Not (Test-Path $batPath)) {
    Write-Host "[GAGAL] $batPath tidak ditemukan." -ForegroundColor Red
    exit 1
}

$required = @('mt5_account.py', 'mt5_bridge.py', 'mt5_fastapi_bridge.py', 'mt5_lock.py',
              'mt5_trade_executor.py', 'generate_candlestick_chart.py',
              'mt5_manual_order.py', 'mt5_bridge_server.py')
$missing = $required | Where-Object { -Not (Test-Path (Join-Path $workDir $_)) }
if ($missing) {
    Write-Host "[GAGAL] Berkas berikut belum ada di ${workDir}:" -ForegroundColor Red
    $missing | ForEach-Object { Write-Host "        - $_" -ForegroundColor Red }
    exit 1
}
Write-Host '[OK] Semua berkas bridge akun kedua lengkap.' -ForegroundColor Green

$needEnv = @('MT5_ACC2_LOGIN', 'MT5_ACC2_PASSWORD', 'MT5_ACC2_SERVER', 'MT5_ACC2_TERMINAL_PATH',
             'MT5_ACC2_BRIDGE_TOKEN', 'MT5_ACC2_MANUAL_HMAC_SECRET')
$blank = $needEnv | Where-Object {
    [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($_, 'Machine'))
}
if ($blank) {
    Write-Host '[GAGAL] Env var scope Machine berikut masih kosong:' -ForegroundColor Red
    $blank | ForEach-Object { Write-Host "        - $_" -ForegroundColor Red }
    exit 1
}
Write-Host '[OK] Env var akun kedua terpasang di scope Machine.' -ForegroundColor Green

if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Write-Host "[INFO] Task '$taskName' sudah ada, akan ditimpa." -ForegroundColor Yellow
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

$action = New-ScheduledTaskAction -Execute $batPath -WorkingDirectory $workDir

# [TimeSpan]::MaxValue diserialkan jadi P99999999DT23H59M59S dan DITOLAK Task
# Scheduler Windows Server 2022 / Windows 11 (HRESULT 0x80041318). 3650 hari
# (P3650D) diterima dan praktis tanpa batas.
$repeating = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 2) `
    -RepetitionDuration (New-TimeSpan -Days 3650)

$triggers = @(
    (New-ScheduledTaskTrigger -AtStartup),
    (New-ScheduledTaskTrigger -AtLogOn),
    $repeating
)

$principal = New-ScheduledTaskPrincipal -UserId (whoami) -LogonType Interactive -RunLevel Highest

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $triggers `
    -Principal $principal `
    -Settings $settings `
    -Description 'MT5 Bridge akun kedua (order manual Telegram + eksekusi AI), port lokal 8001.' | Out-Null

Write-Host "[OK] Scheduled Task '$taskName' terdaftar." -ForegroundColor Green

Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 12

$listening = Get-NetTCPConnection -LocalPort ([int]$port) -State Listen -ErrorAction SilentlyContinue
if ($listening) {
    Write-Host "[OK] Bridge akun kedua mendengarkan di port $port." -ForegroundColor Green
    $luar = $listening | Where-Object { $_.LocalAddress -notin @('127.0.0.1', '::1') }
    if ($luar) {
        Write-Host '[PERINGATAN] Bridge akun kedua mendengarkan di luar loopback.' -ForegroundColor Yellow
    }
} else {
    Write-Host "[PERINGATAN] Port $port belum terbuka. Periksa log:" -ForegroundColor Yellow
    Write-Host "             Get-Content $workDir\logs\bridge_acc2.log -Tail 40" -ForegroundColor Yellow
}
