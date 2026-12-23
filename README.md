# DualStudio · 双栖创作台

一个**零第三方运行时依赖**（纯 Node.js ESM + Python 标准库）的本地桌面双栖 AI 工作台架构空壳，将**云端/本地聊天机器人控制台**与**长文写作工作台**整合到单一本地端口（`http://127.0.0.1:3100`），并原生内置本地 `llama.cpp` 模型的按需启停、NVMe KV 缓存槽位调度、防复读/防截断无缝续接与艾宾浩斯遗忘曲线长期记忆引擎。

> **说明**：本仓库为纯净开源架构空壳，**不包含**任何预置角色人设、系统前置词、API 密钥、模型权重、语音样本或个人定制素材，开箱即用、按需填入你自己的模型与配置即可。

---

## 核心架构特性

- **双栖单端口架构（`127.0.0.1:3100`）**
  - **聊天助手模块**：支持 OpenAI 兼容 / DeepSeek 云端直连（多模态识图 + 四档思考强度 `none / low / high / max` + 用量估算）或切换至本地模型；内置网页试聊沙盒、流式逐句气泡拆分、防抖合并、主动搭话调度与可插拔 TTS 音色克隆（MiniMax / 阿里云百炼）。
  - **长文写作台（`/s` 反向代理 `127.0.0.1:8083`）**：两级书架（分区 + 分支会话）、总前置词 / 分区设定 / 可插拔提示词模块库、世界书与逐轮一句话记忆书、单趟剧情推演 `A/B/C` 选项（后置注入，不破坏前缀 KV 缓存）、人名拼写护盾。
- **本地模型三态强控制与零内存驻留**
  - 默认启动仅直连云端（本地模型 **0 GB 占用**），需要时在左下角抽屉手动一键切换 **`关模型 / 写作 / 聊天`**。
  - 支持 Windows 系统托盘半常驻与「关窗自动卸载本地模型释放内存」，后台静默启停无黑框弹窗。
  - 实时遥测 `llama-server` 日志与 `/slots`，在写作台输入框右上角渲染 60fps 真实读上下文进度条。
- **NVMe KV 缓存槽位协调器**
  - 在不同写作章节与聊天会话之间共享单一 `llama-server` 槽位，切出前自动保存 KV 快照，切回时秒级热恢复。
- **中文防复读与半截断句原位无缝续接**
  - 预设无单字盲惩的中文 DRY 采样组合（`repeat_penalty=1.0`, `dry_multiplier=0.85`, `dry_allowed_length=3`, `min_p=0.06`, `top_p=0.92`, `top_k=24`）。
  - 内置 `is_abrupt_cutoff` 监测 + `continue_final_message` Jinja 模板 + 原生 `/apply-template` + 流式 `/completion` 100% KV 缓存原位续接，防止低比特量化模型偶发在句中误吐 EOS。
- **艾宾浩斯遗忘曲线长期记忆引擎（`memory-engine/`）**
  - 每日首条消息自动轮转会话、同步日记并按遗忘曲线召回核心记忆，保持静态前缀逐字节稳定以最大化前缀缓存命中率。
- **内置图标工作坊**
  - 浏览器端交互式裁切缩放与纯 JS 多尺寸 `PNG-in-ICO` 封装，支持上传任意图片一键替换应用图标、网页 Favicon 与桌面/托盘图标。

---

## 目录结构

```text
.
├── app/                         # 主控制台与统一网关（Node.js 20+ 原生 ESM，零 npm 依赖）
│   ├── server.mjs               # HTTP / SSE 服务、/s 反向代理与本地模型生命周期管理
│   ├── lib/                     # 聊天引擎、LLM 客户端、OneBot v11 客户端、记忆管理、TTS、图标封装
│   └── public/                  # 瓷雾白 / 墨砚黑双主题前端界面
├── writer/                      # 长文写作工作台后端与本地模型模板（Python 3.10+ 标准库）
│   ├── symchat.py               # 写作工作台服务（含防截断原位续接）
│   ├── symchat_ui.html          # 写作台前端界面
│   ├── kv_slot_manager.py       # 跨会话 NVMe KV 缓存槽位协调器
│   ├── chat_template_f451.jinja # 支持 continue_final_message 的 ChatML 模板
│   ├── start_local_llm.example.bat
│   └── ui-config.example.json
├── memory-engine/               # 艾宾浩斯遗忘曲线长期记忆引擎（MIT）
├── data/                        # 运行时数据目录（仅追踪 *.example 模板，真实配置已 gitignore）
│   ├── config.example.json
│   ├── prompt-rules.example.md
│   └── roles/default.example.md
├── scripts/                     # Windows 静默启动器、系统托盘代理与初始化向导
├── 1_setup.bat                  # 首次环境检测与初始化（Windows）
├── 2_start.bat                  # 一键静默启动（Windows）
└── 3_stop.bat                   # 一键停止全部服务（Windows）
```

