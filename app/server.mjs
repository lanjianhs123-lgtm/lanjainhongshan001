import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import {
  APP_DIR,
  BILLING_FILE,
  ROOT_DIR,
  WRITER_DIR,
  TTS_CACHE_DIR,
  VOICE_SAMPLES_DIR,
  ensureDirs,
  estimateTokens,
  listBackups,
  listRoles,
  loadConfig,
  loadPromptRules,
  loadVoiceProfiles,
  mergeConfigPatch,
  readBackupContent,
  readRole,
  sanitizeConfigForClient,
  saveConfig,
  savePromptRules,
  saveRole,
  saveVoiceProfiles,
} from './lib/config.mjs';
import { MemoryManager } from './lib/memory-manager.mjs';
import { BillingTracker, fetchDeepseekBalance } from './lib/billing.mjs';
import { LlmClient } from './lib/llm-client.mjs';
import { OneBotClient } from './lib/onebot.mjs';
import { ChatEngine } from './lib/chat-engine.mjs';
import { listDiaryDays, readDiaryDay } from './lib/diary.mjs';
import {
  MINIMAX_PRESET_VOICES,
  deleteCloudVoice,
  enrollVoice,
  getActiveVoiceProvider,
  listCloudVoices,
  prepareVoiceSamples,
  synthesizeVoice,
} from './lib/tts.mjs';
import {
  ICON_CUSTOM_UPLOAD,
  ICON_SOURCE_CUTOUT,
  ICON_SOURCE_RAW,
  applyCustomIcon,
  loadIconSettings,
} from './lib/icon-studio.mjs';

ensureDirs();

let config = loadConfig();
const getConfig = () => config;

const sseClients = new Set();
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

const memory = new MemoryManager();
await memory.init();

const billing = new BillingTracker(BILLING_FILE);
const getActiveDsModel = () => config.llm?.deepseek?.model || 'deepseek-flash';

const llm = new LlmClient(getConfig, (st) => broadcast('llm', st), {
  onUsage: (u) => {
    const entry = billing.recordUsage(u);
    broadcast('billing', billing.getSummary(getActiveDsModel()));
    return entry;
  },
});
const onebot = new OneBotClient(getConfig, {
  onMessage: (msg) => engine.handleIncomingQQ(msg),
  onPoke: (poke) => engine.handleIncomingPoke(poke),
  onStatusChange: (st) => broadcast('onebot', st),
  onLog: (msg) => engine.log(msg),
});

const engine = new ChatEngine({ getConfig, llm, memory, onebot, broadcast });
await engine.ensureSessionInitialized('boot');

llm.startPolling(3500);
onebot.start();
engine.startSchedulers();

// 定时检查本机 QQ 进程是否在运行（仅 Windows，轻量无阻塞）
let qqRunning = false;
function checkQQProcess() {
  execFile('powershell.exe', ['-NoProfile', '-Command', 'if (Get-Process -Name QQ -ErrorAction SilentlyContinue) { "1" } else { "0" }'], {
    windowsHide: true,
    timeout: 4000,
  }, (err, stdout) => {
    const next = !err && String(stdout || '').trim() === '1';
    if (next !== qqRunning) {
      qqRunning = next;
      broadcast('qqProc', { running: qqRunning });
    }
  });
}
checkQQProcess();
const qqProcTimer = setInterval(checkQQProcess, 8000);
qqProcTimer.unref?.();

// ── 长文写作台 (8083) & 本地模型 (8082) 独立网关、三态强控制与实时遥测 ─────────
const MOJIAN_DIR = WRITER_DIR;
const MOJIAN_HOST = '127.0.0.1';
const MOJIAN_PORT = Number(process.env.SYMCHAT_PORT) || 8083;
const LLAMA_LOG_FILE = path.resolve(process.env.LOCAL_LLM_LOG || path.join(ROOT_DIR, 'data', 'logs', 'local-llm.log'));
const PYTHONW_EXE = process.env.DUALSTUDIO_PYTHONW || '';
const PYTHON_EXE = process.env.DUALSTUDIO_PYTHON || '';

const local35bStatus = {
  state: 'offline', // offline | loading | ready | processing
  mode: 'off',      // off | writing | qq_local
  activity: 'off',  // off | loading | restoring | prefilling | generating | idle
  activityText: '已关闭 · 0 GB',
  progressPct: 0,
  prefillProcessed: 0,
  prefillTotal: 0,
  prefillTokPerSec: 0,
  decodedTokens: 0,
  loadingElapsedMs: 0,
  ramUsedGB: 0,
  sysFreeRamGB: Number((os.freemem() / (1024 ** 3)).toFixed(2)),
  sysTotalRamGB: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
  procCount: 0,
  modelName: '',
  ctxLimit: 32768,
  slotProcessing: false,
  slotPromptTokens: 0,
  mojianUp: false,
  checkedAt: 0,
  lastError: '',
};

let _mojianLaunchPromise = null;
let _local35bLoadStartedAt = 0;
let _local35bPollTimer = null;
let _windowCloseUnloadTimer = null;
let _modelModeBusy = false;
let _lastProcSampleAt = 0;

const RUN_HIDDEN_VBS = path.resolve(APP_DIR, '..', 'scripts', 'run-hidden.vbs');

