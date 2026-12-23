import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_DIR = path.resolve(__dirname, '..');
export const ROOT_DIR = path.resolve(APP_DIR, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const ROLES_DIR = path.join(DATA_DIR, 'roles');
export const DIARY_DIR = path.join(DATA_DIR, 'diary');
export const STATE_DIR = path.join(DATA_DIR, 'state');
export const BACKUP_DIR = path.join(STATE_DIR, 'backups');
export const TTS_CACHE_DIR = path.join(STATE_DIR, 'tts-cache');
export const VOICE_SAMPLES_DIR = path.join(STATE_DIR, 'voice-samples');
export const VOICE_PROFILES_FILE = path.join(STATE_DIR, 'voice-profiles.json');
export const BILLING_FILE = path.join(STATE_DIR, 'deepseek-billing.json');
export const MEMORY_HOME_DIR = DATA_DIR; // MemoryStore 会自动拼 memory-engine/memories.json
export const MEMORY_ENGINE_DIR = path.join(ROOT_DIR, 'memory-engine', 'lib');
export const ONEBOT_DIR = path.join(ROOT_DIR, 'onebot');
export const WRITER_DIR = path.resolve(process.env.DUALSTUDIO_WRITER_DIR || path.join(ROOT_DIR, 'writer'));
export const KV_CACHE_DIR = path.resolve(process.env.LLAMA_KV_CACHE_DIR || path.join(DATA_DIR, 'kv-cache'));
export const BUNDLED_FFMPEG = path.join(ROOT_DIR, 'ffmpeg', 'bin', 'ffmpeg.exe');
export const BUNDLED_FFPROBE = path.join(ROOT_DIR, 'ffmpeg', 'bin', 'ffprobe.exe');

export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
export const PROMPT_RULES_FILE = path.join(DATA_DIR, 'prompt-rules.md');

export function ensureDirs() {
  for (const dir of [DATA_DIR, ROLES_DIR, DIARY_DIR, STATE_DIR, BACKUP_DIR, TTS_CACHE_DIR, VOICE_SAMPLES_DIR, KV_CACHE_DIR, path.join(DATA_DIR, 'logs'), path.join(DATA_DIR, 'memory-engine')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function atomicWriteText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function atomicWriteJson(filePath, obj) {
  atomicWriteText(filePath, JSON.stringify(obj, null, 2) + '\n');
}

export function createBackup(label, filePath) {
  if (!fs.existsSync(filePath)) return null;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const ext = path.extname(filePath) || '.txt';
  const name = `${label}_${stamp}${ext}`;
  const target = path.join(BACKUP_DIR, name);
  fs.copyFileSync(filePath, target);
  // 同一标签保留最近 20 份
  const same = fs.readdirSync(BACKUP_DIR)
    .filter((f) => f.startsWith(`${label}_`))
    .sort()
    .reverse();
  for (const old of same.slice(20)) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch {}
  }
  return name;
}

export function listBackups(label) {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR)
    .filter((f) => !label || f.startsWith(`${label}_`))
    .map((name) => {
      const st = fs.statSync(path.join(BACKUP_DIR, name));
      return { name, size: st.size, mtime: st.mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 20);
}

export function readBackupContent(name) {
  const safe = path.basename(String(name || ''));
  if (!safe || safe.includes('..')) throw new Error('无效的备份文件名');
  const full = path.join(BACKUP_DIR, safe);
  if (!fs.existsSync(full)) throw new Error('备份文件不存在');
  return fs.readFileSync(full, 'utf8');
}

export function getDefaultMinimaxConfig() {
  return {
    apiKey: '',
    groupId: '',
    baseUrl: 'https://api.minimaxi.com',
    model: 'speech-2.8-hd',
    voice: '',
    speed: 1.0,
    pitch: 0,
    vol: 1.0,
    emotion: '',
    languageBoost: 'Chinese',
    needNoiseReduction: true,
    needVolumeNormalization: true,
    sampleRate: 32000,
    format: 'wav',
  };
}

export function normalizeVoiceConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  if (!cfg.voice || typeof cfg.voice !== 'object') cfg.voice = {};
  if (!cfg.voice.provider) cfg.voice.provider = 'bailian';
  cfg.voice.minimax = { ...getDefaultMinimaxConfig(), ...(cfg.voice.minimax || {}) };
  if (!cfg.voice.bailian || typeof cfg.voice.bailian !== 'object') {
    cfg.voice.bailian = {
      apiKey: '',
      baseUrl: 'https://dashscope.aliyuncs.com',
      model: 'qwen-audio-3.1-tts-flash',
      voice: '',
      format: 'wav',
      sampleRate: 24000,
      instruction: '',
    };
  }
  return cfg;
}

export function getDefaultDeepseekConfig() {
  return {
    apiKey: '',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    ctxLimit: 131072,
    maxTokens: 420,
    enableThinking: false,
    reasoningEffort: 'none', // none | low | high | max
    visionEnabled: true,
    temperature: 0.74,
  };
}

export function normalizeLlmConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  if (!cfg.llm || typeof cfg.llm !== 'object') cfg.llm = {};
  cfg.llm.provider = cfg.llm.provider === 'deepseek' ? 'deepseek' : 'local';
  cfg.llm.deepseek = { ...getDefaultDeepseekConfig(), ...(cfg.llm.deepseek || {}) };
  const ds = cfg.llm.deepseek;
  if (!['none', 'low', 'high', 'max'].includes(ds.reasoningEffort)) {
    ds.reasoningEffort = ds.enableThinking ? 'high' : 'none';
  }
  ds.enableThinking = ds.reasoningEffort !== 'none';
  if (typeof ds.visionEnabled !== 'boolean') ds.visionEnabled = true;
  if (!cfg.local35b || typeof cfg.local35b !== 'object') cfg.local35b = {};
  if (typeof cfg.local35b.autoUnloadOnWindowClose !== 'boolean') {
    cfg.local35b.autoUnloadOnWindowClose = true;
  }
  return cfg;
}

export function bootstrapExampleFiles() {
  ensureDirs();
  const pairs = [
    [path.join(DATA_DIR, 'config.example.json'), CONFIG_FILE],
    [path.join(DATA_DIR, 'prompt-rules.example.md'), PROMPT_RULES_FILE],
    [path.join(ROLES_DIR, 'default.example.md'), path.join(ROLES_DIR, 'default.md')],
  ];
  for (const [src, dst] of pairs) {
    if (!fs.existsSync(dst) && fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
    }
  }
}

export function loadConfig() {
  bootstrapExampleFiles();
  const raw = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '');
  return normalizeLlmConfig(normalizeVoiceConfig(JSON.parse(raw)));
}

export function saveConfig(nextCfg) {
  createBackup('config', CONFIG_FILE);
  atomicWriteJson(CONFIG_FILE, nextCfg);
  return nextCfg;
}

export function maskSecret(s) {
  const str = String(s || '');
  if (!str) return '';
  if (str.length <= 8) return '****';
  return `${str.slice(0, 4)}••••${str.slice(-4)}`;
}

export function sanitizeConfigForClient(cfg) {
  const copy = normalizeLlmConfig(normalizeVoiceConfig(structuredClone(cfg)));
  if (copy.qq?.accessToken) copy.qq.accessTokenMasked = maskSecret(copy.qq.accessToken);
  if (copy.voice?.bailian?.apiKey) copy.voice.bailian.apiKeyMasked = maskSecret(copy.voice.bailian.apiKey);
  if (copy.voice?.minimax?.apiKey) copy.voice.minimax.apiKeyMasked = maskSecret(copy.voice.minimax.apiKey);
  if (copy.llm?.apiKey) copy.llm.apiKeyMasked = maskSecret(copy.llm.apiKey);
  if (copy.llm?.deepseek?.apiKey) copy.llm.deepseek.apiKeyMasked = maskSecret(copy.llm.deepseek.apiKey);
  // 隐藏明文密钥，只有用户输入新值时才覆盖
  if (copy.qq) copy.qq.accessToken = '';
  if (copy.voice?.bailian) copy.voice.bailian.apiKey = '';
  if (copy.voice?.minimax) copy.voice.minimax.apiKey = '';
  if (copy.llm) copy.llm.apiKey = '';
  if (copy.llm?.deepseek) copy.llm.deepseek.apiKey = '';
  return copy;
}

export function mergeConfigPatch(current, patch) {
  const next = normalizeLlmConfig(normalizeVoiceConfig(structuredClone(current)));
  const deepMerge = (dst, src) => {
    for (const [k, v] of Object.entries(src || {})) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (!dst[k] || typeof dst[k] !== 'object' || Array.isArray(dst[k])) dst[k] = {};
        deepMerge(dst[k], v);
      } else {
        dst[k] = v;
      }
    }
  };
  deepMerge(next, patch);
  // 空字符串不覆盖已有密钥，防止前端脱敏提交抹掉密钥
  if (!patch?.qq?.accessToken) next.qq.accessToken = current.qq?.accessToken ?? '';
  if (!patch?.voice?.bailian?.apiKey && patch?.voice?.bailian?.apiKey !== '__CLEAR__') {
    next.voice.bailian.apiKey = current.voice?.bailian?.apiKey ?? '';
  } else if (patch?.voice?.bailian?.apiKey === '__CLEAR__') {
    next.voice.bailian.apiKey = '';
  }
  if (!patch?.voice?.minimax?.apiKey && patch?.voice?.minimax?.apiKey !== '__CLEAR__') {
    next.voice.minimax.apiKey = current.voice?.minimax?.apiKey ?? '';
  } else if (patch?.voice?.minimax?.apiKey === '__CLEAR__') {
    next.voice.minimax.apiKey = '';
  }
  if (!patch?.llm?.apiKey && patch?.llm?.apiKey !== '__CLEAR__') {
    next.llm.apiKey = current.llm?.apiKey ?? '';
  } else if (patch?.llm?.apiKey === '__CLEAR__') {
    next.llm.apiKey = '';
  }
  if (!patch?.llm?.deepseek?.apiKey && patch?.llm?.deepseek?.apiKey !== '__CLEAR__') {
    next.llm.deepseek.apiKey = current.llm?.deepseek?.apiKey ?? '';
  } else if (patch?.llm?.deepseek?.apiKey === '__CLEAR__') {
    next.llm.deepseek.apiKey = '';
  }
  return normalizeLlmConfig(normalizeVoiceConfig(next));
}

