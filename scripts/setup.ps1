# ============================================================
#  DualStudio 双栖创作台 · 首次环境检测与初始化脚本
# ============================================================
$ErrorActionPreference = 'Continue'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

Write-Host ''
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '          DualStudio 双栖创作台 · 首次初始化向导' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan

# 1. 检测 Node.js (>= 20)
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
  Write-Host "[OK] Node.js: $(& node -v) ($($nodeCmd.Source))" -ForegroundColor Green
} else {
  Write-Host '[警告] 未检测到 Node.js，请先安装 Node.js 20+ (https://nodejs.org)' -ForegroundColor Yellow
}

# 2. 检测 Python 3
$pyCmd = Get-Command python -ErrorAction SilentlyContinue
if ($pyCmd) {
  Write-Host "[OK] Python: $(& python --version 2>&1) ($($pyCmd.Source))" -ForegroundColor Green
} else {
  Write-Host '[提示] 未在 PATH 中找到 Python 3（长文写作台后端需要 Python 3.10+）' -ForegroundColor Yellow
}

# 3. 初始化默认配置文件（从 *.example 拷贝，绝不覆盖已有配置）
$pairs = @(
  @('data\config.example.json', 'data\config.json'),
  @('data\prompt-rules.example.md', 'data\prompt-rules.md'),
  @('data\roles\default.example.md', 'data\roles\default.md'),
  @('writer\start_local_llm.example.bat', 'writer\start_local_llm.bat')
)
foreach ($pair in $pairs) {
  $src = Join-Path $Root $pair[0]
  $dst = Join-Path $Root $pair[1]
  if ((Test-Path $src) -and (-not (Test-Path $dst))) {
    New-Item -ItemType Directory -Path (Split-Path $dst -Parent) -Force | Out-Null
    Copy-Item -Path $src -Destination $dst
    Write-Host "[初始化] 已生成 $($pair[1])" -ForegroundColor Green
  }
}

# 4. 创建桌面快捷方式 DualStudio.lnk
try {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $lnkPath = Join-Path $desktop 'DualStudio.lnk'
  $wsh = New-Object -ComObject WScript.Shell
  $s = $wsh.CreateShortcut($lnkPath)
  $s.TargetPath = Join-Path $Root '2_start.bat'
  $s.WorkingDirectory = $Root
  $icoPath = Join-Path $Root 'app\icon.ico'
  if (Test-Path $icoPath) { $s.IconLocation = "$icoPath,0" }
  $s.Description = '一键静默启动 DualStudio 双栖创作台'
  $s.Save()
  Write-Host "[OK] 已创建桌面快捷方式: $lnkPath" -ForegroundColor Green
} catch {
  Write-Host "[提示] 快捷方式创建跳过: $($_.Exception.Message)" -ForegroundColor Yellow
}

Write-Host ''
Write-Host '下一步：' -ForegroundColor Cyan
Write-Host '  1. 运行 2_start.bat 或双击桌面「DualStudio」图标打开控制台'
Write-Host '  2. 在网页控制台填入你自己的 DeepSeek / OpenAI API Key、OneBot 网关或本地模型启动脚本路径'
Write-Host '  3. 如需运行本地 GGUF 模型，编辑 writer\start_local_llm.bat 指向你的 llama-server 与模型文件'
