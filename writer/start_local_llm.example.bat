@echo off
chcp 65001 >nul
REM ============================================================
REM  本地 llama-server 启动脚本模板
REM  使用前请复制为 start_local_llm.bat，并修改下方的程序与 GGUF 模型路径
REM ============================================================

set "LLAMA_SERVER=path\to\llama-server.exe"
set "MODEL_PATH=path\to\your-model.gguf"
set "ROOT_DIR=%~dp0.."
set "KV_DIR=%ROOT_DIR%\data\kv-cache"
set "LOG_FILE=%ROOT_DIR%\data\logs\local-llm.log"

if not exist "%KV_DIR%" mkdir "%KV_DIR%"
if not exist "%ROOT_DIR%\data\logs" mkdir "%ROOT_DIR%\data\logs"

"%LLAMA_SERVER%" ^
  -m "%MODEL_PATH%" ^
  -ngl 99 ^
  -c 32768 ^
  --host 127.0.0.1 ^
  --port 8082 ^
  --alias local ^
  -fa on ^
  -ctk q8_0 ^
  -ctv q8_0 ^
  --jinja ^
  --parallel 1 ^
  --ctx-checkpoints 2 ^
  --checkpoint-min-step 2048 ^
  --slot-save-path "%KV_DIR%" ^
  -b 1024 -ub 1024 ^
  --temp 0.68 ^
  --top-k 24 ^
  --top-p 0.92 ^
  --min-p 0.06 ^
  --repeat-penalty 1.0 ^
  --repeat-last-n 0 ^
  --presence-penalty 0.06 ^
  --dry-multiplier 0.85 ^
  --dry-base 1.75 ^
  --dry-allowed-length 3 ^
  --dry-penalty-last-n 2048 ^
  --xtc-probability 0.0 ^
  --xtc-threshold 0.1 ^
  --chat-template-file "%~dp0chat_template_f451.jinja" ^
  --ui-config-file "%~dp0ui-config.example.json" ^
  --log-file "%LOG_FILE%"
