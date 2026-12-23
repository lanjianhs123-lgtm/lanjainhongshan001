# ============================================================
#  DualStudio 双栖创作台 · 一键静默启动脚本
#  默认零本地显存/内存占用（直连云端），本地模型在左下角抽屉按需启停
# ============================================================
$ErrorActionPreference = 'SilentlyContinue'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$CfgFile = Join-Path $Root 'data\config.json'
$OneBotDir = Join-Path $Root 'onebot'
$WriterDir = Join-Path $Root 'writer'
$ServerJs = Join-Path $Root 'app\server.mjs'
$TrayPs1 = Join-Path $Root 'scripts\tray-agent.ps1'
$ProfileDir = Join-Path $Root 'data\edge-app-profile'

function Test-Port([int]$port) {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $ok = $c.ConnectAsync('127.0.0.1', $port).Wait(450)
    $c.Close()
    return $ok
  } catch { return $false }
}

function Resolve-NodeExe {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $fallbacks = @(
    'C:\Program Files\nodejs\node.exe',
    'C:\Program Files (x86)\nodejs\node.exe',
    "$env:LOCALAPPDATA\Programs\nodejs\node.exe"
  )
  foreach ($p in $fallbacks) { if (Test-Path $p) { return $p } }
  return 'node'
}

function Resolve-PythonwExe {
  if ($env:DUALSTUDIO_PYTHONW -and (Test-Path $env:DUALSTUDIO_PYTHONW)) { return $env:DUALSTUDIO_PYTHONW }
  $cmd = Get-Command pythonw -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  $cmd2 = Get-Command python -ErrorAction SilentlyContinue
  if ($cmd2 -and $cmd2.Source) { return $cmd2.Source }
  return 'pythonw.exe'
}

$NodeExe = Resolve-NodeExe
$PyExe = Resolve-PythonwExe
$cfg = $null
if (Test-Path $CfgFile) {
  try { $cfg = (Get-Content $CfgFile -Raw -Encoding UTF8) | ConvertFrom-Json } catch {}
}
$uiPort = if ($cfg -and $cfg.server.port) { [int]$cfg.server.port } else { 3100 }

# 1) 静默拉起轻量写作后端（8083，不加载大模型）
if (-not (Test-Port 8083)) {
  $symPy = Join-Path $WriterDir 'symchat.py'
  if (Test-Path $symPy) {
    Start-Process -FilePath $PyExe -ArgumentList "`"$symPy`"" -WorkingDirectory $WriterDir -WindowStyle Hidden | Out-Null
  }
}

# 2) 可选：若用户在 onebot/ 下自行放置了 OneBot v11 网关入口，按需静默拉起
if (-not (Test-Port 3003) -and -not (Test-Port 3002)) {
  $obEntry = Join-Path $OneBotDir 'index.mjs'
  if (Test-Path $obEntry) {
    Start-Process -FilePath $NodeExe -ArgumentList "`"$obEntry`"" -WorkingDirectory $OneBotDir -WindowStyle Hidden | Out-Null
  }
}

# 3) 启动统一主控制台（默认端口 3100）
if (-not (Test-Port $uiPort)) {
  Start-Process -FilePath $NodeExe -ArgumentList "`"$ServerJs`"" -WorkingDirectory (Join-Path $Root 'app') -WindowStyle Hidden | Out-Null
  for ($i = 0; $i -lt 25; $i++) {
    if (Test-Port $uiPort) { break }
    Start-Sleep -Milliseconds 350
  }
}

# 4) 静默拉起系统托盘半常驻代理（单实例，图标热刷新）
if (Test-Path $TrayPs1) {
  $trayExists = @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'tray-agent\.ps1' }).Count -gt 0
  if (-not $trayExists) {
    Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-STA', '-File', "`"$TrayPs1`"" -WorkingDirectory $Root -WindowStyle Hidden | Out-Null
  }
}

# 5) 以独立桌面 App 窗口打开控制台
$url = "http://127.0.0.1:$uiPort"
$browsers = @(
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)
$appExe = $browsers | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($appExe) {
  if (-not (Test-Path $ProfileDir)) { New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null }
  Start-Process -FilePath $appExe -ArgumentList "--app=$url", "--user-data-dir=`"$ProfileDir`"", "--disable-extensions", "--disable-features=msEdgeCompose,msCompose,msEdgeMiniMenu,msEdgeSidebarV2", "--window-size=1320,840" | Out-Null
} else {
  Start-Process $url | Out-Null
}