function spawnHiddenDetached(cwd, args) {
  if (process.platform === 'win32' && fs.existsSync(RUN_HIDDEN_VBS)) {
    const child = spawn('wscript.exe', [RUN_HIDDEN_VBS, '--cwd', cwd, ...args], {
      cwd,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return;
  }
  const [exe, ...rest] = args;
  const child = spawn(exe, rest, { cwd, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

function pickPythonExe() {
  if (PYTHONW_EXE && fs.existsSync(PYTHONW_EXE)) return PYTHONW_EXE;
  if (PYTHON_EXE && fs.existsSync(PYTHON_EXE)) return PYTHON_EXE;
  return process.platform === 'win32' ? 'pythonw.exe' : 'python3';
}

function getIconVersion() {
  try {
    const p = path.join(PUBLIC_DIR, 'icon.png');
    if (fs.existsSync(p)) return Math.floor(fs.statSync(p).mtimeMs);
  } catch {}
  return 1;
}

async function pingLocalHttp(urlStr, timeoutMs = 1500) {
  try {
    const r = await fetch(urlStr, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch {
    return false;
  }
}

function readLlamaLogProgress() {
  try {
    if (!fs.existsSync(LLAMA_LOG_FILE)) return null;
    const st = fs.statSync(LLAMA_LOG_FILE);
    const len = Math.min(8192, st.size);
    if (len <= 0) return null;
    const fd = fs.openSync(LLAMA_LOG_FILE, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    // 只看最近一次 launch_slot_ 之后或最后 12 行
    let startIdx = Math.max(0, lines.length - 18);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes('launch_slot_') || lines[i].includes('server_on_li')) {
        startIdx = i;
        break;
      }
    }
    const recent = lines.slice(startIdx);
    for (let i = recent.length - 1; i >= 0; i--) {
      const ln = recent[i];
      const m = ln.match(/prompt processing,\s*n_tokens\s*=\s*(\d+),\s*progress\s*=\s*([\d.]+),\s*t\s*=\s*([\d.]+)\s*s\s*\/\s*([\d.]+)\s*tokens per second/);
      if (m) {
        const processed = Number(m[1]) || 0;
        const prog = Math.max(0.01, Math.min(1, Number(m[2]) || 0));
        const tps = Number(m[4]) || 0;
        return {
          kind: 'prefilling',
          processed,
          total: Math.max(processed, Math.round(processed / prog)),
          pct: Math.max(1, Math.min(99, Math.round(prog * 100))),
          tokPerSec: tps,
        };
      }
      if (ln.includes('load_slot_ch:') && i >= recent.length - 3) {
        return { kind: 'restoring' };
      }
    }
  } catch {}
  return null;
}

function sampleLlamaProcessMem() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ procCount: 0, ramUsedGB: 0 });
    const cmd = '$ps = @(Get-Process -Name llama-server -ErrorAction SilentlyContinue); $sum = ($ps | Measure-Object -Property PrivateMemorySize64 -Sum).Sum; if (-not $sum) { $sum = 0 }; "$($ps.Count)|$([math]::Round($sum / 1GB, 2))"';
    execFile('powershell.exe', ['-NoProfile', '-Command', cmd], { windowsHide: true, timeout: 3500 }, (err, stdout) => {
      if (err) return resolve({ procCount: local35bStatus.procCount, ramUsedGB: local35bStatus.ramUsedGB });
      const [cnt, gb] = String(stdout || '').trim().split('|');
      resolve({
        procCount: Math.max(0, parseInt(cnt, 10) || 0),
        ramUsedGB: Math.max(0, parseFloat(gb) || 0),
      });
    });
  });
}

async function ensureMojianSymchatRunning(waitMs = 6000) {
  if (await pingLocalHttp(`http://${MOJIAN_HOST}:${MOJIAN_PORT}/api/studio`, 1000)) {
    if (!local35bStatus.mojianUp) {
      local35bStatus.mojianUp = true;
      broadcast('local35b', { ...local35bStatus });
    }
    return { ok: true, alreadyRunning: true };
  }
  if (_mojianLaunchPromise) return _mojianLaunchPromise;
  _mojianLaunchPromise = (async () => {
    const script = path.join(MOJIAN_DIR, 'symchat.py');
    if (!fs.existsSync(script)) {
      return { ok: false, error: `找不到写作台后端：${script}` };
    }
    const py = pickPythonExe();
    spawnHiddenDetached(MOJIAN_DIR, [py, script]);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (await pingLocalHttp(`http://${MOJIAN_HOST}:${MOJIAN_PORT}/api/studio`, 800)) {
        local35bStatus.mojianUp = true;
        broadcast('local35b', { ...local35bStatus });
        engine.log('写作台后端 (127.0.0.1:8083) 已静默就绪');
        return { ok: true, started: true };
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return { ok: false, error: '写作台后端启动超时，请稍后重试' };
  })().finally(() => { _mojianLaunchPromise = null; });
  return _mojianLaunchPromise;
}


function launchLocal35bScript() {
  const script = String(config.llm?.startScript || path.join(MOJIAN_DIR, 'start_local_llm.bat')).trim();
  if (!script || !fs.existsSync(script)) {
    throw new Error(`找不到本地模型 启动脚本：${script || '(未配置)'}`);
  }
  _local35bLoadStartedAt = Date.now();
  local35bStatus.state = 'loading';
  local35bStatus.activity = 'loading';
  local35bStatus.activityText = '正在装载本地模型入内存…';
  local35bStatus.progressPct = 6;
  local35bStatus.loadingElapsedMs = 0;
  local35bStatus.lastError = '';
  broadcast('local35b', { ...local35bStatus });
  if (config.llm?.provider !== 'deepseek') {
    llm.status.loadStartedAt = _local35bLoadStartedAt;
    llm.status.loadDurationMs = null;
    llm.status.readySince = null;
    llm.status.state = 'loading';
    broadcast('llm', llm.getStatusSnapshot());
  }
  spawnHiddenDetached(path.dirname(script), ['cmd.exe', '/c', script]);
  scheduleNextLocal35bPoll(900);
  return { ok: true, script };
}

async function stopLocal35bHard({ skipFreeze = false } = {}) {
  // 1. 先中止写作台所有在跑的生成任务，防止端口死锁
  await fetch(`http://${MOJIAN_HOST}:${MOJIAN_PORT}/api/jobs/abort_all`, {
    method: 'POST',
    signal: AbortSignal.timeout(1200),
  }).catch(() => null);

  // 2. 若模型闲置且槽内有上下文，尝试限时 2.2 秒保存轻快照（2 检查点仅 ~130MB，约 0.15 秒）
  if (!skipFreeze && local35bStatus.state === 'ready' && !local35bStatus.slotProcessing && local35bStatus.slotPromptTokens > 128) {
    await fetch(`http://${MOJIAN_HOST}:${MOJIAN_PORT}/api/kv/freeze`, {
      method: 'POST',
      signal: AbortSignal.timeout(2200),
    }).catch(() => null);
  }

  // 3. 强杀 llama-server.exe 进程树及残留启动批处理
  await new Promise((resolve) => {
    const killCmd = 'taskkill /F /T /IM llama-server.exe 2>$null | Out-Null; Get-CimInstance Win32_Process -Filter "Name=\'cmd.exe\'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match \'start_local_llm\' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }';
    execFile('powershell.exe', ['-NoProfile', '-Command', killCmd], { windowsHide: true, timeout: 6000 }, () => resolve());
  });

  // 4. 轮询校验进程完全退出且内存归还
  for (let i = 0; i < 12; i++) {
    const mem = await sampleLlamaProcessMem();
    if (mem.procCount === 0) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  _local35bLoadStartedAt = 0;
  local35bStatus.state = 'offline';
  local35bStatus.mode = 'off';
  local35bStatus.activity = 'off';
  local35bStatus.activityText = '已关闭 · 0 GB';
  local35bStatus.progressPct = 0;
  local35bStatus.prefillProcessed = 0;
  local35bStatus.prefillTotal = 0;
  local35bStatus.prefillTokPerSec = 0;
  local35bStatus.decodedTokens = 0;
  local35bStatus.loadingElapsedMs = 0;
  local35bStatus.slotProcessing = false;
  local35bStatus.slotPromptTokens = 0;
  local35bStatus.ramUsedGB = 0;
  local35bStatus.procCount = 0;
  local35bStatus.sysFreeRamGB = Number((os.freemem() / (1024 ** 3)).toFixed(2));
  local35bStatus.lastError = '';
  broadcast('local35b', { ...local35bStatus });
  return { ok: true, released: true, sysFreeRamGB: local35bStatus.sysFreeRamGB };
}

async function applyModelMode(nextMode, { reason = 'manual' } = {}) {
  const mode = ['off', 'writing', 'qq_local'].includes(nextMode) ? nextMode : 'off';
  if (_modelModeBusy) {
    return { ok: false, error: '模型正在切换中，请稍候 2 秒再试' };
  }
  _modelModeBusy = true;
  try {
    const hasDsKey = Boolean(String(config.llm?.deepseek?.apiKey || '').trim());

    if (mode === 'off') {
      await stopLocal35bHard();
      if (hasDsKey && config.llm?.provider !== 'deepseek') {
        config = saveConfig(mergeConfigPatch(config, { llm: { provider: 'deepseek' } }));
        await llm.pollStatus();
        broadcast('config', sanitizeConfigForClient(config));
        broadcast('llm', llm.getStatusSnapshot());
        broadcast('session', engine.getSessionSnapshot());
        broadcast('billing', billing.getSummary(getActiveDsModel()));
      } else {
        await llm.pollStatus();
        broadcast('llm', llm.getStatusSnapshot());
      }
      engine.log(
        reason === 'window_closed'
          ? '窗口已关闭并缩入后台托盘：已自动卸载本地模型 释放内存，聊天助手保持 DeepSeek 云端在线'
          : '已彻底关闭本地模型 并释放内存，聊天助手保持 DeepSeek 云端回复'
      );
      return {
        ok: true,
        mode: 'off',
        local35b: { ...local35bStatus },
        config: sanitizeConfigForClient(config),
        llm: llm.getStatusSnapshot(),
      };
    }

    if (mode === 'writing') {
      // 写作模式：QQ 保持 DeepSeek 云端不抢本地槽位，本地模型 按需启动或直接复用
      if (hasDsKey && config.llm?.provider !== 'deepseek') {
        config = saveConfig(mergeConfigPatch(config, { llm: { provider: 'deepseek' } }));
        await llm.pollStatus();
        broadcast('config', sanitizeConfigForClient(config));
        broadcast('llm', llm.getStatusSnapshot());
        broadcast('session', engine.getSessionSnapshot());
      }
      await ensureMojianSymchatRunning();
      const mem = await sampleLlamaProcessMem();
      local35bStatus.mode = 'writing';
      if (mem.procCount === 0 && local35bStatus.state === 'offline') {
        launchLocal35bScript();
        engine.log('已按需启动本地模型（写作模式），聊天助手保持 DeepSeek 云端');
      } else {
        await pollLocal35bStatus(true);
        engine.log('本地模型 已在运行，零重载切换至「写作」模式');
      }
      return {
        ok: true,
        mode: 'writing',
        local35b: { ...local35bStatus },
        config: sanitizeConfigForClient(config),
        llm: llm.getStatusSnapshot(),
      };
    }

    // mode === 'qq_local'：本地模型 切给 QQ 回复，恢复自动回复
    const mem = await sampleLlamaProcessMem();
    local35bStatus.mode = 'qq_local';
    if (mem.procCount === 0 && local35bStatus.state === 'offline') {
      launchLocal35bScript();
    }
    config = saveConfig(mergeConfigPatch(config, { llm: { provider: 'local' }, ui: { paused: false } }));
    await llm.pollStatus();
    await pollLocal35bStatus(true);
    broadcast('config', sanitizeConfigForClient(config));
    broadcast('llm', llm.getStatusSnapshot());
    broadcast('session', engine.getSessionSnapshot());
    engine.log('已切换本地模型 至「QQ 回复」模式');
    return {
      ok: true,
      mode: 'qq_local',
      local35b: { ...local35bStatus },
      config: sanitizeConfigForClient(config),
      llm: llm.getStatusSnapshot(),
    };
  } finally {
    _modelModeBusy = false;
  }
}

function scheduleWindowCloseUnload(trigger = 'sse_closed') {
  if (_windowCloseUnloadTimer) clearTimeout(_windowCloseUnloadTimer);
  if (sseClients.size > 0) return;
  if (config.local35b?.autoUnloadOnWindowClose === false) return;
  // 3.5 秒防刷新防误触保护：按 F5 重连时会自动取消定时器
  _windowCloseUnloadTimer = setTimeout(() => {
    _windowCloseUnloadTimer = null;
    if (sseClients.size > 0) return;
    if (config.local35b?.autoUnloadOnWindowClose === false) return;
    if (local35bStatus.state === 'offline' && local35bStatus.procCount === 0) return;
    void applyModelMode('off', { reason: 'window_closed' }).catch(() => {});
  }, 3500);
  _windowCloseUnloadTimer.unref?.();
}

async function pollLocal35bStatus(forceProcSample = false) {
  const prevSig = JSON.stringify([
    local35bStatus.state,
    local35bStatus.mode,
    local35bStatus.activity,
    local35bStatus.progressPct,
    local35bStatus.prefillProcessed,
    local35bStatus.decodedTokens,
    local35bStatus.ramUsedGB,
    local35bStatus.sysFreeRamGB,
    local35bStatus.mojianUp,
    local35bStatus.modelName,
    local35bStatus.slotPromptTokens,
  ]);
  const localBase = String(config.llm?.baseUrl || 'http://127.0.0.1:8082').trim().replace(/\/+$/, '');
  const headers = {};
  if (config.llm?.apiKey) headers.Authorization = `Bearer ${config.llm.apiKey}`;
  const now = Date.now();
  local35bStatus.checkedAt = now;
  local35bStatus.sysFreeRamGB = Number((os.freemem() / (1024 ** 3)).toFixed(2));
  local35bStatus.sysTotalRamGB = Number((os.totalmem() / (1024 ** 3)).toFixed(2));

  const needProc = forceProcSample || (now - _lastProcSampleAt >= 4000);
  const [mjOk, healthRes, procMem] = await Promise.all([
    pingLocalHttp(`http://${MOJIAN_HOST}:${MOJIAN_PORT}/api/studio`, 1200),
    fetch(`${localBase}/health`, { headers, signal: AbortSignal.timeout(1800) }).catch(() => null),
    needProc ? sampleLlamaProcessMem() : Promise.resolve(null),
  ]);
  local35bStatus.mojianUp = mjOk;
  if (procMem) {
    _lastProcSampleAt = now;
    local35bStatus.procCount = procMem.procCount;
    local35bStatus.ramUsedGB = procMem.ramUsedGB;
  }

  if (!healthRes) {
    const stillLaunching = local35bStatus.state === 'loading' && _local35bLoadStartedAt && (now - _local35bLoadStartedAt < 45000);
    if (stillLaunching || local35bStatus.procCount > 0) {
      if (!_local35bLoadStartedAt) _local35bLoadStartedAt = now;
      const elapsed = now - _local35bLoadStartedAt;
      local35bStatus.state = 'loading';
      local35bStatus.activity = 'loading';
      local35bStatus.loadingElapsedMs = elapsed;
      local35bStatus.progressPct = Math.min(92, Math.max(8, Math.round(elapsed / 200)));
      local35bStatus.activityText = `正在装载本地模型 入内存（${(elapsed / 1000).toFixed(0)}s · ${local35bStatus.ramUsedGB.toFixed(1)} GB）`;
      local35bStatus.lastError = '';
    } else {
      local35bStatus.state = 'offline';
      local35bStatus.mode = 'off';
      local35bStatus.activity = 'off';
      local35bStatus.activityText = '已关闭 · 0 GB';
      local35bStatus.progressPct = 0;
      local35bStatus.prefillProcessed = 0;
      local35bStatus.prefillTotal = 0;
      local35bStatus.prefillTokPerSec = 0;
      local35bStatus.decodedTokens = 0;
      local35bStatus.slotProcessing = false;
      local35bStatus.slotPromptTokens = 0;
      local35bStatus.ramUsedGB = 0;
      local35bStatus.lastError = '本地模型 已关闭';
    }
  } else {
    const hJson = await healthRes.json().catch(() => ({}));
    if (healthRes.status === 503 || hJson?.error?.type === 'unavailable_error' || hJson?.status === 'loading model') {
      if (!_local35bLoadStartedAt) _local35bLoadStartedAt = now;
      const elapsed = now - _local35bLoadStartedAt;
      local35bStatus.state = 'loading';
      local35bStatus.activity = 'loading';
      local35bStatus.loadingElapsedMs = elapsed;
      local35bStatus.progressPct = Math.min(94, Math.max(12, Math.round(elapsed / 180)));
      local35bStatus.activityText = `正在装载本地模型 入内存（${(elapsed / 1000).toFixed(0)}s · ${local35bStatus.ramUsedGB.toFixed(1)} GB）`;
      local35bStatus.lastError = '';
    } else if (!healthRes.ok) {
      local35bStatus.state = 'offline';
      local35bStatus.activity = 'off';
      local35bStatus.slotProcessing = false;
      local35bStatus.lastError = `HTTP ${healthRes.status}`;
    } else {
      _local35bLoadStartedAt = 0;
      local35bStatus.lastError = '';
      if (local35bStatus.mode === 'off') {
        local35bStatus.mode = config.llm?.provider === 'local' ? 'qq_local' : 'writing';
      }
      const [slotsRes, propsRes] = await Promise.all([
        fetch(`${localBase}/slots`, { headers, signal: AbortSignal.timeout(1800) }).catch(() => null),
        !local35bStatus.modelName
          ? fetch(`${localBase}/props`, { headers, signal: AbortSignal.timeout(1800) }).catch(() => null)
          : Promise.resolve(null),
      ]);
      let decoded = 0;
      if (slotsRes?.ok) {
        const slots = await slotsRes.json().catch(() => null);
        if (Array.isArray(slots) && slots[0]) {
          local35bStatus.slotProcessing = Boolean(slots[0].is_processing);
          local35bStatus.slotPromptTokens = Number(slots[0].n_prompt_tokens) || 0;
          if (Number(slots[0].n_ctx) > 0) local35bStatus.ctxLimit = Number(slots[0].n_ctx);
          decoded = Number(slots[0].next_token?.[0]?.n_decoded) || 0;
        }
      }
      if (propsRes?.ok) {
        const props = await propsRes.json().catch(() => null);
        if (props?.model_path) {
          local35bStatus.modelName = path.basename(String(props.model_path)).replace(/\.gguf$/i, '');
        }
        if (props?.default_generation_settings?.n_ctx) {
          local35bStatus.ctxLimit = Number(props.default_generation_settings.n_ctx);
        }
      }

      if (local35bStatus.slotProcessing) {
        local35bStatus.state = 'processing';
        if (decoded > 0) {
          local35bStatus.activity = 'generating';
          local35bStatus.decodedTokens = decoded;
          local35bStatus.progressPct = 100;
          local35bStatus.activityText = `正在逐字创作中 · 已生成 ${decoded} tok`;
        } else {
          const lp = readLlamaLogProgress();
          local35bStatus.decodedTokens = 0;
          if (lp && lp.kind === 'prefilling') {
            local35bStatus.activity = 'prefilling';
            local35bStatus.prefillProcessed = lp.processed;
            local35bStatus.prefillTotal = lp.total;
            local35bStatus.prefillTokPerSec = lp.tokPerSec;
            local35bStatus.progressPct = lp.pct;
            const remSec = lp.tokPerSec > 1 ? Math.max(1, Math.round((lp.total - lp.processed) / lp.tokPerSec)) : 0;
            const etaStr = remSec > 0 ? ` · 约剩 ${remSec}s` : '';
            local35bStatus.activityText = `正在阅读上下文 ${lp.processed.toLocaleString()} / ${lp.total.toLocaleString()} tok (${lp.pct}%${etaStr})`;
          } else if (lp && lp.kind === 'restoring') {
            local35bStatus.activity = 'restoring';
            local35bStatus.progressPct = 25;
            local35bStatus.activityText = '正在恢复章节快照…';
          } else {
            local35bStatus.activity = 'prefilling';
            local35bStatus.progressPct = 18;
            local35bStatus.activityText = '正在读取前置词与上下文…';
          }
        }
      } else {
        local35bStatus.state = 'ready';
        local35bStatus.activity = 'idle';
        local35bStatus.progressPct = 100;
        local35bStatus.prefillProcessed = 0;
        local35bStatus.prefillTotal = 0;
        local35bStatus.prefillTokPerSec = 0;
        local35bStatus.decodedTokens = 0;
        const modeTxt = local35bStatus.mode === 'qq_local' ? 'QQ 本地就绪' : '写作就绪';
        const cacheHint = local35bStatus.slotPromptTokens > 0 ? ` · 槽位 ${local35bStatus.slotPromptTokens.toLocaleString()} tok` : '';
        local35bStatus.activityText = `${modeTxt}${cacheHint}`;
      }
    }
  }

  const nextSig = JSON.stringify([
    local35bStatus.state,
    local35bStatus.mode,
    local35bStatus.activity,
    local35bStatus.progressPct,
    local35bStatus.prefillProcessed,
    local35bStatus.decodedTokens,
    local35bStatus.ramUsedGB,
    local35bStatus.sysFreeRamGB,
    local35bStatus.mojianUp,
    local35bStatus.modelName,
    local35bStatus.slotPromptTokens,
  ]);
  if (nextSig !== prevSig) {
    broadcast('local35b', { ...local35bStatus });
  }
}

function scheduleNextLocal35bPoll(delayMs = null) {
  if (_local35bPollTimer) clearTimeout(_local35bPollTimer);
  const nextDelay = delayMs ?? ((local35bStatus.state === 'loading' || local35bStatus.state === 'processing') ? 900 : 3800);
  _local35bPollTimer = setTimeout(async () => {
    await pollLocal35bStatus();
    scheduleNextLocal35bPoll();
  }, nextDelay);
  _local35bPollTimer.unref?.();
}

void ensureMojianSymchatRunning().catch(() => {});
void pollLocal35bStatus(true).then(() => scheduleNextLocal35bPoll());

const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailers', 'upgrade',
]);

function proxyToLocalService(req, res, targetHost, targetPort, targetPath) {
  const reqHeaders = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    const kl = k.toLowerCase();
    if (HOP_HEADERS.has(kl) || kl === 'host') continue;
    reqHeaders[k] = v;
  }
  reqHeaders.host = `${targetHost}:${targetPort}`;

  const proxyReq = http.request(
    {
      hostname: targetHost,
      port: targetPort,
      path: targetPath,
      method: req.method,
      headers: reqHeaders,
    },
    (proxyRes) => {
      const outHeaders = {};
      for (const [k, v] of Object.entries(proxyRes.headers || {})) {
        if (HOP_HEADERS.has(k.toLowerCase())) continue;
        outHeaders[k] = v;
      }
      res.socket?.setNoDelay?.(true);
      res.writeHead(proxyRes.statusCode || 200, outHeaders);
      proxyRes.pipe(res);
    }
  );

  proxyReq.on('error', (err) => {
    if (res.headersSent) {
      try { res.end(); } catch {}
      return;
    }
    const wantsJson = targetPath.startsWith('/api/') || String(req.headers.accept || '').includes('application/json');
    if (wantsJson) {
      sendJson(res, { ok: false, error: `写作台后端连接失败 (${targetHost}:${targetPort})：${err.message}` }, 502);
    } else {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>写作服务启动中</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f7f6;color:#161f1d;font:14px/1.6 system-ui,sans-serif}.card{max-width:380px;padding:24px;border-radius:12px;background:#fff;border:1px solid rgba(22,31,29,.12);text-align:center}button{margin-top:12px;padding:8px 16px;border-radius:8px;border:0;background:#146350;color:#fff;font-weight:600;cursor:pointer}</style></head><body><div class="card"><h3>写作台后端尚未就绪</h3><p>端口 ${targetPort} 连接失败：${err.message}</p><button onclick="location.reload()">重新连接</button></div></body></html>`;
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length });
      res.end(buf);
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) proxyReq.destroy();
  });

  req.pipe(proxyReq);
}

