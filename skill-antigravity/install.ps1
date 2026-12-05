# Установка моста switchboard для Antigravity на этом устройстве (Windows PowerShell 5.1+).
# Лежит в пакете, который ПК собирает командой `node src/devices.js bundle <имя>`; запуск на устройстве:
#   scp -r <ssh-хост ПК>:<домашняя папка на ПК>/.claude/tg/devices/<имя>/bundle "$env:TEMP\sb-bundle"
#   powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\sb-bundle\install.ps1"
# (пакет можно перенести и любым другим способом — флешкой, мессенджером.)
# Что делает: ставит скилл /tg агентам этого устройства — Antigravity (~/.gemini/config/skills/tg,
# плюс сайдкар побудки) и/или Claude Code (~/.claude/skills/tg и диспетчер ~/.claude/skills/tg-dispatcher),
# выбирает, как ходить в мост, и проверяет связь. Как ходить в мост:
#   * на ПК, где работает сам мост, — напрямую (127.0.0.1:8787);
#   * иначе — на публичный HTTPS-адрес моста (белый IP не нужен, SSH не нужен);
#   * SSH-туннель к ПК (задача «switchboard-tunnel») — если публичного адреса нет или с -Ssh (запасным).
# Чужие туннели, SSH-сервер и ~/.ssh/config не трогает.
param(
  [ValidateSet('auto', 'antigravity', 'claude', 'both')][string]$Agent = 'auto',  # каким агентам ставить; auto — какие найдутся
  [string]$Url = '',      # адрес моста вручную (https://…); по умолчанию — public_url из remote.json
  [switch]$Ssh,           # добавить SSH-туннель к ПК (запасным к HTTPS или единственным)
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

# Какие агенты есть на устройстве
$hasAg = Test-Path (Join-Path $env:USERPROFILE '.gemini')
$hasCl = (Test-Path (Join-Path $env:USERPROFILE '.claude')) -or (Test-Path (Join-Path $env:LOCALAPPDATA 'Claude-Data'))
$doAg = $Agent -in @('antigravity', 'both') -or ($Agent -eq 'auto' -and ($hasAg -or -not $hasCl))
$doCl = $Agent -in @('claude', 'both') -or ($Agent -eq 'auto' -and $hasCl)
$names = @(); if ($doAg) { $names += 'Antigravity' }; if ($doCl) { $names += 'Claude Code' }
Write-Host ("агенты: " + ($names -join ', '))

# 2. Как ходить в мост
$remote = Get-Content (Join-Path $src 'remote.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$local = $false
if (Test-Path (Join-Path $env:USERPROFILE '.claude\tg\switchboard.json')) {
  try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 'http://127.0.0.1:8787/api/agent/service/health' | Out-Null }
  catch { if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 401) { $local = $true } }
}
$pub = if ($Url) { $Url } else { $remote.public_url }
$urls = @()
$useTunnel = $false
if ($local) {
  $urls = @('http://127.0.0.1:8787')
  Write-Host 'связь: мост на этом же ПК — напрямую'
} else {
  if ($pub) { $urls += $pub.TrimEnd('/') }
  $useTunnel = [bool]$Ssh -or -not $pub
  if ($useTunnel) {
    if (-not $PcHost) { $PcHost = $remote.pc_host }
    if (-not $PcHost) { throw 'у моста нет публичного адреса, а для SSH-туннеля не знаю хост ПК: передай -Url https://… или -PcHost <хост из ~/.ssh/config>' }
    $urls += "http://127.0.0.1:$Port"
  }
  Write-Host ("связь: " + ($urls -join ' → запасной: '))
}
$remote.url = $urls[0]
$remote | Add-Member -NotePropertyName urls -NotePropertyValue ([object[]]$urls) -Force

# 3. Скилл и клиенты
$checkDir = $null
if ($doAg) {
  New-Item -ItemType Directory -Force $dir | Out-Null
  Copy-Item (Join-Path $src '*.py') $dir -Force
  $skill = [IO.File]::ReadAllText((Join-Path $src 'SKILL.md'), $utf8).Replace('{PY}', $py).Replace('{DIR}', $dir)
  [IO.File]::WriteAllText((Join-Path $dir 'SKILL.md'), $skill, $utf8)
  [IO.File]::WriteAllText((Join-Path $dir 'remote.json'), ($remote | ConvertTo-Json), $utf8)
  Remove-Item (Join-Path $dir '__pycache__') -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "скилл Antigravity: $dir"
  $checkDir = $dir
}
if ($doCl) {
  # Claude Code: тот же клиент, свой remote.json рядом — данные в ~/.claude/skills/tg/data, ~/.claude/tg не трогаем.
  $cdir = Join-Path $env:USERPROFILE '.claude\skills\tg'
  $ddir = Join-Path $env:USERPROFILE '.claude\skills\tg-dispatcher'
  if ((Test-Path (Join-Path $cdir 'sbclient.py')) -and -not (Test-Path (Join-Path $cdir 'remote.json'))) {
    Write-Host "Claude Code: пропущен — в $cdir уже стоит скилл /tg основного ПК (мост работает здесь), Claude тут и так подключён"
    $doCl = $false
  }
}
if ($doCl) {
  New-Item -ItemType Directory -Force $cdir, $ddir | Out-Null
  Copy-Item (Join-Path $src '*.py') $cdir -Force
  $fill = { param($t) $t.Replace('{HOME}', $env:USERPROFILE).Replace('{SWITCHBOARD}', '(репозиторий switchboard — на основном ПК, не здесь)') }
  [IO.File]::WriteAllText((Join-Path $cdir 'SKILL.md'), (& $fill ([IO.File]::ReadAllText((Join-Path $src 'claude\tg.SKILL.md'), $utf8))), $utf8)
  [IO.File]::WriteAllText((Join-Path $ddir 'SKILL.md'), (& $fill ([IO.File]::ReadAllText((Join-Path $src 'claude\tg-dispatcher.SKILL.md'), $utf8))), $utf8)
  $cremote = $remote | ConvertTo-Json | ConvertFrom-Json
  $cremote.client = 'claude'
  [IO.File]::WriteAllText((Join-Path $cdir 'remote.json'), ($cremote | ConvertTo-Json), $utf8)
  Remove-Item (Join-Path $cdir '__pycache__') -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "скилл Claude Code: $cdir, диспетчер побудки: $ddir"
  Write-Host '  Чтобы мост будил спящих агентов Claude здесь: в Claude app ЭТОГО устройства заведи задачу по расписанию'
  Write-Host '  (каждые 15 минут, модель Haiku) с текстом «/tg-dispatcher» — она держит диспетчер побудки.'
  if (-not $checkDir) { $checkDir = $cdir }
}

