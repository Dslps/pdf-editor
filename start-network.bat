@echo off
chcp 65001 >nul
rem Запуск для локальной сети (окно должно оставаться открытым). Для постоянной работы — deploy\windows\install-service.bat
cd /d "%~dp0"
node serve.js --host 0.0.0.0 --port 8765
pause
