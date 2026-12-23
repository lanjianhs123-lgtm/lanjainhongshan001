import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { TTS_CACHE_DIR, VOICE_SAMPLES_DIR, resolveFfmpegExe, resolveFfprobeExe } from './config.mjs';

const BAILIAN_TTS_PATH = '/api/v1/services/audio/tts/SpeechSynthesizer';
const BAILIAN_CUSTOM_PATH = '/api/v1/services/audio/tts/customization';
const MINIMAX_UPLOAD_PATH = '/v1/files/upload';
const MINIMAX_CLONE_PATH = '/v1/voice_clone';
const MINIMAX_TTS_PATH = '/v1/t2a_v2';
const MINIMAX_LIST_PATH = '/v1/get_voice';
const MINIMAX_DELETE_PATH = '/v1/delete_voice';
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu;

export const MINIMAX_PRESET_VOICES = [
  { voiceId: 'female-shaonv', name: '官方少女音色 (female-shaonv)', note: '清脆活泼，零克隆费可先试听' },
  { voiceId: 'female-tianmei', name: '官方甜美音色 (female-tianmei)', note: '温柔软甜，零克隆费可先试听' },
];

export function getActiveVoiceProvider(cfg) {
  const p = String(cfg?.voice?.provider || 'minimax').trim().toLowerCase();
  return p === 'bailian' ? 'bailian' : 'minimax';
}

