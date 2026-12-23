@echo off
chcp 65001 >nul
title Stop DualStudio Services
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { Invoke-RestMethod -Uri 'http://127.0.0.1:3100/api/system/shutdown' -Method Post -ContentType 'application/json' -Body '{}' -TimeoutSec 6 | Out-Null; Write-Host 'DualStudio services stopped cleanly.' } catch { Write-Host 'No running DualStudio instance on port 3100.' }"
pause
