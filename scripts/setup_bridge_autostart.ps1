# ==============================================================================
# THE FOUNDER QUANT - AUTO-START MT5 FASTAPI BRIDGE
# ------------------------------------------------------------------------------
# Mendaftarkan Scheduled Task yang menjalankan 3_START_API_BRIDGE.bat otomatis,
# sehingga bridge hidup kembali setelah VM reboot tanpa perlu RDP manual.
#
# Jalankan di PowerShell ADMINISTRATOR pada VM:
#     C:\TheFounderQuantBridge\setup_bridge_autostart.ps1
#
# CATATAN PENTING SOAL SESI WINDOWS
# ---------------------------------
# Paket MetaTrader5 perlu menjalankan terminal64.exe. Pada sebagian konfigurasi,
# terminal menolak berjalan di Session 0 (konteks tanpa desktop), yaitu konteks
# yang dipakai task "run whether user is logged on or not".
#
# Karena itu skrip ini memasang DUA pemicu:
#   1. AtStartup  - mencoba menyalakan bridge segera setelah VM boot
#   2. AtLogOn    - menyalakan bridge saat akun login (jalur paling andal untuk MT5)
#
# Bila setelah reboot bridge tidak hidup tetapi hidup begitu Anda RDP, berarti
# MT5 memang butuh sesi interaktif. Solusinya aktifkan auto-logon Windows
# (lihat bagian paling bawah) - ada konsekuensi keamanannya, baca dulu.
# ==============================================================================

#Requires -RunAsAdministrator

$ErrorActionPreference = 'Stop'

$workDir  = 'C:\TheFounderQuantBridge'
$batPath  = Join-Path $workDir '3_START_API_BRIDGE.bat'
$taskName = 'TheFounderQuantBridge'

Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' Memasang Auto-Start MT5 FastAPI Bridge' -ForegroundColor Cyan
Write-Host '==========================================================' -ForegroundColor Cyan

# ---------------------------------------------------------------- prasyarat --
if (-Not (Test-Path $batPath)) {
    Write-Host "[GAGAL] $batPath tidak ditemukan." -ForegroundColor Red
    Write-Host '        Salin 3_START_API_BRIDGE.bat ke folder itu lebih dulu.' -ForegroundColor Red
    exit 1
}

$required = @('mt5_account.py', 'mt5_bridge.py', 'generate_candlestick_chart.py', 'mt5_fastapi_bridge.py')
$missing  = $required | Where-Object { -Not (Test-Path (Join-Path $workDir $_)) }
if ($missing) {
    Write-Host "[GAGAL] Berkas berikut belum ada di ${workDir}:" -ForegroundColor Red
    $missing | ForEach-Object { Write-Host "        - $_" -ForegroundColor Red }
    exit 1
}
Write-Host '[OK] Semua berkas bridge lengkap.' -ForegroundColor Green

# Env var akun wajib sudah diset di scope Machine, karena Scheduled Task
# tidak mewarisi environment sesi PowerShell Anda.
$needEnv = @('MT5_LOGIN', 'MT5_PASSWORD', 'MT5_SERVER', 'GOLD_SYMBOL', 'MT5_BRIDGE_TOKEN')
$blank = $needEnv | Where-Object {
    [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($_, 'Machine'))
}
if ($blank) {
    Write-Host '[PERINGATAN] Env var scope Machine berikut masih kosong:' -ForegroundColor Yellow
    $blank | ForEach-Object { Write-Host "             - $_" -ForegroundColor Yellow }
    Write-Host '             Scheduled Task TIDAK membaca variabel sesi, hanya scope Machine.' -ForegroundColor Yellow
    Write-Host '             Set dengan: [Environment]::SetEnvironmentVariable("NAMA","nilai","Machine")' -ForegroundColor Yellow
} else {
    Write-Host '[OK] Env var akun sudah terpasang di scope Machine.' -ForegroundColor Green
}

# ------------------------------------------------------------ daftarkan task --
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Write-Host "[INFO] Task '$taskName' sudah ada, akan ditimpa." -ForegroundColor Yellow
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

$action = New-ScheduledTaskAction -Execute $batPath -WorkingDirectory $workDir

# Pemicu berulang tiap 2 menit — ini jaring pengaman utamanya.
#
# Sebelumnya hanya ada AtStartup + AtLogOn, ditambah RestartCount/RestartInterval
# di bawah. Di lapangan itu tidak cukup: 16 Okt 2026 bridge kena CTRL+C, dan
# "restart on failure" milik Task Scheduler tidak pernah menyalakannya kembali —
# produksi menyajikan cache basi 40 menit sampai dinyalakan manual. Ctrl+C
# rupanya tidak selalu dihitung sebagai kegagalan task.
#
# Pemicu berulang tidak peduli penyebab matinya. Tiap 2 menit Task Scheduler
# mencoba menjalankan task ini; bila instance-nya masih hidup, -MultipleInstances
# IgnoreNew membuat percobaan itu tidak melakukan apa-apa. Bila sudah mati,
# bridge menyala kembali. Pemulihan paling lama 2 menit, apa pun sebabnya.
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