const PUBLIC_DIR = path.join(APP_DIR, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, data, code = 200) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw new Error('请求体过大');
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  // SSE 实时推送（兼作前端窗口在线检测，支持关窗缩入托盘自动卸下 本地模型）
  if (m === 'GET' && p === '/api/events') {
    if (_windowCloseUnloadTimer) {
      clearTimeout(_windowCloseUnloadTimer);
      _windowCloseUnloadTimer = null;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    res.write(`event: local35b\ndata: ${JSON.stringify({ ...local35bStatus })}\n\n`);
    sseClients.add(res);
    res.on('close', () => {
      sseClients.delete(res);
      if (sseClients.size === 0) scheduleWindowCloseUnload('sse_closed');
    });
    return;
  }

  // 总览状态（一屏全量数据）
  if (m === 'GET' && p === '/api/overview') {
    const [memStats] = await Promise.all([memory.stats()]);
    return sendJson(res, {
      ok: true,
      config: sanitizeConfigForClient(config),
      llm: llm.getStatusSnapshot(),
      local35b: { ...local35bStatus },
      billing: billing.getSummary(getActiveDsModel()),
      onebot: onebot.getStatus(),
      qqProc: { running: qqRunning },
      session: engine.getSessionSnapshot(),
      proactiveStatus: engine.getProactiveStatus(),
      voiceProfiles: loadVoiceProfiles(config),
      voicePresets: MINIMAX_PRESET_VOICES,
      iconSettings: loadIconSettings(),
      memoryStats: memStats,
      logs: engine.logs.slice(-40),
    });
  }

  // 更新配置（局部热合并 + 自动备份）
  if (m === 'POST' && p === '/api/config') {
    const patch = await readJsonBody(req);
    const prevBase = config.llm?.baseUrl;
    const prevProvider = config.llm?.provider;
    const prevDsKey = config.llm?.deepseek?.apiKey;
    const prevDsBase = config.llm?.deepseek?.baseUrl;
    const prevDsModel = config.llm?.deepseek?.model;
    const prevWs = config.qq?.wsUrl;
    config = saveConfig(mergeConfigPatch(config, patch));
    const llmChanged = (
      config.llm?.baseUrl !== prevBase ||
      config.llm?.provider !== prevProvider ||
      config.llm?.deepseek?.apiKey !== prevDsKey ||
      config.llm?.deepseek?.baseUrl !== prevDsBase ||
      config.llm?.deepseek?.model !== prevDsModel
    );
    if (llmChanged) {
      await llm.pollStatus();
      broadcast('llm', llm.getStatusSnapshot());
      broadcast('session', engine.getSessionSnapshot());
      broadcast('billing', billing.getSummary(getActiveDsModel()));
      if (config.llm?.provider === 'deepseek' && config.llm?.deepseek?.apiKey) {
        void fetchDeepseekBalance(config).then((bal) => {
          if (bal.ok) {
            billing.setLastBalance(bal);
            broadcast('billing', billing.getSummary(getActiveDsModel()));
          }
        });
      }
    }
    if (config.qq?.wsUrl !== prevWs) onebot.reconnect();
    if (patch?.proactive) engine.rescheduleProactive();
    broadcast('config', sanitizeConfigForClient(config));
    return sendJson(res, {
      ok: true,
      config: sanitizeConfigForClient(config),
      llm: llm.getStatusSnapshot(),
      session: engine.getSessionSnapshot(),
      billing: billing.getSummary(getActiveDsModel()),
      proactiveStatus: engine.getProactiveStatus(),
    });
  }

  // 角色卡（背景信息）
  if (m === 'GET' && p === '/api/roles') {
    const roles = listRoles();
    const active = config.role?.activeRole || 'default';
    return sendJson(res, {
      ok: true,
      active,
      roles,
      content: readRole(active),
      backups: listBackups(`role_${active}`),
    });
  }

  if (m === 'GET' && p === '/api/roles/read') {
    const name = url.searchParams.get('name') || config.role?.activeRole || 'default';
    const content = readRole(name);
    return sendJson(res, {
      ok: true,
      name,
      content,
      chars: content.length,
      estTokens: estimateTokens(content),
      backups: listBackups(`role_${name}`),
    });
  }

  if (m === 'POST' && p === '/api/roles/save') {
    const { name, content, setActive = true } = await readJsonBody(req);
    const saved = saveRole(name, content);
    if (setActive) {
      config = saveConfig(mergeConfigPatch(config, { role: { activeRole: saved.name } }));
    }
    await engine.refreshSystemPrefix({ resetMessages: false });
    engine.log(`已保存角色背景「${saved.name}」（${saved.chars} 字 / 约 ${saved.estTokens} tok）`);
    return sendJson(res, { ok: true, saved, session: engine.getSessionSnapshot() });
  }

  // 前置词（prompt-rules.md）
  if (m === 'GET' && p === '/api/prompt-rules') {
    const content = loadPromptRules();
    return sendJson(res, {
      ok: true,
      content,
      chars: content.length,
      estTokens: estimateTokens(content),
      backups: listBackups('prompt-rules'),
    });
  }

  if (m === 'POST' && p === '/api/prompt-rules') {
    const { content } = await readJsonBody(req);
    savePromptRules(content);
    await engine.refreshSystemPrefix({ resetMessages: false });
    engine.log(`已保存前置词（${String(content || '').length} 字 / 约 ${estimateTokens(content)} tok）`);
    return sendJson(res, { ok: true, session: engine.getSessionSnapshot() });
  }

  if (m === 'GET' && p === '/api/backups/read') {
    const name = url.searchParams.get('name');
    return sendJson(res, { ok: true, name, content: readBackupContent(name) });
  }

  // 每日记忆 CRUD + 遗忘曲线统计 + 日记同步
  if (m === 'GET' && p === '/api/memories') {
    const q = url.searchParams.get('q') || '';
    const kind = url.searchParams.get('kind') || '';
    const sort = url.searchParams.get('sort') || 'retention';
    const limit = Math.min(200, Math.max(10, Number(url.searchParams.get('limit')) || 60));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    const [resList, stats] = await Promise.all([
      memory.list({ q, kind, sort, limit, offset }),
      memory.stats(),
    ]);
    return sendJson(res, { ok: true, ...resList, stats, dailyMemories: engine.session.dailyMemories || [] });
  }

  if (m === 'POST' && p === '/api/memories') {
    const { text, kind, heat } = await readJsonBody(req);
    const saved = await memory.add({ text, kind: kind || '约定', heat: Number(heat) || 2 });
    engine.log(`手动新增长期记忆：${String(text).slice(0, 30)}`);
    return sendJson(res, { ok: true, item: saved });
  }

  if (m === 'PUT' && p === '/api/memories') {
    const { id, text, kind, heat } = await readJsonBody(req);
    const changes = {};
    if (text !== undefined) changes.text = text;
    if (kind !== undefined) changes.kind = kind;
    if (heat !== undefined) changes.heat = Number(heat);
    const updated = await memory.update(id, changes);
    return sendJson(res, { ok: true, item: updated });
  }

  if (m === 'DELETE' && p === '/api/memories') {
    const id = url.searchParams.get('id');
    const deleted = await memory.remove(id);
    return sendJson(res, { ok: true, deleted });
  }

  if (m === 'POST' && p === '/api/memories/sync') {
    const result = await memory.syncFromDiary(engine.primaryConvKey());
    engine.log(`手动同步日记到记忆库：新增 ${result.added}，合并 ${result.merged}，共 ${result.total} 条`);
    return sendJson(res, { ok: true, result });
  }

  // 每日轮转 & KV 预热
  if (m === 'POST' && p === '/api/rotation/now') {
    const { warmup = true, sync = true } = await readJsonBody(req);
    const record = await engine.rotateSession({ reason: 'manual', syncBefore: sync, warmupAfter: warmup });
    return sendJson(res, { ok: true, record, session: engine.getSessionSnapshot() });
  }

  if (m === 'POST' && p === '/api/llm/warmup') {
    const result = await engine.warmupNow();
    return sendJson(res, result);
  }

  if (m === 'POST' && p === '/api/llm/launch') {
    try {
      const result = launchLocal35bScript();
      engine.log(`已触发本地模型启动脚本：${result.script}`);
      return sendJson(res, { ...result, local35b: { ...local35bStatus } });
    } catch (err) {
      return sendJson(res, { ok: false, error: err?.message || String(err) }, 400);
    }
  }

  // 写作台后端状态与一键拉起
  if (m === 'GET' && p === '/api/mojian/status') {
    await pollLocal35bStatus();
    return sendJson(res, { ok: true, local35b: { ...local35bStatus } });
  }

  if (m === 'POST' && p === '/api/mojian/ensure') {
    const body = await readJsonBody(req).catch(() => ({}));
    const ensured = await ensureMojianSymchatRunning();
    let llmLaunch = null;
    if (body?.launchLlm && local35bStatus.state === 'offline') {
      try {
        llmLaunch = launchLocal35bScript();
        engine.log(`已为长文写作台拉起本地模型：${llmLaunch.script}`);
      } catch (err) {
        llmLaunch = { ok: false, error: err?.message || String(err) };
      }
    }
    await pollLocal35bStatus();
    return sendJson(res, { ok: ensured.ok, ensured, llmLaunch, local35b: { ...local35bStatus } }, ensured.ok ? 200 : 502);
  }

  // 本地模型 三态强控制（off 关模型释放内存 / writing 写作 / qq_local QQ本地回复）
  if (m === 'POST' && p === '/api/model/mode') {
    const body = await readJsonBody(req).catch(() => ({}));
    const result = await applyModelMode(body?.mode || 'off', { reason: body?.reason || 'manual' });
    return sendJson(res, result, result.ok ? 200 : 409);
  }

  // 前端窗口关闭信标（缩入托盘半常驻，3.5 秒后无新窗口即自动卸 本地模型 并保持 DeepSeek）
  if (m === 'POST' && p === '/api/window/closed') {
    scheduleWindowCloseUnload('beacon');
    return sendJson(res, { ok: true, scheduled: true });
  }

  // 彻底退出全部后台服务（先强杀 本地模型 释放全部内存，再清 OneBot / symchat / 托盘并退出控制台）
  if (m === 'POST' && p === '/api/system/shutdown') {
    engine.log('收到彻底退出指令：正在关闭本地模型 与后台常驻服务…');
    await stopLocal35bHard({ skipFreeze: true });
    sendJson(res, { ok: true, shuttingDown: true });
    setTimeout(() => {
      const cleanup = 'Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match \'onebot\\index\.mjs|tray-agent\.ps1|writer\\symchat\.py\' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }';
      execFile('powershell.exe', ['-NoProfile', '-Command', cleanup], { windowsHide: true, timeout: 4000 }, () => {
        process.exit(0);
      });
    }, 250);
    return;
  }

  // DeepSeek 计费统计与实时余额
  if (m === 'GET' && p === '/api/llm/billing') {
    return sendJson(res, { ok: true, billing: billing.getSummary(getActiveDsModel()) });
  }

  if (m === 'POST' && p === '/api/llm/billing/reset') {
    const summary = billing.reset();
    broadcast('billing', summary);
    engine.log('已清零本地 DeepSeek 计费统计记录');
    return sendJson(res, { ok: true, billing: summary });
  }

  if (m === 'POST' && p === '/api/llm/balance') {
    const bal = await fetchDeepseekBalance(config);
    if (!bal.ok) return sendJson(res, bal, 400);
    billing.setLastBalance(bal);
    const summary = billing.getSummary(getActiveDsModel());
    broadcast('billing', summary);
    return sendJson(res, { ok: true, balance: bal, billing: summary });
  }

  if (m === 'POST' && p === '/api/onebot/reconnect') {
    onebot.reconnect();
    return sendJson(res, { ok: true });
  }

  if (m === 'POST' && p === '/api/onebot/launch') {
    const result = onebot.launchBundledOneBot();
    engine.log('已触发启动 OneBot 网关');
    return sendJson(res, result);
  }

  // 网页试聊沙盒（支持文字 + 粘贴/选择图片测试 DeepSeek 识图）
  if (m === 'POST' && p === '/api/sandbox/chat') {
    const { text, reset = false, images = [] } = await readJsonBody(req, 16 * 1024 * 1024);
    const result = await engine.sandboxChat(text, { reset, images });
    return sendJson(res, result);
  }

  if (m === 'POST' && p === '/api/sandbox/reset') {
    engine.resetSandbox();
    return sendJson(res, { ok: true });
  }

  // 语音试听（支持传入指定 provider / voiceId / MiniMax 原生参数 / 百炼 instruction 试听任意音色）
  if (m === 'POST' && p === '/api/voice/test') {
    const {
      text = '你好，这是语音试听示例。',
      provider,
      voiceId,
      model,
      instruction,
      tempoFactor,
      speed,
      pitch,
      emotion,
    } = await readJsonBody(req);
    const result = await synthesizeVoice(text, config, {
      provider: provider || undefined,
      voiceId: voiceId || undefined,
      model: model || undefined,
      instruction: instruction !== undefined ? instruction : undefined,
      tempoFactor: tempoFactor !== undefined ? Number(tempoFactor) : undefined,
      speed: speed !== undefined ? Number(speed) : undefined,
      pitch: pitch !== undefined ? Number(pitch) : undefined,
      emotion: emotion !== undefined ? emotion : undefined,
      force: true,
    });
    if (!result.ok) return sendJson(res, result, 400);
    return sendJson(res, { ok: true, url: `/api/voice/audio/${encodeURIComponent(result.fileName)}`, ...result });
  }

  if (m === 'GET' && p.startsWith('/api/voice/audio/')) {
    const file = path.basename(decodeURIComponent(p.slice('/api/voice/audio/'.length)));
    const full = path.join(TTS_CACHE_DIR, file);
    if (!fs.existsSync(full)) return sendJson(res, { ok: false, error: '音频不存在' }, 404);
    const buf = fs.readFileSync(full);
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': buf.length });
    res.end(buf);
    return;
  }

  // 音色库：列表、上传语音块复刻、重新装载、激活切换、手动导入、云端同步、删除、参考原声播放
  if (m === 'GET' && p === '/api/voice/profiles') {
    const provider = getActiveVoiceProvider(config);
    const activeVoiceId = provider === 'bailian'
      ? (config.voice?.bailian?.voice || '')
      : (config.voice?.minimax?.voice || '');
    const activeModel = provider === 'bailian'
      ? (config.voice?.bailian?.model || 'qwen-audio-3.1-tts-flash')
      : (config.voice?.minimax?.model || 'speech-2.8-hd');
    return sendJson(res, {
      ok: true,
      provider,
      activeVoiceId,
      model: activeModel,
      presets: MINIMAX_PRESET_VOICES,
      profiles: loadVoiceProfiles(config),
      proactiveStatus: engine.getProactiveStatus(),
    });
  }

  if (m === 'GET' && p.startsWith('/api/voice/sample/')) {
    const file = path.basename(decodeURIComponent(p.slice('/api/voice/sample/'.length)));
    if (!file || file.includes('..')) return sendJson(res, { ok: false, error: '无效文件名' }, 400);
    const full = path.join(VOICE_SAMPLES_DIR, file);
    if (!fs.existsSync(full)) return sendJson(res, { ok: false, error: '参考语音块不存在' }, 404);
    const buf = fs.readFileSync(full);
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': buf.length });
    res.end(buf);
    return;
  }

  if (m === 'POST' && p === '/api/voice/upload') {
    const body = await readJsonBody(req, 32 * 1024 * 1024);
    const provider = body.provider === 'bailian' || body.provider === 'minimax'
      ? body.provider
      : getActiveVoiceProvider(config);
    const displayName = String(body.name || '').trim() || `新音色 ${new Date().toTimeString().slice(0, 5)}`;
    const instruction = provider === 'bailian'
      ? String(body.instruction ?? config.voice?.bailian?.instruction ?? '').trim()
      : '';
    const autoActivate = body.autoActivate !== false;
    const enrollNow = body.enrollNow !== false;

    const prep = await prepareVoiceSamples(body.clips, config);
    if (!prep.ok) return sendJson(res, prep, 400);

    const activeModel = provider === 'bailian'
      ? (config.voice?.bailian?.model || 'qwen-audio-3.1-tts-flash')
      : (config.voice?.minimax?.model || 'speech-2.8-hd');

    const profile = {
      id: prep.sampleId,
      provider: '',
      name: displayName,
      preferredName: '',
      voiceId: '',
      model: activeModel,
      instruction,
      status: 'pending',
      source: 'sample_upload',
      sampleFile: prep.fileName,
      sampleDurationSec: prep.durationSec,
      sampleSizeBytes: prep.sizeBytes,
      clipCount: prep.clipCount,
      lastError: '',
      createdAt: Date.now(),
    };

    let enrollResult = null;
    if (enrollNow) {
      enrollResult = await enrollVoice({
        samplePath: prep.filePath,
        preferredName: displayName,
        cfg: config,
        provider,
      });
      if (enrollResult.ok) {
        profile.status = 'ready';
        profile.provider = provider;
        profile.voiceId = enrollResult.voiceId;
        profile.preferredName = enrollResult.preferredName;
        profile.model = enrollResult.model;
        profile.lastError = '';
      } else {
        profile.status = 'pending';
        profile.lastError = enrollResult.error || '云端复刻失败';
      }
    }

    const profiles = loadVoiceProfiles(config);
    profiles.unshift(profile);
    saveVoiceProfiles(profiles);

    let activated = false;
    if (profile.status === 'ready' && profile.voiceId && autoActivate) {
      const voicePatch = provider === 'bailian'
        ? { enabled: true, provider: 'bailian', bailian: { voice: profile.voiceId, instruction: profile.instruction } }
        : { enabled: true, provider: 'minimax', minimax: { voice: profile.voiceId } };
      config = saveConfig(mergeConfigPatch(config, { voice: voicePatch }));
      activated = true;
      broadcast('config', sanitizeConfigForClient(config));
    }

    const engineLabel = provider === 'bailian' ? '百炼' : 'MiniMax';
    engine.log(
      profile.status === 'ready'
        ? `已通过语音块装载 ${engineLabel} 音色「${profile.name}」(${profile.sampleDurationSec}s)${activated ? ' 并立即切换启用' : ''}`
        : `语音块「${profile.name}」(${profile.sampleDurationSec}s) 已规范保存至本地，${engineLabel} 装载待重试：${profile.lastError}`,
      profile.status === 'ready' ? 'info' : 'warn'
    );

    return sendJson(res, {
      ok: true,
      provider,
      enrolled: profile.status === 'ready',
      activated,
      shortWarning: prep.shortWarning || '',
      activationWarning: enrollResult?.activationWarning || '',
      previewUrl: enrollResult?.previewFile ? `/api/voice/audio/${encodeURIComponent(enrollResult.previewFile)}` : '',
      enrollError: profile.status === 'ready' ? '' : profile.lastError,
      profile,
      profiles,
      config: sanitizeConfigForClient(config),
    });
  }

  if (m === 'POST' && p === '/api/voice/enroll') {
    const { id, provider: reqProvider, autoActivate = true } = await readJsonBody(req);
    const provider = reqProvider === 'bailian' || reqProvider === 'minimax'
      ? reqProvider
      : getActiveVoiceProvider(config);
    const profiles = loadVoiceProfiles(config);
    const sourceProfile = profiles.find((x) => x.id === id);
    if (!sourceProfile) return sendJson(res, { ok: false, error: '未找到该音色记录' }, 404);
    if (!sourceProfile.sampleFile) return sendJson(res, { ok: false, error: '该音色没有本地语音块样本，无法重新装载' }, 400);

    const samplePath = path.join(VOICE_SAMPLES_DIR, path.basename(sourceProfile.sampleFile));
    const enrollResult = await enrollVoice({
      samplePath,
      preferredName: sourceProfile.preferredName || sourceProfile.name,
      cfg: config,
      provider,
    });
    if (!enrollResult.ok) {
      if (!sourceProfile.voiceId) {
        sourceProfile.status = 'pending';
        sourceProfile.lastError = enrollResult.error || '装载失败';
        saveVoiceProfiles(profiles);
      }
      return sendJson(res, { ok: false, error: enrollResult.error || '装载失败', profile: sourceProfile, profiles }, 400);
    }

    let targetProfile = sourceProfile;
    // 若原记录已是另一个引擎的就绪音色，则保留原记录，新建一条当前引擎的复刻记录共享同一样本
    if (sourceProfile.voiceId && sourceProfile.provider && sourceProfile.provider !== provider) {
      targetProfile = {
        ...structuredClone(sourceProfile),
        id: `vc_${Date.now().toString(36)}_${provider}`,
        name: `${sourceProfile.name} (${provider === 'minimax' ? 'MiniMax' : '百炼'})`,
        createdAt: Date.now(),
      };
      profiles.unshift(targetProfile);
    }

    targetProfile.provider = provider;
    targetProfile.status = 'ready';
    targetProfile.voiceId = enrollResult.voiceId;
    targetProfile.preferredName = enrollResult.preferredName;
    targetProfile.model = enrollResult.model;
    targetProfile.lastError = '';
    saveVoiceProfiles(profiles);

    if (autoActivate) {
      const voicePatch = provider === 'bailian'
        ? {
            enabled: true,
            provider: 'bailian',
            bailian: {
              voice: targetProfile.voiceId,
              instruction: targetProfile.instruction ?? config.voice?.bailian?.instruction ?? '',
            },
          }
        : {
            enabled: true,
            provider: 'minimax',
            minimax: { voice: targetProfile.voiceId },
          };
      config = saveConfig(mergeConfigPatch(config, { voice: voicePatch }));
      broadcast('config', sanitizeConfigForClient(config));
    }

    const engineLabel = provider === 'bailian' ? '百炼' : 'MiniMax';
    engine.log(`已装载 ${engineLabel} 音色「${targetProfile.name}」(${targetProfile.voiceId})`);
    return sendJson(res, {
      ok: true,
      provider,
      activationWarning: enrollResult.activationWarning || '',
      previewUrl: enrollResult.previewFile ? `/api/voice/audio/${encodeURIComponent(enrollResult.previewFile)}` : '',
      profile: targetProfile,
      profiles,
      config: sanitizeConfigForClient(config),
    });
  }

  if (m === 'POST' && p === '/api/voice/activate') {
    const { id, applyInstruction = true } = await readJsonBody(req);
    const profiles = loadVoiceProfiles(config);
    const profile = profiles.find((x) => x.id === id || x.voiceId === id);
    if (!profile) return sendJson(res, { ok: false, error: '音色不存在' }, 404);
    if (!profile.voiceId) return sendJson(res, { ok: false, error: '该语音块尚未完成云端装载，请先点击「装载」按钮' }, 400);

    const provider = profile.provider === 'bailian' || profile.provider === 'minimax'
      ? profile.provider
      : getActiveVoiceProvider(config);

    let voicePatch;
    if (provider === 'bailian') {
      const bailianPatch = { voice: profile.voiceId };
      if (applyInstruction && profile.instruction !== undefined) {
        bailianPatch.instruction = profile.instruction;
      }
      voicePatch = { provider: 'bailian', bailian: bailianPatch };
    } else {
      voicePatch = { provider: 'minimax', minimax: { voice: profile.voiceId } };
    }

    config = saveConfig(mergeConfigPatch(config, { voice: voicePatch }));
    broadcast('config', sanitizeConfigForClient(config));
    engine.log(`已切换当前音色为「${profile.name}」(${provider === 'bailian' ? '百炼' : 'MiniMax'})`);
    return sendJson(res, {
      ok: true,
      provider,
      activeVoiceId: profile.voiceId,
      profile,
      profiles,
      config: sanitizeConfigForClient(config),
    });
  }

  if (m === 'POST' && p === '/api/voice/import') {
    const { name, voiceId, provider: reqProvider, instruction = '', autoActivate = false } = await readJsonBody(req);
    const cleanId = String(voiceId || '').trim();
    if (!cleanId) return sendJson(res, { ok: false, error: '请输入音色 Voice ID' }, 400);
    const provider = reqProvider === 'bailian' || reqProvider === 'minimax'
      ? reqProvider
      : getActiveVoiceProvider(config);
    const activeModel = provider === 'bailian'
      ? (config.voice?.bailian?.model || 'qwen-audio-3.1-tts-flash')
      : (config.voice?.minimax?.model || 'speech-2.8-hd');

    const profiles = loadVoiceProfiles(config);
    let item = profiles.find((x) => x.voiceId === cleanId && x.provider === provider);
    if (!item) {
      item = {
        id: `imp_${Date.now().toString(36)}_${provider}`,
        provider,
        name: String(name || '').trim() || cleanId.slice(-18),
        preferredName: '',
        voiceId: cleanId,
        model: activeModel,
        instruction: provider === 'bailian' ? String(instruction || '').trim() : '',
        status: 'ready',
        source: 'manual_import',
        sampleFile: '',
        sampleDurationSec: 0,
        sampleSizeBytes: 0,
        clipCount: 0,
        lastError: '',
        createdAt: Date.now(),
      };
      profiles.unshift(item);
      saveVoiceProfiles(profiles);
    }
    if (autoActivate) {
      const voicePatch = provider === 'bailian'
        ? { provider: 'bailian', bailian: { voice: item.voiceId, ...(item.instruction ? { instruction: item.instruction } : {}) } }
        : { provider: 'minimax', minimax: { voice: item.voiceId } };
      config = saveConfig(mergeConfigPatch(config, { voice: voicePatch }));
      broadcast('config', sanitizeConfigForClient(config));
    }
    return sendJson(res, { ok: true, provider, profile: item, profiles, config: sanitizeConfigForClient(config) });
  }

  if (m === 'POST' && p === '/api/voice/sync') {
    const body = await readJsonBody(req).catch(() => ({}));
    const provider = body?.provider === 'bailian' || body?.provider === 'minimax'
      ? body.provider
      : getActiveVoiceProvider(config);
    const cloud = await listCloudVoices(config, provider);
    if (!cloud.ok) return sendJson(res, cloud, 400);
    const profiles = loadVoiceProfiles(config);
    let added = 0;
    const engineLabel = provider === 'bailian' ? '百炼' : 'MiniMax';
    for (const v of cloud.voices) {
      if (!profiles.some((x) => x.voiceId === v.voiceId && x.provider === provider)) {
        const tag = v.name || v.voiceId.split('-').slice(-2, -1)[0] || v.voiceId.slice(-10);
        profiles.push({
          id: `cloud_${Date.now().toString(36)}_${added}`,
          provider,
          name: v.name || `${engineLabel}云端 (${tag})`,
          preferredName: tag,
          voiceId: v.voiceId,
          model: v.model,
          instruction: provider === 'bailian' ? (config.voice?.bailian?.instruction || '') : '',
          status: 'ready',
          source: 'cloud_sync',
          sampleFile: '',
          sampleDurationSec: 0,
          sampleSizeBytes: 0,
          clipCount: 0,
          lastError: '',
          createdAt: v.createdAt || Date.now(),
        });
        added++;
      }
    }
    if (added > 0) saveVoiceProfiles(profiles);
    engine.log(`${engineLabel}云端音色同步完成：发现 ${cloud.voices.length} 个，新增 ${added} 个`);
    return sendJson(res, { ok: true, provider, totalCloud: cloud.voices.length, added, profiles });
  }

  if (m === 'DELETE' && p === '/api/voice/profiles') {
    const id = url.searchParams.get('id');
    const deleteCloud = url.searchParams.get('deleteCloud') === 'true';
    const profiles = loadVoiceProfiles(config);
    const idx = profiles.findIndex((x) => x.id === id);
    if (idx < 0) return sendJson(res, { ok: false, error: '未找到该音色' }, 404);
    const [removed] = profiles.splice(idx, 1);
    if (removed.sampleFile && !profiles.some((x) => x.sampleFile === removed.sampleFile)) {
      try { fs.unlinkSync(path.join(VOICE_SAMPLES_DIR, path.basename(removed.sampleFile))); } catch {}
    }
    if (deleteCloud && removed.voiceId) {
      await deleteCloudVoice(removed.voiceId, config, removed.provider || getActiveVoiceProvider(config));
    }
    saveVoiceProfiles(profiles);
    // 如果删除的是当前正在用的音色，平滑切回同引擎下首个可用音色
    if (removed.voiceId && removed.provider === 'minimax' && config.voice?.minimax?.voice === removed.voiceId) {
      const fallback = profiles.find((x) => x.provider === 'minimax' && x.status === 'ready' && x.voiceId);
      config = saveConfig(mergeConfigPatch(config, { voice: { minimax: { voice: fallback ? fallback.voiceId : '' } } }));
      broadcast('config', sanitizeConfigForClient(config));
    } else if (removed.voiceId && removed.provider === 'bailian' && config.voice?.bailian?.voice === removed.voiceId) {
      const fallback = profiles.find((x) => x.provider === 'bailian' && x.status === 'ready' && x.voiceId);
      config = saveConfig(mergeConfigPatch(config, { voice: { bailian: { voice: fallback ? fallback.voiceId : '' } } }));
      broadcast('config', sanitizeConfigForClient(config));
    }
    return sendJson(res, { ok: true, removed, profiles, config: sanitizeConfigForClient(config) });
  }

  // 主动搭话实时状态 & 手动预览/触发
  if (m === 'POST' && p === '/api/proactive/trigger') {
    const { dryRun = true } = await readJsonBody(req);
    const result = await engine.triggerProactiveNow({ dryRun: dryRun !== false });
    if (!result.ok) return sendJson(res, result, 400);
    return sendJson(res, result);
  }

  // 交互式应用图标定制：读取参数、获取原图/抠图、保存多尺寸 PNG+ICO 并刷新桌面快捷方式
  if (m === 'GET' && p === '/api/icon/state') {
    return sendJson(res, {
      ok: true,
      settings: loadIconSettings(),
      hasCutout: fs.existsSync(ICON_SOURCE_CUTOUT),
      hasRaw: fs.existsSync(ICON_SOURCE_RAW),
      hasCustomUpload: fs.existsSync(ICON_CUSTOM_UPLOAD),
    });
  }

  if (m === 'GET' && p === '/api/icon/source') {
    const mode = url.searchParams.get('mode') || 'cutout';
    let target = ICON_SOURCE_CUTOUT;
    if (mode === 'raw') target = ICON_SOURCE_RAW;
    else if (mode === 'custom' && fs.existsSync(ICON_CUSTOM_UPLOAD)) target = ICON_CUSTOM_UPLOAD;
    if (!fs.existsSync(target)) target = ICON_SOURCE_RAW;
    if (!fs.existsSync(target)) target = path.join(PUBLIC_DIR, 'icon.png');
    if (!fs.existsSync(target)) return sendJson(res, { ok: false, error: '图标原图不存在' }, 404);
    const buf = fs.readFileSync(target);
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Cache-Control': 'no-store',
      'Content-Length': buf.length,
    });
    res.end(buf);
    return;
  }

  if (m === 'POST' && p === '/api/icon/save') {
    const body = await readJsonBody(req, 16 * 1024 * 1024);
    const result = await applyCustomIcon({
      png512: body.png512,
      png192: body.png192,
      icoSlices: body.icoSlices,
      settings: body.settings,
      customSourceBase64: body.customSourceBase64 || '',
    });
    engine.log('已保存自定义应用图标，并同步刷新桌面快捷方式与控制台头像');
    broadcast('iconUpdated', { version: result.version, settings: result.settings });
    return sendJson(res, result);
  }

  // 历史日记
  if (m === 'GET' && p === '/api/diary/days') {
    const convKey = engine.primaryConvKey();
    return sendJson(res, { ok: true, convKey, days: listDiaryDays(convKey) });
  }

  if (m === 'GET' && p === '/api/diary/day') {
    const day = url.searchParams.get('day');
    const convKey = engine.primaryConvKey();
    return sendJson(res, { ok: true, day, entries: readDiaryDay(convKey, day) });
  }

  sendJson(res, { ok: false, error: '接口不存在' }, 404);
}

