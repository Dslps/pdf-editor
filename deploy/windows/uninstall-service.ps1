# Удаление фоновой задачи PDF-редактора и правила брандмауэра. Файлы программы не удаляются.
param(
  [int]$Port = 8765,
  [string]$TaskName = 'PDF-Editor'
)
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'Нужны права администратора: запустите uninstall-service.bat через «Запуск от имени администратора».' -ForegroundColor Red
  exit 1
}
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "Задача $TaskName удалена."
} else { Write-Host "Задачи $TaskName нет." }
# процесс node, запущенный задачей, может остаться — завершаем только наш serve.js
$appDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.CommandLine -like "*$appDir*serve.js*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host "Остановлен процесс $($_.ProcessId)." }
Get-NetFirewallRule -DisplayName "PDF-Editor TCP $Port" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
Write-Host 'Правило брандмауэра удалено. Файлы программы остались на месте.'