export function normalizeSpeechText(text, maxChars = 60) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n');
  s = s.replace(/```[\s\S]*?```/g, ' ');
  s = s.replace(/`([^`]*)`/g, '$1');
  s = s.replace(/https?:\/\/\S+/gi, ' ');
  s = s.replace(/[*_~#>|[\]]+/g, ' ');
  s = s.replace(EMOJI_RE, ' ');
  s = s.replace(/\n+/g, '。').replace(/[ \t]+/g, ' ').trim();
  const before = s;
  s = s.replace(/[，,、；;：:\s]*(?:你|您|能不能|能|可以)?听(?:得|到)?(?:见|到)?(?:我)?(?:说话|说)?(?:了)?(?:没有|没|吗|嘛|么)[^，。！？!?、；;]{0,8}[？?！!。…～~\s]*$/u, '').trim();
  if (!s) s = before;
  if (maxChars > 0 && [...s].length > maxChars) {
    s = [...s].slice(0, maxChars).join('').replace(/[，、；：\s]+$/, '');
  }
  return s;
}

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function runProc(exe, args, timeoutMs = 45000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const p = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      try { p.kill(); } catch {}
      resolve({ ok: false, code: -1, stdout, stderr: `${stderr}\n执行超时` });
    }, timeoutMs);
    p.stdout?.on('data', (d) => { if (stdout.length < 16000) stdout += d.toString('utf8'); });
    p.stderr?.on('data', (d) => { if (stderr.length < 16000) stderr += d.toString('utf8'); });
    p.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: err?.message || String(err) });
    });
    p.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code: code ?? -1, stdout, stderr });
    });
  });
}

function runFfmpegTempo(ffmpegExe, inputPath, outputPath, tempoFactor) {
  return new Promise((resolve) => {
    const args = ['-y', '-i', inputPath, '-filter:a', `atempo=${tempoFactor}`, outputPath];
    const p = spawn(ffmpegExe, args, { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      try { p.kill(); } catch {}
      resolve(false);
    }, 20000);
    p.on('error', () => { clearTimeout(timer); resolve(false); });
    p.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 200);
    });
  });
}

async function transcodeToWav(ffmpegExe, inputPath, outputPath, sampleRate = 24000) {
  const res = await runProc(ffmpegExe, [
    '-y',
    '-i', inputPath,
    '-vn',
    '-ac', '1',
    '-ar', String(sampleRate),
    '-c:a', 'pcm_s16le',
    outputPath,
  ], 25000);
  return res.ok && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 200;
}

function isWavBuffer(buf) {
  return Boolean(
    buf &&
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  );
}

async function probeAudioDuration(filePath, cfg) {
  const ffprobe = resolveFfprobeExe(cfg);
  const res = await runProc(ffprobe, [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    filePath,
  ], 10000);
  if (res.ok) {
    const sec = Number.parseFloat(String(res.stdout || '').trim());
    if (Number.isFinite(sec) && sec > 0) return Number(sec.toFixed(2));
  }
  // 兜底：24kHz 16bit 单声道 PCM WAV 字节估算
  try {
    const sz = fs.statSync(filePath).size;
    if (sz > 44) return Number(((sz - 44) / (24000 * 2)).toFixed(2));
  } catch {}
  return 0;
}

export function sanitizePreferredName(name) {
  const ascii = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 14);
  if (ascii.length >= 2 && /^[a-z]/.test(ascii)) return ascii;
  const suffix = crypto.randomBytes(3).toString('hex');
  return `v_${ascii ? ascii.slice(0, 6) + '_' : ''}${suffix}`.slice(0, 16);
}

/**
 * 生成符合 MiniMax voice_clone 规则的唯一 voice_id：
 * 长度 8–256，必须以英文字母开头，仅含字母/数字/下划线/连字符，且不能以 - 或 _ 结尾
 */
export function buildMinimaxVoiceId(name) {
  const ascii = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+/, '')
    .replace(/_+$/, '')
    .slice(0, 14);
  const ts = Date.now().toString(36);
  const rand = crypto.randomBytes(2).toString('hex');
  const raw = ascii ? `voice_${ascii}_${ts}${rand}` : `voice_${ts}${rand}`;
  return raw.replace(/[-_]+$/, '0').slice(0, 48);
}

function buildMinimaxUrl(mm, apiPath) {
  const base = String(mm?.baseUrl || 'https://api.minimaxi.com')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1$/i, '');
  const groupId = String(mm?.groupId || '').trim();
  const sep = apiPath.includes('?') ? '&' : '?';
  return groupId ? `${base}${apiPath}${sep}GroupId=${encodeURIComponent(groupId)}` : `${base}${apiPath}`;
}

function formatMinimaxError(status, body, fallback = 'MiniMax 请求失败') {
  const baseResp = body?.base_resp || {};
  const code = Number(baseResp.status_code ?? body?.error?.code ?? 0);
  const rawMsg = String(baseResp.status_msg || body?.error?.message || body?.message || `HTTP ${status}`).trim();

  if (code === 1004 || status === 401 || /not authorized|invalid api key|token mismatch|unauthorized/i.test(rawMsg)) {
    return 'MiniMax API Key 无效或未授权（1004），请检查海螺开放平台密钥（如需 GroupId 请一并填写）';
  }
  if (code === 1008 || /insufficient balance|balance/i.test(rawMsg)) {
    return 'MiniMax 账户余额不足（1008），请前往海螺开放平台 (platform.minimaxi.com) 充值后重试';
  }
  if (code === 1002 || status === 429 || /rate limit|too many/i.test(rawMsg)) {
    return 'MiniMax 请求过于频繁触发限流（1002），请稍等几秒再试';
  }
  if (code === 2037 || /duration|too short|too long/i.test(rawMsg)) {
    return `参考语音块时长不符合 MiniMax 要求（需 10 秒–5 分钟清晰人声）：${rawMsg}`;
  }
  if (code === 2038 || /real.?name|verify|authentication/i.test(rawMsg)) {
    return 'MiniMax 账号尚未完成实名认证（2038），完成实名后即可使用声音复刻';
  }
  if (code === 2013) {
    return `${fallback}：参数校验未通过（2013）${rawMsg ? ` - ${rawMsg}` : ''}`;
  }
  if (code === 1042 || /duplicate|already exists/i.test(rawMsg)) {
    return `MiniMax 音色 ID 已存在或冲突（${code || status}）：${rawMsg}`;
  }
  return `${fallback}：${code ? `[${code}] ` : ''}${rawMsg}`;
}

function formatBailianError(status, body, fallback = '百炼请求失败') {
  const code = String(body?.code || body?.error?.code || '').trim();
  const rawMsg = String(body?.message || body?.error?.message || `HTTP ${status}`).trim();
  if (code === 'Arrearage' || /overdue|arrearage|good standing/i.test(rawMsg)) {
    return '百炼账户当前欠费停服（Arrearage），请前往阿里云百炼充值、更换可用 API Key，或切换为 MiniMax 引擎';
  }
  if (status === 401 || /InvalidApiKey|Unauthorized|authentication/i.test(code + ' ' + rawMsg)) {
    return '百炼 API Key 无效或无权限，请在下方接口配置中检查并更新 API Key';
  }
  if (/Audio|duration|format|sample/i.test(rawMsg)) {
    return `参考语音块不符合要求：${rawMsg}（建议使用 5–20 秒清晰人声）`;
  }
  return `${fallback}：${code ? `[${code}] ` : ''}${rawMsg}`;
}

/**
 * 将用户拖入的 1 个或多个语音块（任意常见音视频格式）通过随包 ffmpeg
 * 规范化拼接为 24kHz 单声道 16-bit PCM WAV（MiniMax 支持至 180s / 18MB，百炼支持至 58s / 9.8MB）
 */
export async function prepareVoiceSamples(clips, cfg) {
  if (!Array.isArray(clips) || !clips.length) {
    return { ok: false, error: '请先拖入或录制至少一个语音块' };
  }
  if (clips.length > 8) {
    return { ok: false, error: '单次最多合并 8 个语音块，请精简后重试' };
  }

  const provider = getActiveVoiceProvider(cfg);
  const maxDurationSec = provider === 'minimax' ? 180 : 58;
  const maxFinalBytes = provider === 'minimax' ? 18 * 1024 * 1024 : 9.8 * 1024 * 1024;

  fs.mkdirSync(VOICE_SAMPLES_DIR, { recursive: true });
  const ffmpegExe = resolveFfmpegExe(cfg);
  const sampleId = `vc_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const tempFiles = [];

  try {
    let totalBytes = 0;
    const normPaths = [];

    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i] || {};
      const b64 = String(clip.base64 || '').replace(/^data:[^;]+;base64,/, '').trim();
      if (!b64) return { ok: false, error: `第 ${i + 1} 个语音块数据为空` };
      const buf = Buffer.from(b64, 'base64');
      totalBytes += buf.length;
      if (buf.length < 512) return { ok: false, error: `语音块「${clip.fileName || i + 1}」文件过小或已损坏` };
      if (totalBytes > 24 * 1024 * 1024) return { ok: false, error: '语音块总大小超过 24MB，请裁剪后再上传' };

      const rawExt = path.extname(String(clip.fileName || '')).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 8) || '.audio';
      const inPath = path.join(VOICE_SAMPLES_DIR, `tmp_in_${sampleId}_${i}${rawExt}`);
      fs.writeFileSync(inPath, buf);
      tempFiles.push(inPath);

      const outSingle = path.join(VOICE_SAMPLES_DIR, `tmp_norm_${sampleId}_${i}.wav`);
      const conv = await runProc(ffmpegExe, [
        '-y',
        '-i', inPath,
        '-vn',
        '-ac', '1',
        '-ar', '24000',
        '-c:a', 'pcm_s16le',
        '-t', String(maxDurationSec),
        outSingle,
      ], 40000);
      if (!conv.ok || !fs.existsSync(outSingle) || fs.statSync(outSingle).size < 2000) {
        return { ok: false, error: `无法解析语音块「${clip.fileName || `片段 ${i + 1}`}」，请确认是有效音频文件` };
      }
      tempFiles.push(outSingle);
      normPaths.push(outSingle);
    }

    const finalName = `${sampleId}.wav`;
    const finalPath = path.join(VOICE_SAMPLES_DIR, finalName);

    if (normPaths.length === 1) {
      fs.copyFileSync(normPaths[0], finalPath);
    } else {
      // 多语音块之间插入 0.35s 干净静音拼接，自动截断至引擎允许时长
      const silencePath = path.join(VOICE_SAMPLES_DIR, `tmp_sil_${sampleId}.wav`);
      const silRes = await runProc(ffmpegExe, [
        '-y', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono',
        '-t', '0.35', '-c:a', 'pcm_s16le', silencePath,
      ], 10000);
      if (silRes.ok) tempFiles.push(silencePath);

      const concatListPath = path.join(VOICE_SAMPLES_DIR, `tmp_list_${sampleId}.txt`);
      const listLines = [];
      for (let i = 0; i < normPaths.length; i++) {
        listLines.push(`file '${normPaths[i].replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
        if (i < normPaths.length - 1 && silRes.ok) {
          listLines.push(`file '${silencePath.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
        }
      }
      fs.writeFileSync(concatListPath, listLines.join('\n'), 'utf8');
      tempFiles.push(concatListPath);

      const merged = await runProc(ffmpegExe, [
        '-y', '-f', 'concat', '-safe', '0', '-i', concatListPath,
        '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', '-t', String(maxDurationSec),
        finalPath,
      ], 45000);
      if (!merged.ok || !fs.existsSync(finalPath) || fs.statSync(finalPath).size < 2000) {
        return { ok: false, error: '多语音块拼接失败，请尝试减少片段数量或检查格式' };
      }
    }

    const durationSec = await probeAudioDuration(finalPath, cfg);
    const sizeBytes = fs.statSync(finalPath).size;
    if (durationSec < 1.0) {
      try { fs.unlinkSync(finalPath); } catch {}
      return { ok: false, error: `语音块有效时长过短（${durationSec}s），建议提供 10–30 秒清晰人声` };
    }
    if (sizeBytes > maxFinalBytes) {
      try { fs.unlinkSync(finalPath); } catch {}
      return { ok: false, error: `规范化后音频超过体积限制，请缩短音频长度至 ${maxDurationSec} 秒以内` };
    }

    let shortWarning = '';
    if (provider === 'minimax' && durationSec < 10.0) {
      shortWarning = `当前音频仅 ${durationSec}s，MiniMax 声音复刻要求至少 10 秒，建议多拖入几段合并后再装载`;
    } else if (provider === 'bailian' && durationSec < 3.0) {
      shortWarning = '语音块不足 3 秒，复刻相似度可能偏低，建议 5–20 秒清晰朗读';
    }

    return {
      ok: true,
      sampleId,
      fileName: finalName,
      filePath: finalPath,
      durationSec,
      sizeBytes,
      clipCount: clips.length,
      shortWarning,
    };
  } finally {
    for (const f of tempFiles) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
}

