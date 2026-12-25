@echo off
setlocal
REM Launcher Windows untuk scripts\install.ps1
REM Melewati batas ExecutionPolicy tanpa mengubah pengaturan sistem global.

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

echo.
if "%EXIT_CODE%"=="0" (
  echo [SELESAI] Proses pengecekan/instalasi berakhir sukses.
) else (
  echo [PERINGATAN] Proses berakhir dengan kode %EXIT_CODE%. Periksa file log terbaru di folder logs\.
)
pause
exit /b %EXIT_CODE%