# Jalan sebagai akun yang sedang login agar MT5 mendapat konteks sesi.
#
# SENGAJA BUKAN SYSTEM. Menjalankan task sebagai SYSTEM memang membuatnya
# kebal Ctrl+C, tapi Python MetaTrader5 berbicara ke terminal64.exe yang hidup
# di sesi interaktif; task SYSTEM berjalan di session 0 yang terisolasi dari
# sesi itu dan tidak bisa menempel ke terminal yang sudah login. Kekebalan
# Ctrl+C di sini datang dari pemicu berulang di atas, bukan dari ganti akun.
$principal = New-ScheduledTaskPrincipal `
    -UserId (whoami) `
    -LogonType Interactive `
    -RunLevel Highest

# Bridge adalah proses jangka panjang: jangan pernah dihentikan oleh timeout,
# dan jangan dimatikan hanya karena VM berjalan dengan baterai/idle.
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
    -Description 'Menjalankan MT5 FastAPI Bridge dan merestartnya otomatis bila berhenti.' | Out-Null

Write-Host "[OK] Scheduled Task '$taskName' terdaftar (AtStartup + AtLogOn)." -ForegroundColor Green

# ------------------------------------------------------------------ jalankan --
Write-Host '[INFO] Menjalankan task sekarang untuk pengujian...' -ForegroundColor Yellow
Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 12

$listening = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue
if ($listening) {
    Write-Host '[OK] Bridge mendengarkan di port 8000.' -ForegroundColor Green
    $listening | Select-Object LocalAddress, LocalPort, OwningProcess | Format-Table -AutoSize

    # Sejak bridge diikat ke loopback, alamat selain 127.0.0.1 berarti
    # BRIDGE_HOST masih tersetel dan bridge terbuka lebih lebar dari seharusnya.
    $luar = $listening | Where-Object { $_.LocalAddress -notin @('127.0.0.1', '::1') }
    if ($luar) {
        Write-Host '[PERINGATAN] Bridge mendengarkan di luar loopback:' -ForegroundColor Yellow
        $luar | ForEach-Object { Write-Host "             $($_.LocalAddress):$($_.LocalPort)" -ForegroundColor Yellow }
        Write-Host '             Hapus BRIDGE_HOST lalu restart task bila ini tidak disengaja.' -ForegroundColor Yellow
    }
} else {
    Write-Host '[PERINGATAN] Port 8000 belum terbuka. Periksa log:' -ForegroundColor Yellow
    Write-Host "             Get-Content $workDir\logs\bridge.log -Tail 40" -ForegroundColor Yellow
}

# Mendengarkan belum tentu menjawab: terminal MT5 bisa saja belum siap.
try {
    $probe = Invoke-WebRequest -Uri 'http://127.0.0.1:8000/' -TimeoutSec 15 -UseBasicParsing
    Write-Host "[OK] Bridge menjawab HTTP $($probe.StatusCode): $($probe.Content)" -ForegroundColor Green
} catch {
    Write-Host "[PERINGATAN] Bridge belum menjawab di 127.0.0.1:8000 - $($_.Exception.Message)" -ForegroundColor Yellow
}

Write-Host ''
Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' SELESAI' -ForegroundColor Green
Write-Host '==========================================================' -ForegroundColor Cyan
Write-Host ' Perintah berguna:' -ForegroundColor White
Write-Host "   Get-ScheduledTask $taskName | Get-ScheduledTaskInfo" -ForegroundColor Gray
Write-Host "   Get-Content $workDir\logs\bridge.log -Tail 40 -Wait" -ForegroundColor Gray
Write-Host "   Stop-ScheduledTask -TaskName $taskName" -ForegroundColor Gray
Write-Host "   Start-ScheduledTask -TaskName $taskName" -ForegroundColor Gray
Write-Host ''
Write-Host ' BILA BRIDGE TIDAK HIDUP SETELAH REBOOT:' -ForegroundColor Yellow
Write-Host ' Artinya MT5 menolak berjalan tanpa sesi desktop. Aktifkan auto-logon' -ForegroundColor White
Write-Host ' agar VM selalu punya sesi interaktif setelah boot:' -ForegroundColor White
Write-Host ''
Write-Host '   $k = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon"' -ForegroundColor Gray
Write-Host '   Set-ItemProperty $k AutoAdminLogon  "1"' -ForegroundColor Gray
Write-Host '   Set-ItemProperty $k DefaultUserName "<user>"' -ForegroundColor Gray
Write-Host '   Set-ItemProperty $k DefaultPassword "<password>"' -ForegroundColor Gray
Write-Host ''
Write-Host ' KONSEKUENSI: password Windows tersimpan sebagai teks biasa di registry.' -ForegroundColor Red
Write-Host ' Siapa pun yang bisa membaca registry VM ini akan melihatnya. Lakukan hanya' -ForegroundColor Red
Write-Host ' bila VM tidak punya IP publik dan aksesnya terbatas lewat IAP saja.' -ForegroundColor Red
Write-Host ''
