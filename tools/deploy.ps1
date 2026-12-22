# deploy v2: fixed-path unpacked-dir deploy (kills portable temp-extract identity churn:
# portable exe runs from random %TEMP% dir each launch -> Windows sees a new exe path every
# restart -> tray icon settings never stick -> icon keeps falling back into the ^ overflow)
param([string]$Source = 'D:\AppStore\AntiPeek\dist\win-unpacked')
$ErrorActionPreference = 'Stop'
$TargetDir = 'D:\AppStore\防窥卫士'
$Exe = Join-Path $TargetDir '防窥卫士.exe'
$Stale = 'D:\AppStore\防窥卫士.exe'
$LogDir = "$env:APPDATA\antipeek"

if (-not (Test-Path (Join-Path $Source '防窥卫士.exe'))) { Write-Output 'DEPLOY FAIL: source exe missing'; exit 1 }

Write-Output '[1/6] stop old instance...'
if (Get-Process -Name '防窥卫士' -ErrorAction SilentlyContinue) {
  $oldExe = if (Test-Path $Exe) { $Exe } elseif (Test-Path $Stale) { $Stale } else { $null }
  if ($oldExe) { Start-Process -FilePath $oldExe -ArgumentList '--replace' -ErrorAction SilentlyContinue }
  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $deadline) { if (-not (Get-Process -Name '防窥卫士' -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 500 }
  if (Get-Process -Name '防窥卫士' -ErrorAction SilentlyContinue) { taskkill /IM 防窥卫士.exe /F 2>&1 | Out-Null; Start-Sleep -Milliseconds 800 }
}
Write-Output '      stopped'

Write-Output '[2/6] robocopy win-unpacked -> fixed dir'
robocopy.exe $Source $TargetDir /MIR /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Write-Output "DEPLOY FAIL: robocopy exit $LASTEXITCODE"; exit 1 }
if (Test-Path $Stale) { Remove-Item $Stale -Force; Write-Output '      stale portable exe removed' }

$ver = (Get-Item $Exe).VersionInfo.ProductVersion
$ver = ($ver -replace '(\d+\.\d+\.\d+)\.0$', '$1') # ProductVersion 会补 .0（1.8.9.0），日志里是 v1.8.9
Write-Output "[3/6] start v$ver ..."
Start-Process -FilePath $Exe -ArgumentList '--autostart'

Write-Output '[4/6] verify (poll 25s)...'
$ok = $false
$deadline = (Get-Date).AddSeconds(25)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
  $proc = Get-Process -Name '防窥卫士' -ErrorAction SilentlyContinue
  $logOK = (Test-Path "$LogDir\antipeek.log") -and (Select-String -Path "$LogDir\antipeek.log" -Pattern "v$ver" -Quiet)
  if ($proc -and $logOK) { $ok = $true; break }
}
if (-not $ok) { Write-Output 'DEPLOY FAIL: process/log not confirmed'; exit 1 }
$health = Select-String -Path "$LogDir\antipeek.log" -Pattern 'camera ok|锁屏' | Select-Object -Last 1
Write-Output "      running v$ver (PIDs: $((Get-Process -Name '防窥卫士').Id -join ', '))"
Write-Output "      $($health.Line)"

Write-Output '[5/6] promote tray icon (fixed-path key)'
& 'D:\Studay\ZCodeXS\ai_tmp\promote-antipeek-tray.ps1' | Select-String -Pattern 'PROMOTED D:\\AppStore' | ForEach-Object { Write-Output ('      ' + $_.Line) }
Write-Output '[6/6] DEPLOY OK (icon promotion applies from next registration)'