export function loadPromptRules() {
  if (!fs.existsSync(PROMPT_RULES_FILE)) return '';
  return fs.readFileSync(PROMPT_RULES_FILE, 'utf8');
}

export function savePromptRules(text) {
  createBackup('prompt-rules', PROMPT_RULES_FILE);
  atomicWriteText(PROMPT_RULES_FILE, String(text ?? ''));
}

export function listRoles() {
  ensureDirs();
  return fs.readdirSync(ROLES_DIR)
    .filter((f) => f.endsWith('.md') && !f.toLowerCase().endsWith('.example.md') && f.toLowerCase() !== 'readme.md')
    .map((f) => {
      const full = path.join(ROLES_DIR, f);
      const text = fs.readFileSync(full, 'utf8');
      const st = fs.statSync(full);
      return {
        name: f.replace(/\.md$/i, ''),
        file: f,
        chars: text.length,
        estTokens: estimateTokens(text),
        mtime: st.mtimeMs,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

export function sanitizeRoleName(name) {
  const clean = String(name || '').trim().replace(/[\\/:*?"<>|]/g, '');
  if (!clean || clean === '.' || clean === '..') throw new Error('角色名不合法');
  return clean;
}

export function readRole(name) {
  const safe = sanitizeRoleName(name);
  const full = path.join(ROLES_DIR, `${safe}.md`);
  if (!fs.existsSync(full)) return '';
  return fs.readFileSync(full, 'utf8');
}

export function saveRole(name, content) {
  const safe = sanitizeRoleName(name);
  const full = path.join(ROLES_DIR, `${safe}.md`);
  createBackup(`role_${safe}`, full);
  atomicWriteText(full, String(content ?? ''));
  return { name: safe, chars: String(content ?? '').length, estTokens: estimateTokens(content) };
}

/** 粗略估算中英混合 token 数（中文约 0.65~0.75 tok/字，英文约 0.3 tok/字符） */
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
  }
  const other = s.length - cjk;
  return Math.ceil(cjk * 0.72 + other * 0.32);
}

export function resolveFfmpegExe(cfg) {
  const candidates = [
    cfg?.voice?.ffmpegPath,
    BUNDLED_FFMPEG,
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return 'ffmpeg';
}

export function resolveFfprobeExe(cfg) {
  const ffmpegExe = resolveFfmpegExe(cfg);
  const sibling = ffmpegExe && ffmpegExe !== 'ffmpeg'
    ? path.join(path.dirname(ffmpegExe), 'ffprobe.exe')
    : '';
  const candidates = [sibling, BUNDLED_FFPROBE].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return 'ffprobe';
}

export function inferVoiceProfileProvider(p) {
  if (p?.provider === 'minimax' || p?.provider === 'bailian') return p.provider;
  const vid = String(p?.voiceId || '').trim();
  const mdl = String(p?.model || '').trim();
  if (!vid) return '';
  if (/^(qwen-|cosyvoice)/i.test(vid) || /^(qwen-|cosyvoice)/i.test(mdl)) return 'bailian';
  if (/^speech-/i.test(mdl)) return 'minimax';
  return 'bailian';
}

export function loadVoiceProfiles(cfg = null) {
  ensureDirs();
  let profiles = [];
  if (fs.existsSync(VOICE_PROFILES_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(VOICE_PROFILES_FILE, 'utf8'));
      if (Array.isArray(raw)) profiles = raw;
    } catch {}
  }

  let dirty = false;
  for (const p of profiles) {
    const inferred = inferVoiceProfileProvider(p);
    if (p.provider !== inferred) {
      p.provider = inferred;
      dirty = true;
    }
  }

  const activeBailianVoice = String(cfg?.voice?.bailian?.voice || '').trim();
  const activeBailianModel = String(cfg?.voice?.bailian?.model || 'qwen-audio-3.1-tts-flash').trim();
  if (activeBailianVoice && !profiles.some((p) => p.voiceId === activeBailianVoice && p.provider === 'bailian')) {
    const shortTag = activeBailianVoice.split('-').slice(-2, -1)[0] || 'default';
    profiles.push({
      id: `existing_${shortTag}`,
      provider: 'bailian',
      name: `百炼原版音色 (${shortTag})`,
      preferredName: shortTag,
      voiceId: activeBailianVoice,
      model: activeBailianModel,
      instruction: String(cfg?.voice?.bailian?.instruction || ''),
      status: 'ready',
      source: 'existing',
      sampleFile: '',
      sampleDurationSec: 0,
      sampleSizeBytes: 0,
      clipCount: 0,
      lastError: '',
      createdAt: Date.now(),
    });
    dirty = true;
  }

  const activeMinimaxVoice = String(cfg?.voice?.minimax?.voice || '').trim();
  const activeMinimaxModel = String(cfg?.voice?.minimax?.model || 'speech-2.8-hd').trim();
  if (activeMinimaxVoice && !profiles.some((p) => p.voiceId === activeMinimaxVoice && p.provider === 'minimax')) {
    profiles.unshift({
      id: `mm_existing_${activeMinimaxVoice.slice(-10).replace(/[^a-zA-Z0-9_]/g, '') || 'voice'}`,
      provider: 'minimax',
      name: `MiniMax 音色 (${activeMinimaxVoice.slice(0, 18)})`,
      preferredName: activeMinimaxVoice,
      voiceId: activeMinimaxVoice,
      model: activeMinimaxModel,
      instruction: '',
      status: 'ready',
      source: 'existing',
      sampleFile: '',
      sampleDurationSec: 0,
      sampleSizeBytes: 0,
      clipCount: 0,
      lastError: '',
      createdAt: Date.now(),
    });
    dirty = true;
  }

  if (dirty) saveVoiceProfiles(profiles);
  return profiles;
}

export function saveVoiceProfiles(profiles) {
  ensureDirs();
  atomicWriteJson(VOICE_PROFILES_FILE, Array.isArray(profiles) ? profiles : []);
  return profiles;
}

export function localDayKey(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function localClock(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
