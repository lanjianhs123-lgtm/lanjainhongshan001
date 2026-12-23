# ============================================================
#  DualStudio 双栖创作台 · 轻量系统托盘半常驻代理
# ============================================================
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\DualStudioTrayAgentMutex', [ref]$createdNew)
if (-not $createdNew) { exit 0 }

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$IconPath = Join-Path $Root 'app\icon.ico'
$ProfileDir = Join-Path $Root 'data\edge-app-profile'
$UiUrl = 'http://127.0.0.1:3100'

function Resolve-AppBrowser {
  $cands = @(
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
  )
  foreach ($p in $cands) { if (Test-Path $p) { return $p } }
  return $null
}

function Open-Workbench([string]$subQuery = '') {
  $targetUrl = if ($subQuery) { "$UiUrl$subQuery" } else { $UiUrl }
  $exe = Resolve-AppBrowser
  if ($exe) {
    if (-not (Test-Path $ProfileDir)) { New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null }
    Start-Process -FilePath $exe -ArgumentList "--app=$targetUrl", "--user-data-dir=`"$ProfileDir`"", "--disable-extensions", "--disable-features=msEdgeCompose,msCompose,msEdgeMiniMenu,msEdgeSidebarV2", "--window-size=1320,840" | Out-Null
  } else {
    Start-Process $targetUrl | Out-Null
  }
}

function Load-IconFromFile([string]$path) {
  try {
    if (Test-Path $path) {
      $bytes = [System.IO.File]::ReadAllBytes($path)
      $ms = New-Object System.IO.MemoryStream(,$bytes)
      $ico = New-Object System.Drawing.Icon($ms)
      $clone = [System.Drawing.Icon]$ico.Clone()
      $ico.Dispose()
      $ms.Dispose()
      return $clone
    }
  } catch {}
  return [System.Drawing.SystemIcons]::Application
}

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Text = 'DualStudio · 双栖创作台（左键打开 · 右键管理本地模型）'
$tray.Icon = Load-IconFromFile $IconPath
$tray.Visible = $true

$script:lastIconMtime = if (Test-Path $IconPath) { (Get-Item $IconPath).LastWriteTimeUtc.Ticks } else { 0 }

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$miOpen = New-Object System.Windows.Forms.ToolStripMenuItem('打开 DualStudio 工作台')
$miOpen.Add_Click({ Open-Workbench })

$miWrite = New-Object System.Windows.Forms.ToolStripMenuItem('打开长文写作台（并启动本地模型）')
$miWrite.Add_Click({
  try {
    Invoke-RestMethod -Uri "$UiUrl/api/model/mode" -Method Post -ContentType 'application/json' -Body '{"mode":"writing"}' -TimeoutSec 10 | Out-Null
  } catch {}
  Open-Workbench '/?ws=mojian'
})

$miOff = New-Object System.Windows.Forms.ToolStripMenuItem('立刻关闭本地模型（释放内存）')
$miOff.Add_Click({
  try {
    $res = Invoke-RestMethod -Uri "$UiUrl/api/model/mode" -Method Post -ContentType 'application/json' -Body '{"mode":"off"}' -TimeoutSec 15
    $free = if ($res.local35b.sysFreeRamGB) { "$($res.local35b.sysFreeRamGB) GB" } else { '已释放' }
    $tray.ShowBalloonTip(2600, 'DualStudio', "已彻底关闭本地模型（当前可用内存 $free）。", [System.Windows.Forms.ToolTipIcon]::Info)
  } catch {
    taskkill /F /T /IM llama-server.exe 2>$null | Out-Null
    $tray.ShowBalloonTip(2400, 'DualStudio', '已结束本地模型进程并释放内存。', [System.Windows.Forms.ToolTipIcon]::Info)
  }
})

$miSep = New-Object System.Windows.Forms.ToolStripSeparator

$miExit = New-Object System.Windows.Forms.ToolStripMenuItem('彻底退出全部服务')
$miExit.Add_Click({
  try {
    Invoke-RestMethod -Uri "$UiUrl/api/system/shutdown" -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 8 | Out-Null
  } catch {
    taskkill /F /T /IM llama-server.exe 2>$null | Out-Null
  }
  $tray.Visible = $false
  $tray.Dispose()
  [System.Windows.Forms.Application]::Exit()
})

[void]$menu.Items.Add($miOpen)
[void]$menu.Items.Add($miWrite)
[void]$menu.Items.Add($miOff)
[void]$menu.Items.Add($miSep)
[void]$menu.Items.Add($miExit)
$tray.ContextMenuStrip = $menu

$tray.Add_MouseClick({
  param($s, $e)
  if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Open-Workbench }
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$timer.Add_Tick({
  try {
    if (Test-Path $IconPath) {
      $mt = (Get-Item $IconPath).LastWriteTimeUtc.Ticks
      if ($mt -ne $script:lastIconMtime) {
        $script:lastIconMtime = $mt
        $old = $tray.Icon
        $tray.Icon = Load-IconFromFile $IconPath
        if ($old) { try { $old.Dispose() } catch {} }
      }
    }
  } catch {}
})
$timer.Start()

[System.Windows.Forms.Application]::Run()
try { $mutex.ReleaseMutex() } catch {}
try { $mutex.Dispose() } catch {}