const server = http.createServer(async (req, res) => {
  try {
    const rawUrl = req.url || '/';
    const url = new URL(rawUrl, `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;

    // 透明反向代理：/s -> 长文写作台 (127.0.0.1:8083)，零缓冲流式透传
    if (pathname === '/s' || pathname.startsWith('/s/')) {
      if (!local35bStatus.mojianUp) {
        await ensureMojianSymchatRunning();
      }
      let sub = rawUrl.slice(2) || '/';
      if (!sub.startsWith('/')) sub = `/${sub}`;
      proxyToLocalService(req, res, MOJIAN_HOST, MOJIAN_PORT, sub);
      return;
    }

    if (pathname === '/manifest.webmanifest') {
      const ver = getIconVersion();
      const manifest = JSON.stringify({
        name: 'DualStudio · 双栖创作台',
        short_name: 'DualStudio',
        start_url: '/',
        display: 'standalone',
        background_color: '#f4f7f6',
        theme_color: '#146350',
        icons: [
          { src: `/icon-192.png?v=${ver}`, sizes: '192x192', type: 'image/png' },
          { src: `/icon.png?v=${ver}`, sizes: '512x512', type: 'image/png' },
        ],
      });
      res.writeHead(200, {
        'Content-Type': 'application/manifest+json; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Length': Buffer.byteLength(manifest),
      });
      res.end(manifest);
      return;
    }

    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const safePath = path.resolve(PUBLIC_DIR, rel);
    if (!safePath.startsWith(PUBLIC_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(safePath).toLowerCase();
    let buf = fs.readFileSync(safePath);
    if (rel === 'index.html') {
      const ver = getIconVersion();
      const html = buf.toString('utf8')
        .replace(/href="\/favicon\.ico(\?v=\d+)?"/g, `href="/favicon.ico?v=${ver}"`)
        .replace(/href="\/icon\.png(\?v=\d+)?"/g, `href="/icon.png?v=${ver}"`)
        .replace(/href="\/icon-192\.png(\?v=\d+)?"/g, `href="/icon-192.png?v=${ver}"`)
        .replace(/src="\/icon\.png(\?v=\d+)?"/g, `src="/icon.png?v=${ver}"`);
      buf = Buffer.from(html, 'utf8');
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Content-Length': buf.length,
    });
    res.end(buf);
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, { ok: false, error: err?.message || String(err) }, 500);
    }
  }
});

const port = Number(config.server?.port) || 3100;
const host = config.server?.host || '127.0.0.1';
server.listen(port, host, () => {
  engine.log(`DualStudio 双栖创作台已启动：http://${host}:${port}（QQ 对话 + 长文写作 /s）`);
});
