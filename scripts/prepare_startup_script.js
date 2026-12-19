import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const saKeyPath = path.join(__dirname, 'serviceAccountKey.json');
const bridgePyPath = path.join(__dirname, 'mt5_firestore_bridge.py');
const outputStartupPath = path.join(__dirname, 'vm_startup.ps1');

if (!fs.existsSync(saKeyPath)) {
  console.error(`Missing ${saKeyPath}`);
  process.exit(1);
}
if (!fs.existsSync(bridgePyPath)) {
  console.error(`Missing ${bridgePyPath}`);
  process.exit(1);
}

const saKeyBase64 = fs.readFileSync(saKeyPath).toString('base64');
const bridgePyBase64 = fs.readFileSync(bridgePyPath).toString('base64');

const batScript = `@echo off
title THE FOUNDER QUANT - MT5 LIVE BRIDGE
color 0A
cd /d C:\\TheFounderQuantBridge
echo ==============================================================
echo   THE FOUNDER QUANTITATIVE SYSTEMS - FIRESTORE LIVE BRIDGE
echo ==============================================================
echo [INFO] Menghubungkan ke Terminal MetaTrader 5 dan Firestore...
C:\\Python311\\python.exe mt5_firestore_bridge.py
pause
`;
const batBase64 = Buffer.from(batScript, 'utf8').toString('base64');

const readmeText = `====================================================================
PETUNJUK CEPAT MENJALANKAN THE FOUNDER QUANT SYSTEM DI VM
====================================================================

Langkah 1:
- Klik ganda '1_INSTALL_MT5.exe' di Desktop ini untuk menginstal MetaTrader 5.
- Setelah selesai, buka aplikasi MetaTrader 5.

Langkah 2 (Login Broker):
- Klik File -> Login to Trade Account
- Masukkan detail akun MT5 Anda:
  Login:    [sesuai env MT5_LOGIN, atau ROBOFOREX_LOGIN bila IS_ROBOFOREX=true]
  Server:   [sesuai env MT5_SERVER / ROBOFOREX_SERVER]
  Password: [Password Investor Anda - cukup read-only]

Langkah 3 (Aktifkan Algo Trading):
- Di menu atas MT5: Tools -> Options -> tab 'Expert Advisors'
- Berikan tanda centang pada: 'Allow Algo Trading'
- Klik OK.

Langkah 4 (Jalankan Bridge Telemetri):
- Klik ganda file '2_START_QUANT_BRIDGE.bat' di Desktop ini.
- Terminal akan otomatis terhubung ke akun MT5 dan mengirimkan saldo, equity, 
  serta floating PnL ke Firestore setiap 2.5 detik!
- Periksa statusnya di Telegram (bot TheFounderAI) atau Web Terminal:
  https://founder.syordsitanala.com/terminal
====================================================================
`;
const readmeBase64 = Buffer.from(readmeText, 'utf8').toString('base64');

