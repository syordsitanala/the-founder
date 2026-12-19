# ==============================================================================
# THE FOUNDER QUANTITATIVE SYSTEMS — VM SETUP AUTOMATION SCRIPT
# Jalankan file ini di PowerShell Administrator pada VM Windows Server 2025
# ==============================================================================

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "🚀 Menyiapkan Lingkungan Trading 24/7 di Windows Server VM 🚀" -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

# 1. Pastikan folder kerja ada
$workDir = "C:\TheFounderQuantBridge"
if (-Not (Test-Path $workDir)) {
    New-Item -ItemType Directory -Path $workDir -Force | Out-Null
}
Set-Location $workDir

# 2. Cek apakah Python sudah terpasang
$pythonInstalled = $false
try {
    $ver = python --version 2>&1
    if ($ver -match "Python 3") {
        Write-Host "✅ Python terdeteksi: $ver" -ForegroundColor Green
        $pythonInstalled = $true
    }
} catch {
    $pythonInstalled = $false
}

if (-Not $pythonInstalled) {
    Write-Host "📥 Mengunduh installer Python 3.11 64-bit..." -ForegroundColor Yellow
    $pyUrl = "https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe"
    $pyInstaller = "$env:TEMP\python-installer.exe"
    Invoke-WebRequest -Uri $pyUrl -OutFile $pyInstaller
    
    Write-Host "⚙️ Menginstal Python secara silent (Add to PATH)..." -ForegroundColor Yellow
    Start-Process -FilePath $pyInstaller -ArgumentList "/quiet InstallAllUsers=1 PrependPath=1" -Wait
    Remove-Item $pyInstaller -Force -ErrorAction SilentlyContinue
    
    # Refresh PATH environment
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    Write-Host "✅ Python berhasil diinstal!" -ForegroundColor Green
}

# 3. Instal Library Python yang dibutuhkan
Write-Host "📦 Menginstal dependensi: MetaTrader5, firebase-admin, fastapi, uvicorn..." -ForegroundColor Yellow
python -m pip install --upgrade pip
python -m pip install MetaTrader5 firebase-admin fastapi uvicorn pillow

# 4. Unduh installer MetaTrader 5 (RoboForex atau MetaQuotes Resmi)
$mt5InstallerPath = "$env:USERPROFILE\Downloads\mt5setup.exe"
if (-Not (Test-Path $mt5InstallerPath)) {
    Write-Host "📥 Mengunduh MetaTrader 5 Installer resmi..." -ForegroundColor Yellow
    $mt5Url = "https://download.mql5.com/cdn/web/metaquotes.software.corp/mt5/mt5setup.exe"
    Invoke-WebRequest -Uri $mt5Url -OutFile $mt5InstallerPath
    Write-Host "✅ Installer MT5 disimpan di: $mt5InstallerPath" -ForegroundColor Green
    Write-Host "👉 Silakan jalankan file mt5setup.exe untuk menginstal terminal MT5." -ForegroundColor Cyan
}

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "🎉 Setup Selesai! Langkah Selanjutnya:" -ForegroundColor Green
Write-Host "1. Buka MT5 dan Login ke akun trading Anda (lihat env MT5_LOGIN / ROBOFOREX_LOGIN)" -ForegroundColor White
Write-Host "2. Pastikan di MT5: Tools -> Options -> Expert Advisors -> Centang 'Allow Algo Trading'" -ForegroundColor White
Write-Host "3. Letakkan 'mt5_account.py', 'mt5_bridge.py', 'generate_candlestick_chart.py', 'mt5_firestore_bridge.py', 'mt5_fastapi_bridge.py' & 'serviceAccountKey.json' di $workDir" -ForegroundColor White
Write-Host "4. Jalankan Firestore Bridge: python mt5_firestore_bridge.py" -ForegroundColor White
Write-Host "5. Jalankan FastAPI Bridge: klik ganda 3_START_API_BRIDGE.bat (auto-restart)" -ForegroundColor White
Write-Host "6. Agar hidup otomatis setelah VM reboot: jalankan setup_bridge_autostart.ps1" -ForegroundColor White
Write-Host "==========================================================" -ForegroundColor Cyan
