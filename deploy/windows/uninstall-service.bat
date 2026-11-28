@echo off
chcp 65001 >nul
rem Запускать через правый клик -> «Запуск от имени администратора».
rem Другой порт: uninstall-service.bat 8080
set PORT=%1
if "%PORT%"=="" set PORT=8765
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall-service.ps1" -Port %PORT%
pause