// ── MiniMax 海螺开放平台实现 ─────────────────────────────────────────────────

/** 上传参考 WAV 并调用 MiniMax /v1/voice_clone 复刻专属音色，随后自动试听激活（防 7 天清理） */
export async function enrollMinimaxVoice({ samplePath, preferredName, cfg }) {
  const mm = cfg?.voice?.minimax || {};
  if (!mm.apiKey) return { ok: false, error: '未配置 MiniMax API Key，请先在下方填写海螺开放平台密钥' };
  if (!samplePath || !fs.existsSync(samplePath)) return { ok: false, error: '本地参考语音块文件不存在' };

  const durationSec = await probeAudioDuration(samplePath, cfg);
  if (durationSec > 0 && durationSec < 10.0) {
    return {
      ok: false,
      error: `MiniMax 声音复刻要求参考语音至少 10 秒（当前 ${durationSec}s），请再拖入几段语音块合并后上传`,
    };
  }

  const targetModel = String(mm.model || 'speech-2.8-hd').trim();
  const voiceId = buildMinimaxVoiceId(preferredName);
  const started = Date.now();

  // 1. 上传音频文件获取 file_id
  const wavBuf = fs.readFileSync(samplePath);
  const form = new FormData();
  form.append('purpose', 'voice_clone');
  form.append('file', new Blob([wavBuf], { type: 'audio/wav' }), path.basename(samplePath));

  let upRes;
  try {
    upRes = await fetch(buildMinimaxUrl(mm, MINIMAX_UPLOAD_PATH), {
      method: 'POST',
      headers: { Authorization: `Bearer ${mm.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(45000),
    });
  } catch (err) {
    return { ok: false, error: `上传语音块到 MiniMax 失败：${err?.message || err}` };
  }

  const upBody = await upRes.json().catch(() => null);
  const upCode = Number(upBody?.base_resp?.status_code ?? 0);
  if (!upRes.ok || (upBody?.base_resp && upCode !== 0)) {
    return {
      ok: false,
      code: String(upCode || upRes.status),
      error: formatMinimaxError(upRes.status, upBody, '上传参考语音失败'),
    };
  }

  const rawFileId = upBody?.file?.file_id;
  if (rawFileId === undefined || rawFileId === null || rawFileId === '') {
    return {
      ok: false,
      error: `MiniMax 上传成功但未返回 file_id：${JSON.stringify(upBody || {}).slice(0, 180)}`,
    };
  }
  const fileId = typeof rawFileId === 'string' && /^\d+$/.test(rawFileId) && Number.isSafeInteger(Number(rawFileId))
    ? Number(rawFileId)
    : rawFileId;

  // 2. 调用 /v1/voice_clone 复刻音色
  let cloneRes;
  try {
    cloneRes = await fetch(buildMinimaxUrl(mm, MINIMAX_CLONE_PATH), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mm.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        file_id: fileId,
        voice_id: voiceId,
        model: targetModel,
        text: '你好，欢迎使用自定义音色。',
        need_noise_reduction: mm.needNoiseReduction !== false,
        need_volume_normalization: mm.needVolumeNormalization !== false,
        aigc_watermark: false,
      }),
      signal: AbortSignal.timeout(60000),
    });
  } catch (err) {
    return { ok: false, error: `调用 MiniMax 声音复刻接口失败：${err?.message || err}` };
  }

  const cloneBody = await cloneRes.json().catch(() => null);
  const cloneCode = Number(cloneBody?.base_resp?.status_code ?? 0);
  if (!cloneRes.ok || (cloneBody?.base_resp && cloneCode !== 0)) {
    return {
      ok: false,
      code: String(cloneCode || cloneRes.status),
      error: formatMinimaxError(cloneRes.status, cloneBody, 'MiniMax 声音复刻失败'),
    };
  }

  // 3. 立即做一次短句合成，满足 MiniMax「7 天内需至少调用一次 T2A」的保留要求并生成首条试听音频
  let previewFile = '';
  let activationWarning = '';
  try {
    const act = await synthesizeMinimaxVoice('你好，欢迎使用自定义音色。', cfg, {
      voiceId,
      model: targetModel,
      force: true,
    });
    if (act.ok) {
      previewFile = act.fileName;
    } else {
      activationWarning = `音色已创建，但自动首声激活未完成（${act.error}），请在 7 天内点击「合成并试听」完成保留`;
    }
  } catch (err) {
    activationWarning = `音色已创建，但自动首声激活异常（${err?.message || err}），请在 7 天内点击「合成并试听」`;
  }

  return {
    ok: true,
    provider: 'minimax',
    voiceId,
    preferredName: voiceId,
    model: targetModel,
    fileId: String(fileId),
    previewFile,
    activationWarning,
    ms: Date.now() - started,
  };
}

/** 查询 MiniMax 账号下已复刻/生成的云端音色 */
export async function listMinimaxVoices(cfg) {
  const mm = cfg?.voice?.minimax || {};
  if (!mm.apiKey) return { ok: false, error: '未配置 MiniMax API Key' };

  const requestType = async (voiceType) => {
    const res = await fetch(buildMinimaxUrl(mm, MINIMAX_LIST_PATH), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mm.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ voice_type: voiceType }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => null);
    const code = Number(body?.base_resp?.status_code ?? 0);
    if (!res.ok || (body?.base_resp && code !== 0)) {
      return { ok: false, status: res.status, body, code };
    }
    return { ok: true, body };
  };

  let resp;
  try {
    resp = await requestType('voice_cloning');
    if (!resp.ok && resp.code === 2013) {
      resp = await requestType('all');
    }
  } catch (err) {
    return { ok: false, error: `查询 MiniMax 云端音色失败：${err?.message || err}` };
  }

  if (!resp.ok) {
    return {
      ok: false,
      code: String(resp.code || resp.status),
      error: formatMinimaxError(resp.status, resp.body, '同步 MiniMax 云端音色失败'),
    };
  }

  const rawCloned = Array.isArray(resp.body?.voice_cloning) ? resp.body.voice_cloning : [];
  const rawGen = Array.isArray(resp.body?.voice_generation) ? resp.body.voice_generation : [];
  const merged = [...rawCloned, ...rawGen];
  const defaultModel = String(mm.model || 'speech-2.8-hd').trim();

  const voices = merged.map((v) => ({
    provider: 'minimax',
    voiceId: String(v.voice_id || v.id || '').trim(),
    name: String(v.voice_name || v.name || '').trim(),
    model: defaultModel,
    createdAt: v.created_time ? Date.parse(v.created_time) || Date.now() : Date.now(),
  })).filter((v) => v.voiceId);

  return { ok: true, voices };
}

/** 删除 MiniMax 云端复刻音色 */
export async function deleteMinimaxVoice(voiceId, cfg) {
  const mm = cfg?.voice?.minimax || {};
  if (!mm.apiKey || !voiceId) return { ok: false, error: '缺少 MiniMax 密钥或音色 ID' };
  try {
    const res = await fetch(buildMinimaxUrl(mm, MINIMAX_DELETE_PATH), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mm.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        voice_type: 'voice_cloning',
        voice_id: voiceId,
      }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => null);
    const code = Number(body?.base_resp?.status_code ?? 0);
    if (!res.ok || (body?.base_resp && code !== 0)) {
      return { ok: false, error: formatMinimaxError(res.status, body, 'MiniMax 云端删除失败') };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `MiniMax 云端删除失败：${err?.message || err}` };
  }
}

async function callMinimaxT2a(mm, payload) {
  const res = await fetch(buildMinimaxUrl(mm, MINIMAX_TTS_PATH), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${mm.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => null);
  const code = Number(body?.base_resp?.status_code ?? 0);
  return { res, body, code };
}

export async function synthesizeMinimaxVoice(text, cfg, overrides = {}) {
  const voiceCfg = cfg.voice || {};
  if (voiceCfg.enabled === false && !overrides.force) return { ok: false, error: '语音功能已关闭' };
  const mm = voiceCfg.minimax || {};

  const voiceId = String(overrides.voiceId || mm.voice || '').trim();
  const model = String(overrides.model || mm.model || 'speech-2.8-hd').trim();
  const speed = clampNum(overrides.speed ?? mm.speed, 0.5, 2.0, 1.0);
  const pitch = Math.round(clampNum(overrides.pitch ?? mm.pitch, -12, 12, 0));
  const vol = clampNum(overrides.vol ?? mm.vol, 0.1, 10.0, 1.0);
  const emotion = overrides.emotion !== undefined
    ? String(overrides.emotion || '').trim()
    : String(mm.emotion || '').trim();
  const languageBoost = String(overrides.languageBoost || mm.languageBoost || 'Chinese').trim();
  const sampleRate = Number(mm.sampleRate) || 32000;
  const maxChars = Number(overrides.maxChars ?? voiceCfg.maxChars) || 60;

  if (!mm.apiKey) return { ok: false, error: '未配置 MiniMax API Key，请前往语音页面填写海螺开放平台密钥' };
  if (!voiceId) return { ok: false, error: '尚未选择 MiniMax 音色，请在音色库点击「装载到 MiniMax」或选用官方音色' };

  const clean = normalizeSpeechText(text, maxChars);
  if (!clean) return { ok: false, error: '语音文字为空' };

  const cacheKey = crypto.createHash('sha1')
    .update(['minimax', model, voiceId, speed.toFixed(2), String(pitch), vol.toFixed(2), emotion, languageBoost, String(sampleRate), clean].join('\0'))
    .digest('hex')
    .slice(0, 20);

  fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });
  const finalFile = `tts_mm_${cacheKey}.wav`;
  const finalPath = path.join(TTS_CACHE_DIR, finalFile);
  if (fs.existsSync(finalPath) && fs.statSync(finalPath).size > 200) {
    return { ok: true, provider: 'minimax', fileName: finalFile, filePath: finalPath, text: clean, voiceId, cached: true };
  }

  const voiceSetting = {
    voice_id: voiceId,
    speed: Number(speed.toFixed(2)),
    vol: Number(vol.toFixed(2)),
    pitch,
  };
  if (emotion && emotion !== 'auto') {
    voiceSetting.emotion = emotion;
  }

  const buildPayload = (fmt) => {
    const audioSetting = fmt === 'mp3'
      ? { sample_rate: sampleRate, bitrate: 128000, format: 'mp3', channel: 1 }
      : { sample_rate: sampleRate, format: 'wav', channel: 1 };
    const p = {
      model,
      text: clean,
      stream: false,
      output_format: 'hex',
      voice_setting: voiceSetting,
      audio_setting: audioSetting,
    };
    if (languageBoost) p.language_boost = languageBoost;
    return p;
  };

  const started = Date.now();
  let call;
  try {
    call = await callMinimaxT2a(mm, buildPayload('wav'));
    // 若个别接口/模型不支持直接输出 wav（报 2013），自动回退 mp3 再用随包 ffmpeg 转 wav
    if ((!call.res.ok || (call.body?.base_resp && call.code !== 0)) && call.code === 2013) {
      const msg = String(call.body?.base_resp?.status_msg || '');
      if (/format|wav|audio_setting/i.test(msg)) {
        call = await callMinimaxT2a(mm, buildPayload('mp3'));
      }
    }
  } catch (err) {
    return { ok: false, error: `连接 MiniMax 语音接口失败：${err?.message || err}` };
  }

  if (!call.res.ok || (call.body?.base_resp && call.code !== 0)) {
    return {
      ok: false,
      code: String(call.code || call.res.status),
      error: formatMinimaxError(call.res.status, call.body, 'MiniMax 语音合成失败'),
    };
  }

  const audioField = String(call.body?.data?.audio || '').trim();
  let buf = null;
  if (/^https?:\/\//i.test(audioField)) {
    const dl = await fetch(audioField, { signal: AbortSignal.timeout(25000) });
    if (!dl.ok) return { ok: false, error: `MiniMax 音频下载失败 HTTP ${dl.status}` };
    buf = Buffer.from(await dl.arrayBuffer());
  } else if (audioField) {
    buf = Buffer.from(audioField, 'hex');
  }
  if (!buf || buf.length < 100) {
    return { ok: false, error: 'MiniMax 返回音频数据为空' };
  }

  if (isWavBuffer(buf)) {
    fs.writeFileSync(finalPath, buf);
  } else {
    const rawTmp = path.join(TTS_CACHE_DIR, `raw_mm_${cacheKey}.audio`);
    fs.writeFileSync(rawTmp, buf);
    const ffmpegExe = resolveFfmpegExe(cfg);
    const converted = await transcodeToWav(ffmpegExe, rawTmp, finalPath, 24000);
    try { fs.unlinkSync(rawTmp); } catch {}
    if (!converted) {
      return { ok: false, error: 'MiniMax 返回音频转码 WAV 失败，请检查随包 ffmpeg' };
    }
  }

  return {
    ok: true,
    provider: 'minimax',
    fileName: finalFile,
    filePath: finalPath,
    text: clean,
    voiceId,
    ms: Date.now() - started,
    cached: false,
  };
}

// ── 阿里云百炼实现（保留兼容） ───────────────────────────────────────────────

/** 调用阿里云百炼 qwen-voice-enrollment 将本地规范 WAV 复刻装载为全新音色 ID */
export async function enrollBailianVoice({ samplePath, preferredName, cfg }) {
  const bailian = cfg?.voice?.bailian || {};
  if (!bailian.apiKey) return { ok: false, error: '未配置百炼 API Key，请先在下方填写密钥' };
  if (!samplePath || !fs.existsSync(samplePath)) return { ok: false, error: '本地参考语音块文件不存在' };

  const base = String(bailian.baseUrl || 'https://dashscope.aliyuncs.com').replace(/\/+$/, '');
  const targetModel = String(bailian.model || 'qwen-audio-3.1-tts-flash').trim();
  const safePreferred = sanitizePreferredName(preferredName);
  const wavBuf = fs.readFileSync(samplePath);
  const dataUri = `data:audio/wav;base64,${wavBuf.toString('base64')}`;

  const started = Date.now();
  let res;
  try {
    res = await fetch(base + BAILIAN_CUSTOM_PATH, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bailian.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-voice-enrollment',
        input: {
          action: 'create',
          target_model: targetModel,
          preferred_name: safePreferred,
          audio: { data: dataUri },
        },
      }),
      signal: AbortSignal.timeout(45000),
    });
  } catch (err) {
    return { ok: false, error: `连接百炼音色复刻接口失败：${err?.message || err}` };
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    return {
      ok: false,
      code: body?.code || '',
      error: formatBailianError(res.status, body, '音色复刻失败'),
    };
  }

  const voiceId = String(
    body?.output?.voice ||
    body?.output?.voice_id ||
    body?.result_data?.voice ||
    body?.voice ||
    ''
  ).trim();

  if (!voiceId) {
    return {
      ok: false,
      error: `百炼未返回有效音色 ID：${JSON.stringify(body || {}).slice(0, 180)}`,
    };
  }

  return {
    ok: true,
    provider: 'bailian',
    voiceId,
    preferredName: safePreferred,
    model: targetModel,
    ms: Date.now() - started,
  };
}

/** 查询百炼账号下已复刻的云端音色列表 */
export async function listBailianVoices(cfg) {
  const bailian = cfg?.voice?.bailian || {};
  if (!bailian.apiKey) return { ok: false, error: '未配置百炼 API Key' };
  const base = String(bailian.baseUrl || 'https://dashscope.aliyuncs.com').replace(/\/+$/, '');

  let res;
  try {
    res = await fetch(base + BAILIAN_CUSTOM_PATH, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bailian.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-voice-enrollment',
        input: { action: 'list', page_size: 50, page_index: 0 },
      }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    return { ok: false, error: `查询百炼云端音色失败：${err?.message || err}` };
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    return { ok: false, code: body?.code || '', error: formatBailianError(res.status, body, '同步云端音色失败') };
  }
  const rawList = body?.output?.voice_list || body?.output?.voices || body?.data || [];
  const voices = (Array.isArray(rawList) ? rawList : []).map((v) => ({
    provider: 'bailian',
    voiceId: String(v.voice || v.voice_id || v.id || '').trim(),
    model: String(v.target_model || v.model || bailian.model || 'qwen-audio-3.1-tts-flash').trim(),
    createdAt: v.gmt_create ? Date.parse(v.gmt_create) || Date.now() : Date.now(),
  })).filter((v) => v.voiceId);
  return { ok: true, voices };
}

/** 删除百炼云端音色 */
export async function deleteBailianVoice(voiceId, cfg) {
  const bailian = cfg?.voice?.bailian || {};
  if (!bailian.apiKey || !voiceId) return { ok: false, error: '缺少密钥或音色 ID' };
  const base = String(bailian.baseUrl || 'https://dashscope.aliyuncs.com').replace(/\/+$/, '');
  try {
    const res = await fetch(base + BAILIAN_CUSTOM_PATH, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bailian.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'qwen-voice-enrollment',
        input: { action: 'delete', voice: voiceId },
      }),
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, error: formatBailianError(res.status, body, '云端删除失败') };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `云端删除失败：${err?.message || err}` };
  }
}

export async function synthesizeBailianVoice(text, cfg, overrides = {}) {
  const voiceCfg = cfg.voice || {};
  if (voiceCfg.enabled === false && !overrides.force) return { ok: false, error: '语音功能已关闭' };
  const bailian = voiceCfg.bailian || {};
  const voiceId = String(overrides.voiceId || bailian.voice || '').trim();
  const instruction = overrides.instruction !== undefined
    ? String(overrides.instruction || '').trim()
    : String(bailian.instruction || '').trim();
  const tempo = Number(overrides.tempoFactor ?? voiceCfg.tempoFactor) || 1;
  const maxChars = Number(overrides.maxChars ?? voiceCfg.maxChars) || 60;

  if (!bailian.apiKey) return { ok: false, error: '未配置百炼 API Key' };
  if (!voiceId) return { ok: false, error: '未配置百炼音色 ID' };

  const clean = normalizeSpeechText(text, maxChars);
  if (!clean) return { ok: false, error: '语音文字为空' };

  const cacheKey = crypto.createHash('sha1')
    .update(['bailian', bailian.model, voiceId, instruction, String(tempo), clean].join('\0'))
    .digest('hex')
    .slice(0, 20);

  fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });
  const finalFile = `tts_${cacheKey}.wav`;
  const finalPath = path.join(TTS_CACHE_DIR, finalFile);
  if (fs.existsSync(finalPath) && fs.statSync(finalPath).size > 200) {
    return { ok: true, provider: 'bailian', fileName: finalFile, filePath: finalPath, text: clean, voiceId, cached: true };
  }

  const base = String(bailian.baseUrl || 'https://dashscope.aliyuncs.com').replace(/\/+$/, '');
  const input = {
    text: clean,
    voice: voiceId,
    format: bailian.format || 'wav',
    sample_rate: Number(bailian.sampleRate) || 24000,
  };
  if (instruction) {
    input.instruction = instruction;
  }

  const started = Date.now();
  let res;
  try {
    res = await fetch(base + BAILIAN_TTS_PATH, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bailian.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: bailian.model || 'qwen-audio-3.1-tts-flash', input }),
      signal: AbortSignal.timeout(25000),
    });
  } catch (err) {
    return { ok: false, error: `百炼请求失败：${err?.message || err}` };
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    return { ok: false, code: body?.code || '', error: formatBailianError(res.status, body, '百炼合成失败') };
  }

  const audioObj = body?.output?.audio || {};
  let buf = null;
  if (audioObj.url) {
    const dl = await fetch(audioObj.url, { signal: AbortSignal.timeout(25000) });
    if (!dl.ok) return { ok: false, error: `音频下载失败 HTTP ${dl.status}` };
    buf = Buffer.from(await dl.arrayBuffer());
  } else if (audioObj.data) {
    buf = Buffer.from(audioObj.data, 'base64');
  }
  if (!buf || buf.length < 100) return { ok: false, error: '百炼返回音频为空' };

  const rawPath = path.join(TTS_CACHE_DIR, `raw_${cacheKey}.wav`);
  fs.writeFileSync(rawPath, buf);

  let usedPath = rawPath;
  if (tempo > 0.5 && tempo <= 2.0 && Math.abs(tempo - 1.0) > 0.02) {
    const ffmpegExe = resolveFfmpegExe(cfg);
    const okTempo = await runFfmpegTempo(ffmpegExe, rawPath, finalPath, tempo);
    if (okTempo) {
      usedPath = finalPath;
      try { fs.unlinkSync(rawPath); } catch {}
    } else {
      fs.renameSync(rawPath, finalPath);
      usedPath = finalPath;
    }
  } else {
    fs.renameSync(rawPath, finalPath);
    usedPath = finalPath;
  }

  return {
    ok: true,
    provider: 'bailian',
    fileName: path.basename(usedPath),
    filePath: usedPath,
    text: clean,
    voiceId,
    ms: Date.now() - started,
    cached: false,
  };
}

// ── 统一多引擎调度入口 ───────────────────────────────────────────────────────

export async function enrollVoice({ samplePath, preferredName, cfg, provider }) {
  const active = provider || getActiveVoiceProvider(cfg);
  if (active === 'bailian') {
    return enrollBailianVoice({ samplePath, preferredName, cfg });
  }
  return enrollMinimaxVoice({ samplePath, preferredName, cfg });
}

export async function listCloudVoices(cfg, provider) {
  const active = provider || getActiveVoiceProvider(cfg);
  if (active === 'bailian') return listBailianVoices(cfg);
  return listMinimaxVoices(cfg);
}

export async function deleteCloudVoice(voiceId, cfg, provider) {
  const active = provider || getActiveVoiceProvider(cfg);
  if (active === 'bailian') return deleteBailianVoice(voiceId, cfg);
  return deleteMinimaxVoice(voiceId, cfg);
}

export async function synthesizeVoice(text, cfg, overrides = {}) {
  const active = overrides.provider || getActiveVoiceProvider(cfg);
  if (active === 'bailian') {
    return synthesizeBailianVoice(text, cfg, overrides);
  }
  return synthesizeMinimaxVoice(text, cfg, overrides);
}
