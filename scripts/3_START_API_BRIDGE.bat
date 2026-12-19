@echo off
rem ==============================================================================
rem  THE FOUNDER QUANT - MT5 FASTAPI BRIDGE (auto-restart wrapper)
rem ------------------------------------------------------------------------------
rem  Menjalankan mt5_fastapi_bridge.py dan menyalakannya kembali secara otomatis
rem  bila prosesnya berhenti (MT5 putus, terminal di-restart, crash, dll).
rem
rem  Seluruh keluaran dicatat ke logs\bridge.log supaya penyebab berhentinya
rem  masih bisa ditelusuri setelah kejadian.
rem
rem  Dipakai oleh Scheduled Task "TheFounderQuantBridge" (lihat
rem  setup_bridge_autostart.ps1), atau bisa diklik ganda secara manual.
rem ==============================================================================

title THE FOUNDER QUANT - MT5 FASTAPI BRIDGE
color 0A

set "WORKDIR=C:\TheFounderQuantBridge"
set "PYTHON=C:\Python311\python.exe"
set "LOGDIR=%WORKDIR%\logs"
set "LOGFILE=%LOGDIR%\bridge.log"

cd /d "%WORKDIR%" || (
    echo [FATAL] Folder %WORKDIR% tidak ditemukan.
    pause
    exit /b 1
)

if not exist "%LOGDIR%" mkdir "%LOGDIR%"

if not exist "%PYTHON%" (
    echo [FATAL] Python tidak ditemukan di %PYTHON%
    echo [FATAL] Python tidak ditemukan di %PYTHON% >> "%LOGFILE%"
    pause
    exit /b 1
)

echo ==============================================================
echo   THE FOUNDER QUANT - MT5 FASTAPI BRIDGE
echo   Workdir : %WORKDIR%
echo   Log     : %LOGFILE%
echo   Bridge akan otomatis restart bila berhenti.
echo.
echo   JANGAN tekan CTRL+C di jendela ini. Itu mematikan bridge
echo   BERIKUT loop pengulangnya, dan produksi akan menyajikan data
echo   basi sampai Scheduled Task menyalakannya lagi (maks 2 menit).
echo   Untuk berhenti sungguhan:
echo       Stop-ScheduledTask -TaskName TheFounderQuantBridge
echo       Disable-ScheduledTask -TaskName TheFounderQuantBridge
echo ==============================================================
echo.

rem Tampilkan konfigurasi akun aktif sekali di awal (password disensor)
"%PYTHON%" mt5_account.py
"%PYTHON%" mt5_account.py >> "%LOGFILE%" 2>&1

:loop
echo [%date% %time%] Menjalankan mt5_fastapi_bridge.py... >> "%LOGFILE%"
echo [%date% %time%] Menjalankan bridge...

"%PYTHON%" mt5_fastapi_bridge.py >> "%LOGFILE%" 2>&1

echo [%date% %time%] Bridge berhenti (exit code %errorlevel%). Restart dalam 10 detik. >> "%LOGFILE%"
echo [%date% %time%] Bridge berhenti (exit %errorlevel%). Restart dalam 10 detik...
timeout /t 10 /nobreak > nul
goto loop
