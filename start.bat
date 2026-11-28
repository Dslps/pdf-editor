@echo off
chcp 65001 >nul
rem Запуск только для этого компьютера. Для локальной сети — start-network.bat или deploy\windows\install-service.bat
cd /d "%~dp0"
start "" http://localhost:8765/
node serve.js
pause