const psScript = `# ==============================================================================
# THE FOUNDER QUANT VM STARTUP PROVISIONING SCRIPT (NT AUTHORITY\\SYSTEM)
# ==============================================================================

$ErrorActionPreference = "Continue"
$logFile = "C:\\TheFounderQuantBridge\\setup.log"

if (-Not (Test-Path "C:\\TheFounderQuantBridge")) {
    New-Item -ItemType Directory -Path "C:\\TheFounderQuantBridge" -Force | Out-Null
}

function Log($msg) {
    $timestamp = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    $line = "[$timestamp] $msg"
    Write-Host $line
    Add-Content -Path $logFile -Value $line -Force
}

Log "=========================================================="
Log "Memulai Otomasi Setup The Founder Quant di dragonremix-instance"
Log "=========================================================="

# 1. Ekstrak serviceAccountKey.json
Log "Menulis C:\\TheFounderQuantBridge\\serviceAccountKey.json..."
$saBase64 = "${saKeyBase64}"
$saBytes = [Convert]::FromBase64String($saBase64)
[System.IO.File]::WriteAllBytes("C:\\TheFounderQuantBridge\\serviceAccountKey.json", $saBytes)
Log "serviceAccountKey.json siap."

# 2. Ekstrak mt5_firestore_bridge.py
Log "Menulis C:\\TheFounderQuantBridge\\mt5_firestore_bridge.py..."
$pyBase64 = "${bridgePyBase64}"
$pyBytes = [Convert]::FromBase64String($pyBase64)
[System.IO.File]::WriteAllBytes("C:\\TheFounderQuantBridge\\mt5_firestore_bridge.py", $pyBytes)
Log "mt5_firestore_bridge.py siap."

# 3. Instal Python 3.11 64-bit
Log "Mengecek instalasi Python 3.11..."
$pythonPath = "C:\\Python311\\python.exe"
if (-Not (Test-Path $pythonPath)) {
    Log "Mengunduh installer Python 3.11.9 64-bit..."
    $pyInstaller = "$env:TEMP\\python-3.11.9-amd64.exe"
    Invoke-WebRequest -Uri "https://www.python.org/ftp/python/3.11.9/python-3.11.9-amd64.exe" -OutFile $pyInstaller -UseBasicParsing
    Log "Menginstal Python 3.11 ke C:\\Python311..."
    Start-Process -FilePath $pyInstaller -ArgumentList "/quiet InstallAllUsers=1 TargetDir=C:\\Python311 PrependPath=1" -Wait
    Remove-Item $pyInstaller -Force -ErrorAction SilentlyContinue
    Log "Python 3.11 terinstal."
} else {
    Log "Python 3.11 sudah terpasang."
}

# Perbarui PATH sistem
[System.Environment]::SetEnvironmentVariable("Path", $env:Path + ";C:\\Python311;C:\\Python311\\Scripts", "Machine")
$env:Path = "C:\\Python311;C:\\Python311\\Scripts;" + $env:Path

# 4. Instal library Python
Log "Menginstal dependensi pip..."
& C:\\Python311\\python.exe -m pip install --upgrade pip
& C:\\Python311\\python.exe -m pip install MetaTrader5 firebase-admin requests pandas numpy
Log "Dependensi Python selesai diinstal."

# 5. Unduh MT5 Installer resmi
Log "Mengunduh installer MetaTrader 5 resmi..."
$mt5Url = "https://download.mql5.com/cdn/web/metaquotes.software.corp/mt5/mt5setup.exe"
$mt5Dest = "C:\\TheFounderQuantBridge\\mt5setup.exe"
if (-Not (Test-Path $mt5Dest)) {
    Invoke-WebRequest -Uri $mt5Url -OutFile $mt5Dest -UseBasicParsing
    Log "MT5 installer tersimpan di $mt5Dest."
}

# 6. Distribusi ke Desktop
$batBase64 = "${batBase64}"
$batBytes = [Convert]::FromBase64String($batBase64)
$readmeBase64 = "${readmeBase64}"
$readmeBytes = [Convert]::FromBase64String($readmeBase64)

$desktops = @("C:\\Users\\Public\\Desktop", "C:\\Users\\dragonremix911\\Desktop")
foreach ($dt in $desktops) {
    if (-Not (Test-Path $dt)) {
        New-Item -ItemType Directory -Path $dt -Force | Out-Null
    }
    Copy-Item $mt5Dest -Destination "$dt\\1_INSTALL_MT5.exe" -Force -ErrorAction SilentlyContinue
    [System.IO.File]::WriteAllBytes("$dt\\2_START_QUANT_BRIDGE.bat", $batBytes)
    [System.IO.File]::WriteAllBytes("$dt\\PETUNJUK_FOUNDER_QUANT.txt", $readmeBytes)
}

Log "=========================================================="
Log "SETUP PROVISIONING SELESAI DENGAN SUKSES!"
Log "=========================================================="
`;

fs.writeFileSync(outputStartupPath, psScript, 'utf8');
console.log(`Generated ${outputStartupPath} successfully. Size: ${fs.statSync(outputStartupPath).size} bytes`);