# 4. SSH-туннель к мосту на ПК (только если нужен): свой порт, свой mutex — не мешает другим туннелям.
$tunDir = if ($doAg) { $dir } else { Join-Path $env:USERPROFILE '.claude\skills\tg' }
New-Item -ItemType Directory -Force $tunDir | Out-Null
$tunnelPs1 = Join-Path $tunDir 'tunnel.ps1'
$vbs = Join-Path ([Environment]::GetFolderPath('Startup')) 'switchboard-tunnel.vbs'
function Stop-OurTunnel {
  Stop-ScheduledTask -TaskName 'switchboard-tunnel' -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='ssh.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and ($_.CommandLine.Contains($tunnelPs1) -or $_.CommandLine.Contains("127.0.0.1:${Port}:127.0.0.1:8787")) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
if ($useTunnel -and -not $NoTunnel) {
  $tunnel = @"
`$m = New-Object System.Threading.Mutex(`$false, 'Local\switchboard-tunnel')
if (-not `$m.WaitOne(0)) { exit }
while (`$true) {
  & ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ConnectTimeout=25 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:${Port}:127.0.0.1:8787 $PcHost
  Start-Sleep -Seconds 10
}
"@
  [IO.File]::WriteAllText($tunnelPs1, $tunnel, $utf8)
  # conhost --headless: без окна (иначе Windows Terminal показывает пустое окно PowerShell).
  $arg = "--headless powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$tunnelPs1`""
  try {
    $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arg
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
      -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    Stop-OurTunnel   # прежний туннель (в том числе в видимом окне) — задача поднимет новый
    Register-ScheduledTask -TaskName 'switchboard-tunnel' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName 'switchboard-tunnel'
    Write-Host 'туннель: задача switchboard-tunnel (при входе в Windows), запущена'
  } catch {
    # Без прав на Планировщик — через автозагрузку.
    $cmd = "conhost.exe $arg".Replace('"', '""')
    [IO.File]::WriteAllText($vbs, "CreateObject(""WScript.Shell"").Run ""$cmd"", 0, False", $utf8)
    Start-Process wscript.exe -ArgumentList "`"$vbs`""
    Write-Host "туннель: через автозагрузку ($vbs), запущен (Планировщик не дал: $($_.Exception.Message))"
  }
} elseif (-not $useTunnel) {
  # Туннель больше не нужен — убираем свой прежний (если был).
  $had = Get-ScheduledTask -TaskName 'switchboard-tunnel' -ErrorAction SilentlyContinue
  Stop-OurTunnel
  if ($had) { Unregister-ScheduledTask -TaskName 'switchboard-tunnel' -Confirm:$false -ErrorAction SilentlyContinue }
  Remove-Item $vbs, $tunnelPs1 -Force -ErrorAction SilentlyContinue
  if ($had) { Write-Host 'туннель: прежняя задача switchboard-tunnel больше не нужна — удалена' }
} else { Write-Host 'туннель: пропущен (-NoTunnel)' }

# 5. Сайдкар побудки: Antigravity держит его запущенным и даёт ему agentapi — через него мост
#    будит агента этого устройства, когда владелец пишет в тг.
if ($doAg) {
$sc = Join-Path $env:USERPROFILE '.gemini\config\sidecars\switchboard-wake'
New-Item -ItemType Directory -Force $sc | Out-Null
$sidecar = [ordered]@{
  display_name = 'switchboard: побудка из Telegram'
  description = 'Будит агентов этого устройства, когда владелец пишет в их топик (мост switchboard).'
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
# Уже запущенный сайдкар сам перечитает новый remote.json (адреса моста).
Write-Host "сайдкар побудки: $sc (включён в config.json; если Antigravity его ещё не видел — перезапусти приложение)"
}

# 6. Проверка связи (первое подключение иногда медленное — ждём до 60 с)
$ErrorActionPreference = 'Continue'
$ok = $false
for ($i = 0; $i -lt 12; $i++) {
  Start-Sleep -Seconds 5
  $out = & $py (Join-Path $checkDir 'tg-status.py') 2>&1 | Out-String
  if ($out -match 'NO_TOPIC|daemon:') { $ok = $true; break }
}
if ($ok) { Write-Host 'OK: мост отвечает. Скилл /tg готов — в новом разговоре скажи агенту /tg.' }
else { Write-Host "НЕТ СВЯЗИ с мостом: $out"; exit 1 }
