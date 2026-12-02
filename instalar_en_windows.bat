@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0instalar_en_windows.ps1"
echo.
echo Aura Music instalada en el Escritorio y en el Menu Inicio.
pause
