# Установка моста switchboard для Antigravity на этом устройстве (Windows PowerShell 5.1+).
# Лежит в пакете, который ПК собирает командой `node src/devices.js bundle <имя>`; запуск на ноуте:
#   scp -r <ssh-хост ПК>:<домашняя папка на ПК>/.claude/tg/devices/laptop/bundle "$env:TEMP\sb-bundle"
#   powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\sb-bundle\install.ps1"
# Что делает: кладёт скилл /tg в ~/.gemini/config/skills/tg, заводит задачу Windows
# «switchboard-tunnel» (SSH-туннель к мосту на ПК, сама переподключается) и проверяет связь.
# Чужие туннели, SSH-сервер и ~/.ssh/config не трогает.
param(
  [string]$PcHost = '',   # ssh-хост ПК из ~/.ssh/config; по умолчанию — из remote.json (pc_host)
  [int]$Port = 18787,
  [switch]$NoTunnel   # только для проверки установки: без задачи туннеля
)
$ErrorActionPreference = 'Stop'
$src = $PSScriptRoot
$dir = Join-Path $env:USERPROFILE '.gemini\config\skills\tg'
$utf8 = New-Object System.Text.UTF8Encoding $false

if (-not (Test-Path (Join-Path $src 'remote.json'))) { throw "в пакете нет remote.json ($src)" }

# 1. Python (не заглушка из Microsoft Store)
$py = $null
foreach ($name in @('python', 'py')) {
  $c = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c -and $c.Source -notmatch 'WindowsApps') { $py = $c.Source; break }
}
if (-not $py) {
  $py = Get-ChildItem "$env:LOCALAPPDATA\Programs\Python\Python3*\python.exe" -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $py) { throw 'не нашёл Python 3 — поставь его и запусти установку снова' }
Write-Host "python: $py"

# 2. Скилл и клиенты
New-Item -ItemType Directory -Force $dir | Out-Null
Copy-Item (Join-Path $src '*.py') $dir -Force
$skill = [IO.File]::ReadAllText((Join-Path $src 'SKILL.md'), $utf8).Replace('{PY}', $py).Replace('{DIR}', $dir)
[IO.File]::WriteAllText((Join-Path $dir 'SKILL.md'), $skill, $utf8)
$remote = Get-Content (Join-Path $src 'remote.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$remote.url = "http://127.0.0.1:$Port"
if (-not $PcHost) { $PcHost = $remote.pc_host }
if (-not $PcHost) { throw 'не знаю ssh-хост ПК: передай -PcHost <хост из ~/.ssh/config>' }
[IO.File]::WriteAllText((Join-Path $dir 'remote.json'), ($remote | ConvertTo-Json), $utf8)
Remove-Item (Join-Path $dir '__pycache__') -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "скилл: $dir"

# 3. Туннель к мосту на ПК: свой порт, свой mutex — не мешает другим туннелям.
$tunnel = @"
`$m = New-Object System.Threading.Mutex(`$false, 'Local\switchboard-tunnel')
if (-not `$m.WaitOne(0)) { exit }
while (`$true) {
  & ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ConnectTimeout=25 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:${Port}:127.0.0.1:8787 $PcHost
  Start-Sleep -Seconds 10
}
"@
[IO.File]::WriteAllText((Join-Path $dir 'tunnel.ps1'), $tunnel, $utf8)
# conhost --headless: без окна (иначе Windows Terminal показывает пустое окно PowerShell).
$arg = "--headless powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $dir 'tunnel.ps1')`""
if ($NoTunnel) { Write-Host 'туннель: пропущен (-NoTunnel)' } else { try {
  $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arg
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
  # Прежний туннель (если был, в том числе в видимом окне) — закрыть, задача поднимет новый.
  Stop-ScheduledTask -TaskName 'switchboard-tunnel' -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='ssh.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and ($_.CommandLine.Contains((Join-Path $dir 'tunnel.ps1')) -or $_.CommandLine.Contains("127.0.0.1:${Port}:127.0.0.1:8787")) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Register-ScheduledTask -TaskName 'switchboard-tunnel' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName 'switchboard-tunnel'
  Write-Host 'туннель: задача switchboard-tunnel (при входе в Windows), запущена'
} catch {
  # Без прав на Планировщик — через автозагрузку.
  $vbs = Join-Path ([Environment]::GetFolderPath('Startup')) 'switchboard-tunnel.vbs'
  $cmd = "conhost.exe $arg".Replace('"', '""')
  [IO.File]::WriteAllText($vbs, "CreateObject(""WScript.Shell"").Run ""$cmd"", 0, False", $utf8)
  Start-Process wscript.exe -ArgumentList "`"$vbs`""
  Write-Host "туннель: через автозагрузку ($vbs), запущен (Планировщик не дал: $($_.Exception.Message))"
} }

# 4. Сайдкар побудки: Antigravity держит его запущенным и даёт ему agentapi — через него мост
#    будит агента этого устройства, когда владелец пишет в тг.
$sc = Join-Path $env:USERPROFILE '.gemini\config\sidecars\switchboard-wake'
New-Item -ItemType Directory -Force $sc | Out-Null
$sidecar = [ordered]@{
  display_name = 'switchboard: побудка из Telegram'
  description = 'Будит агентов этого устройства, когда владелец пишет в их топик (мост switchboard на ПК).'
  command = $py
  args = @((Join-Path $dir 'tg-wake-sidecar.py'))
  restart_policy = 'always'
}
[IO.File]::WriteAllText((Join-Path $sc 'sidecar.json'), ($sidecar | ConvertTo-Json), $utf8)
$cfgPath = Join-Path $env:USERPROFILE '.gemini\config\config.json'
$cfg = $null
if (Test-Path $cfgPath) {
  Copy-Item $cfgPath "$cfgPath.bak-switchboard" -Force
  $cfg = [IO.File]::ReadAllText($cfgPath, $utf8) | ConvertFrom-Json
}
if (-not $cfg) { $cfg = New-Object PSObject }
if (-not ($cfg.PSObject.Properties.Name -contains 'sidecars')) { $cfg | Add-Member -NotePropertyName sidecars -NotePropertyValue (New-Object PSObject) }
if ($cfg.sidecars.PSObject.Properties.Name -contains 'switchboard-wake') { $cfg.sidecars.'switchboard-wake'.enabled = $true }
else { $cfg.sidecars | Add-Member -NotePropertyName 'switchboard-wake' -NotePropertyValue ([PSCustomObject]@{ enabled = $true }) }
[IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json -Depth 20), $utf8)
Write-Host "сайдкар побудки: $sc (включён в config.json; Antigravity подхватит его, может понадобиться перезапуск приложения)"

# 5. Проверка связи (первое SSH-подключение иногда падает — ждём до 60 с)
$ErrorActionPreference = 'Continue'
$ok = $false
for ($i = 0; $i -lt 12; $i++) {
  Start-Sleep -Seconds 5
  $out = & $py (Join-Path $dir 'tg-status.py') 2>&1 | Out-String
  if ($out -match 'NO_TOPIC|daemon:') { $ok = $true; break }
}
if ($ok) { Write-Host 'OK: мост на ПК отвечает. Скилл /tg готов — в новом разговоре скажи агенту /tg.' }
else { Write-Host "НЕТ СВЯЗИ с мостом: $out"; exit 1 }