---

## 快速开始

### 环境要求
- **Node.js 20+**（无需 `npm install`，主程序零外部依赖）
- **Python 3.10+**（用于长文写作台后端，仅使用标准库）
- *(可选)* `llama.cpp`（`llama-server`）+ 任意本地 GGUF 模型
- *(可选)* 任意 OneBot v11 协议网关（如 NapCat / LLOneBot / Lagrange 等）
- *(可选)* `ffmpeg`（用于语音块规范化与音频转码）

### 启动方式

#### Windows 一键启动
1. 双击运行 **`1_setup.bat`**，自动检测环境并从 `*.example` 初始化配置文件与桌面快捷方式。
2. 双击 **`2_start.bat`** 静默启动服务，自动以独立桌面窗口打开 `http://127.0.0.1:3100`。
3. 退出时可右键系统托盘图标选择「彻底退出全部服务」，或运行 **`3_stop.bat`**。

#### 手动 / 跨平台命令行启动
```bash
# 1. 启动主控制台（首次运行会自动从 data/*.example 生成默认配置）
node app/server.mjs

# 2. 启动长文写作台后端（可选，主控制台也会在访问 /s 时自动拉起）
python writer/symchat.py
```
浏览器打开 `http://127.0.0.1:3100` 即可使用。

---

## 接入你自己的配置

所有个人配置均存放在被 `.gitignore` 保护的本地文件中，可在网页控制台直接填写：

1. **云端 API（DeepSeek / OpenAI 兼容）**：在「总览与试聊」填入你的 API Key、Base URL 与模型名。
2. **本地 GGUF 模型**：将 `writer/start_local_llm.example.bat` 复制为 `writer/start_local_llm.bat`，把其中的 `LLAMA_SERVER` 与 `MODEL_PATH` 改为你本机的实际路径，并在配置中指定该脚本路径（默认监听 `127.0.0.1:8082`）。
3. **角色人设与前置词**：
   - 聊天角色设定保存在 `data/roles/*.md` 与 `data/prompt-rules.md`，可在「背景与前置词」页面在线编辑。
   - 写作前置词、世界书与模板保存在 `data/writer-sessions/`，可在写作台界面自由创建。
4. **OneBot v11 聊天接入**：在配置中填入你自己的 OneBot WebSocket / HTTP 地址、Access Token 与白名单账号。
5. **语音合成与音色克隆**：在「语音与主动」填入 MiniMax 或阿里云百炼 API Key，拖入参考音频即可创建自定义音色。
6. **自定义应用图标**：在「图标定制」页面上传任意图片，自由缩放裁切并一键应用到窗口与托盘。

---

## 环境变量（可选）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DUALSTUDIO_WRITER_DIR` | `./writer` | 长文写作台后端目录 |
| `SYMCHAT_PORT` | `8083` | 写作台后端监听端口 |
| `SYMCHAT_DATA` | `./data/writer-sessions` | 写作会话与世界书存储路径 |
| `LLAMA_KV_CACHE_DIR` | `./data/kv-cache` | 本地模型 KV 缓存快照目录 |
| `LOCAL_LLM_LOG` | `./data/logs/local-llm.log` | `llama-server` 日志路径（用于进度条遥测） |
| `DUALSTUDIO_PYTHONW` | `pythonw.exe` | Windows 静默拉起写作台用的 Python 路径 |

---

## License

[MIT](./LICENSE)
