@echo off
rem ==============================================================================
rem  THE FOUNDER QUANT - MT5 BRIDGE AKUN KEDUA (auto-restart wrapper)
rem ------------------------------------------------------------------------------
rem  Menjalankan mt5_bridge_server.py dengan profil env MT5_ACC2_* (akun kedua,
rem  terminal kedua, port 8001) dan menyalakannya kembali bila berhenti.
rem
rem  Identitas akun TIDAK dipetakan di sini: password MT5 boleh berisi karakter
rem  yang dirusak ekspansi %VAR% milik cmd. Pemetaan MT5_ACC2_* -> MT5_* dikerjakan
rem  mt5_bridge_server.py lewat BRIDGE_ACCOUNT_PREFIX.
rem
rem  Dipakai Scheduled Task "TheFounderQuantBridgeAcc2"
rem  (lihat setup_bridge_acc2_autostart.ps1).
rem ==============================================================================

title THE FOUNDER QUANT - MT5 BRIDGE AKUN KEDUA
color 0B

set "WORKDIR=C:\TheFounderQuantBridgeAcc2"
set "PYTHON=C:\Python311\python.exe"
set "LOGDIR=%WORKDIR%\logs"
set "LOGFILE=%LOGDIR%\bridge_acc2.log"
set "BRIDGE_ACCOUNT_PREFIX=MT5_ACC2"
set "BRIDGE_HOST="

cd /d "%WORKDIR%" || (
    echo [FATAL] Folder %WORKDIR% tidak ditemukan.
    exit /b 1
)

if not exist "%LOGDIR%" mkdir "%LOGDIR%"

if not exist "%PYTHON%" (
    echo [FATAL] Python tidak ditemukan di %PYTHON% >> "%LOGFILE%"
    exit /b 1
)

echo ==============================================================
echo   THE FOUNDER QUANT - MT5 BRIDGE AKUN KEDUA
echo   Workdir : %WORKDIR%
echo   Log     : %LOGFILE%
echo   JANGAN tekan CTRL+C. Untuk berhenti sungguhan:
echo       Stop-ScheduledTask -TaskName TheFounderQuantBridgeAcc2
echo       Disable-ScheduledTask -TaskName TheFounderQuantBridgeAcc2
echo ==============================================================

:loop
echo [%date% %time%] Menjalankan mt5_bridge_server.py (profil MT5_ACC2)... >> "%LOGFILE%"
"%PYTHON%" mt5_bridge_server.py >> "%LOGFILE%" 2>&1
echo [%date% %time%] Bridge akun kedua berhenti (exit %errorlevel%). Restart dalam 10 detik. >> "%LOGFILE%"
timeout /t 10 /nobreak > nul
goto loop
