# Установка PDF-редактора как фоновой задачи Windows (запуск при старте компьютера, без входа пользователя).
# Запускать от имени администратора: правый клик по install-service.bat -> «Запуск от имени администратора».
param(
  [int]$Port = 8765,
  [string]$TaskName = 'PDF-Editor'
)
$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'Нужны права администратора: запустите install-service.bat через «Запуск от имени администратора».' -ForegroundColor Red
  exit 1
}

$appDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$serve = Join-Path $appDir 'serve.js'
if (-not (Test-Path (Join-Path $appDir 'dist\index.html'))) {
  Write-Host "Не найдено собранное приложение: $appDir\dist\index.html" -ForegroundColor Red
  exit 1
}
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
  Write-Host 'Не найден Node.js. Установите Node.js 18 или новее (https://nodejs.org) и повторите.' -ForegroundColor Red
  exit 1
}
$ver = (& $node --version).TrimStart('v').Split('.')[0]
if ([int]$ver -lt 18) {
  Write-Host "Node.js $(& $node --version) слишком старый, нужен 18 или новее." -ForegroundColor Red
  exit 1
}

# задача: при старте системы, от имени SYSTEM, без ограничения времени, с перезапуском при сбое
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$serve`" --host 0.0.0.0 --port $Port" -WorkingDirectory $appDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
$sys = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $sys `
  -Description "PDF-редактор: http://<этот компьютер>:$Port/" | Out-Null

# брандмауэр: входящие подключения на порт редактора из локальной сети
$rule = "PDF-Editor TCP $Port"
Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Domain,Private | Out-Null

Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 2
$ok = $false
try { $ok = (Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "http://127.0.0.1:$Port/").StatusCode -eq 200 } catch { }

Write-Host ''
if ($ok) { Write-Host 'Готово: PDF-редактор работает и будет запускаться вместе с Windows.' -ForegroundColor Green }
else { Write-Host "Задача создана, но сервер не ответил. Проверьте: Планировщик заданий -> $TaskName -> Журнал; или запустите вручную: node serve.js --host 0.0.0.0 --port $Port" -ForegroundColor Yellow }
Write-Host 'Адреса для пользователей:'
Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
  ForEach-Object { Write-Host "  http://$($_.IPAddress):$Port/" }
Write-Host "  http://$env:COMPUTERNAME`:$Port/"
