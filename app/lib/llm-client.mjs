import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { KV_CACHE_DIR, ROOT_DIR } from './config.mjs';

const KV_OWNER_FILE = path.join(KV_CACHE_DIR, 'slot-owner.json');
const CHAT_SLOT_OWNER = 'chat:primary';
const CHAT_SLOT_FILE = 'chat_primary.bin';

function readSlotOwner() {
  try {
    if (fs.existsSync(KV_OWNER_FILE)) {
      const data = JSON.parse(fs.readFileSync(KV_OWNER_FILE, 'utf8'));
      if (data && typeof data === 'object') return data;
    }
  } catch {}
  return { owner: '', filename: '', n_tokens: 0, updated_at: 0 };
}

function writeSlotOwner(owner, filename, nTokens = 0) {
  try {
    fs.mkdirSync(KV_CACHE_DIR, { recursive: true });
    const tmp = `${KV_OWNER_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ owner, filename, n_tokens: nTokens, updated_at: Date.now() / 1000 }, null, 2), 'utf8');
    fs.renameSync(tmp, KV_OWNER_FILE);
  } catch {}
}

export class LlmClient {
  constructor(getConfig, onStatusChange = () => {}, { onUsage = null } = {}) {
    this.getConfig = getConfig;
    this.onStatusChange = onStatusChange;
    this.onUsage = onUsage;
    this.status = {
      provider: 'local', // local | deepseek
      state: 'offline', // offline | loading | warming | ready | processing
      modelPath: '',
      modelName: '',
      ctxLimit: 32768,
      totalSlots: 1,
      slotProcessing: false,
      slotPromptTokens: 0,
      loadStartedAt: null,
      loadDurationMs: null,
      readySince: null,
      lastWarmupAt: null,
      lastWarmupMs: null,
      lastWarmupTokens: 0,
      lastMetrics: null, // { provider, totalPrompt, cacheN, promptN, hitRate, predN, tokPerSec, promptMs, totalMs, at }
      lastError: '',
      checkedAt: 0,
    };
    this._pollTimer = null;
    this._warming = false;
  }

  getProvider() {
    return this.getConfig().llm?.provider === 'deepseek' ? 'deepseek' : 'local';
  }

  _headers() {
    const cfg = this.getConfig();
    const h = { 'Content-Type': 'application/json' };
    if (this.getProvider() === 'deepseek') {
      const k = String(cfg.llm?.deepseek?.apiKey || '').trim();
      if (k) h.Authorization = `Bearer ${k}`;
    } else if (cfg.llm?.apiKey) {
      h.Authorization = `Bearer ${cfg.llm.apiKey}`;
    }
    return h;
  }

  _baseUrl() {
    const cfg = this.getConfig();
    if (this.getProvider() === 'deepseek') {
      return String(cfg.llm?.deepseek?.baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
    }
    return String(cfg.llm?.baseUrl || 'http://127.0.0.1:8082').replace(/\/+$/, '');
  }

  startPolling(intervalMs = 3500) {
    if (this._pollTimer) return;
    void this.pollStatus();
    this._pollTimer = setInterval(() => { void this.pollStatus(); }, intervalMs);
    this._pollTimer.unref?.();
  }

  stopPolling() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  async pollStatus() {
    const provider = this.getProvider();
    const base = this._baseUrl();
    const headers = this._headers();
    const prevState = this.status.state;
    const prevProvider = this.status.provider;
    const now = Date.now();
    this.status.checkedAt = now;
    this.status.provider = provider;

    // DeepSeek 云端模式：无需轮询 llama.cpp 的 /health /slots /props
    if (provider === 'deepseek') {
      const ds = this.getConfig().llm?.deepseek || {};
      const hasKey = Boolean(String(ds.apiKey || '').trim());
      this.status.modelPath = '';
      this.status.modelName = String(ds.model || 'deepseek-flash').trim();
      this.status.ctxLimit = Number(ds.ctxLimit) || 131072;
      this.status.totalSlots = 1;
      this.status.slotProcessing = false;
      if (!hasKey) {
        this.status.state = 'offline';
        this.status.readySince = null;
        this.status.lastError = '尚未填写 DeepSeek API Key';
      } else {
        if (!this.status.readySince || prevProvider !== 'deepseek') this.status.readySince = now;
        this.status.lastError = '';
        if (this._warming) this.status.state = 'warming';
        else if (this.status.state !== 'processing') this.status.state = 'ready';
      }
      this._emitIfChanged(prevState, prevProvider);
      return this.status;
    }

    // 刚从 DeepSeek 切回本地时，清空云端模型名以便重新读本地 /props
    if (prevProvider === 'deepseek') {
      this.status.modelPath = '';
      this.status.modelName = '';
      this.status.readySince = null;
    }

    try {
      const hRes = await fetch(`${base}/health`, { headers, signal: AbortSignal.timeout(2500) });
      const hJson = await hRes.json().catch(() => ({}));

      if (hRes.status === 503 || hJson?.error?.type === 'unavailable_error' || hJson?.status === 'loading model') {
        if (!this.status.loadStartedAt) this.status.loadStartedAt = now;
        this.status.state = 'loading';
        this.status.lastError = '';
        this._emitIfChanged(prevState);
        return this.status;
      }

      if (!hRes.ok) {
        this.status.state = 'offline';
        this.status.lastError = `HTTP ${hRes.status}`;
        this._emitIfChanged(prevState);
        return this.status;
      }

      // 就绪：若此前处于 loading，结算装载耗时
      if (this.status.loadStartedAt && !this.status.readySince) {
        this.status.loadDurationMs = now - this.status.loadStartedAt;
      }
      if (!this.status.readySince) this.status.readySince = now;
      this.status.lastError = '';

      // 并行读 /slots 与（仅首次或未取到时）/props
      const [slotsRes, propsRes] = await Promise.all([
        fetch(`${base}/slots`, { headers, signal: AbortSignal.timeout(2500) }).catch(() => null),
        !this.status.modelPath
          ? fetch(`${base}/props`, { headers, signal: AbortSignal.timeout(2500) }).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (slotsRes?.ok) {
        const slots = await slotsRes.json().catch(() => null);
        if (Array.isArray(slots) && slots[0]) {
          this.status.slotProcessing = Boolean(slots[0].is_processing);
          this.status.slotPromptTokens = Number(slots[0].n_prompt_tokens) || 0;
          if (Number(slots[0].n_ctx) > 0) this.status.ctxLimit = Number(slots[0].n_ctx);
        }
      }

      if (propsRes?.ok) {
        const props = await propsRes.json().catch(() => null);
        if (props) {
          this.status.totalSlots = Number(props.total_slots) || 1;
          if (props.default_generation_settings?.n_ctx) {
            this.status.ctxLimit = Number(props.default_generation_settings.n_ctx);
          }
          if (props.model_path) {
            this.status.modelPath = String(props.model_path);
            this.status.modelName = path.basename(this.status.modelPath).replace(/\.gguf$/i, '');
          }
        }
      }

      this.status.state = this._warming ? 'warming' : (this.status.slotProcessing ? 'processing' : 'ready');
      this._emitIfChanged(prevState, prevProvider);
      return this.status;
    } catch (err) {
      if (this.status.state !== 'loading') {
        this.status.state = 'offline';
        this.status.readySince = null;
        this.status.slotProcessing = false;
        this.status.lastError = err?.name === 'TimeoutError' ? '连接超时' : (err?.message || '未连接');
      }
      this._emitIfChanged(prevState, prevProvider);
      return this.status;
    }
  }

  _emitIfChanged(prevState, prevProvider = this.status.provider) {
    if (prevState !== this.status.state || prevProvider !== this.status.provider) {
      this.onStatusChange(this.getStatusSnapshot());
    }
  }

  getStatusSnapshot() {
    const cfg = this.getConfig();
    const provider = this.getProvider();
    const now = Date.now();
    const loadingElapsedMs = this.status.state === 'loading' && this.status.loadStartedAt
      ? now - this.status.loadStartedAt
      : null;
    const uptimeMs = this.status.readySince ? now - this.status.readySince : null;
    const defaultCtx = provider === 'deepseek'
      ? (cfg.llm?.deepseek?.ctxLimit || 131072)
      : (cfg.llm?.ctxLimit || 32768);
    return {
      ...this.status,
      provider,
      ctxLimit: this.status.ctxLimit || defaultCtx,
      loadingElapsedMs,
      uptimeMs,
      baseUrl: this._baseUrl(),
    };
  }

  /** 启动本地 模型脚本（仅本机路径存在时可用） */
  launchLocalModel() {
    if (this.getProvider() === 'deepseek') {
      throw new Error('当前已切换为 DeepSeek 云端模型，无需启动本地模型');
    }
    const cfg = this.getConfig();
    const script = String(cfg.llm?.startScript || '').trim();
    if (!script || !fs.existsSync(script)) {
      throw new Error(`找不到模型启动脚本：${script || '(未配置)'}`);
    }
    this.status.loadStartedAt = Date.now();
    this.status.loadDurationMs = null;
    this.status.readySince = null;
    this.status.state = 'loading';
    this.onStatusChange(this.getStatusSnapshot());
    const vbs = path.join(ROOT_DIR, 'scripts', 'run-hidden.vbs');
    if (process.platform === 'win32' && fs.existsSync(vbs)) {
      const child = spawn('wscript.exe', [vbs, '--cwd', path.dirname(script), 'cmd.exe', '/c', script], {
        cwd: path.dirname(script),
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } else {
      const child = spawn('cmd.exe', ['/c', script], {
        cwd: path.dirname(script),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    }
    return { ok: true, script };
  }

  /** 与长文写作台共用 8082 Slot 0：若当前槽里装着小说章节，先自动替写作台存盘再装回 聊天助手快照 */
  async ensureQqSlotLoaded() {
    if (this.getProvider() === 'deepseek') return;
    const base = this._baseUrl();
    if (!base.includes('127.0.0.1:8082') && !base.includes('localhost:8082')) return;
    const headers = this._headers();
    try {
      const sRes = await fetch(`${base}/slots`, { headers, signal: AbortSignal.timeout(2500) });
      if (!sRes.ok) return;
      const slots = await sRes.json().catch(() => null);
      const slot0 = Array.isArray(slots) ? slots[0] : null;
      if (!slot0 || slot0.is_processing) return;

      const cur = readSlotOwner();
      const slotTokens = Number(slot0.n_prompt_tokens || slot0.n_tokens || 0);
      if (cur.owner === CHAT_SLOT_OWNER && slotTokens > 32) return;

      if (cur.owner && cur.owner !== CHAT_SLOT_OWNER && cur.filename && slotTokens > 64) {
        await fetch(`${base}/slots/0?action=save`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ filename: cur.filename }),
          signal: AbortSignal.timeout(25000),
        }).catch(() => null);
      }

      const qqSnap = path.join(KV_CACHE_DIR, CHAT_SLOT_FILE);
      if (fs.existsSync(qqSnap) && fs.statSync(qqSnap).size > 1024) {
        const rRes = await fetch(`${base}/slots/0?action=restore`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ filename: CHAT_SLOT_FILE }),
          signal: AbortSignal.timeout(25000),
        }).catch(() => null);
        if (rRes?.ok) {
          const rJson = await rRes.json().catch(() => ({}));
          writeSlotOwner(CHAT_SLOT_OWNER, CHAT_SLOT_FILE, Number(rJson.n_restored || 0));
          return;
        }
      }
      writeSlotOwner(CHAT_SLOT_OWNER, CHAT_SLOT_FILE, 0);
    } catch {}
  }

  /** 生成结束后异步静默保存 聊天助手最新 KV 快照 */
  saveQqSlotAsync(nTokens = 0) {
    if (this.getProvider() === 'deepseek') return;
    const base = this._baseUrl();
    if (!base.includes('127.0.0.1:8082') && !base.includes('localhost:8082')) return;
    const headers = this._headers();
    void fetch(`${base}/slots/0?action=save`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: CHAT_SLOT_FILE }),
      signal: AbortSignal.timeout(25000),
    }).then((r) => {
      if (r.ok) writeSlotOwner(CHAT_SLOT_OWNER, CHAT_SLOT_FILE, nTokens);
    }).catch(() => {});
  }

  /**
   * 标准对话请求（无缝支持本地 Hybrid DeltaNet KV 缓存与 DeepSeek Flash API）
   */
  async chat(messages, { enableThinking, maxTokens, temperature, timeoutMs = 150000, onContentDelta = null, source = 'chat' } = {}) {
    const cfg = this.getConfig();
    const provider = this.getProvider();
    const isDeepseek = provider === 'deepseek';
    if (!isDeepseek) await this.ensureQqSlotLoaded();
    const llm = cfg.llm || {};
    const ds = llm.deepseek || {};
    let dsEffort = ['none', 'low', 'high', 'max'].includes(ds.reasoningEffort)
      ? ds.reasoningEffort
      : (ds.enableThinking ? 'high' : 'none');
    if (enableThinking === false) dsEffort = 'none';
    else if (enableThinking === true && dsEffort === 'none') dsEffort = 'high';
    const useThinking = isDeepseek
      ? dsEffort !== 'none'
      : (enableThinking !== undefined ? Boolean(enableThinking) : Boolean(llm.enableThinking));

    if (isDeepseek && !String(ds.apiKey || '').trim()) {
      throw new Error('尚未配置 DeepSeek API Key，请在总览页填入密钥后保存');
    }

    // 构造严格保真的 OpenAI 消息数组：assistant 绝不做 trim；DeepSeek 开启识图时仅对当轮带图消息发多模态块
    const allowVision = isDeepseek && ds.visionEnabled !== false;
    const wireMessages = messages.map((m) => {
      if (m.role === 'assistant') {
        const out = { role: 'assistant', content: m._rawContent ?? m.content ?? '' };
        if (!isDeepseek && m._rawReasoning) out.reasoning_content = m._rawReasoning;
        return out;
      }
      if (m.role === 'user' && allowVision && Array.isArray(m._images) && m._images.length) {
        const parts = [];
        if (m.content) parts.push({ type: 'text', text: m.content });
        for (const imgUrl of m._images) {
          parts.push({ type: 'image_url', image_url: { url: imgUrl } });
        }
        return { role: 'user', content: parts };
      }
      return { role: m.role, content: m.content ?? '' };
    });

    const activeModel = isDeepseek ? String(ds.model || 'deepseek-flash').trim() : (llm.model || 'local');
    const effortMaxFloor = { low: 2048, high: 4096, max: 8192 };
    const dsBaseMax = maxTokens ?? ds.maxTokens ?? llm.maxTokens ?? 420;
    const dsEffectiveMax = useThinking
      ? Math.max(Number(dsBaseMax) || 420, effortMaxFloor[dsEffort] || 4096)
      : dsBaseMax;

    const payload = isDeepseek
      ? {
          model: activeModel,
          messages: wireMessages,
          max_tokens: dsEffectiveMax,
          stream: true,
          stream_options: { include_usage: true },
          thinking: { type: useThinking ? 'enabled' : 'disabled' },
          ...(useThinking ? { reasoning_effort: dsEffort } : { temperature: temperature ?? ds.temperature ?? llm.temperature ?? 0.74 }),
        }
      : {
          model: activeModel,
          messages: wireMessages,
          temperature: temperature ?? llm.temperature ?? 0.74,
          top_p: llm.topP ?? 0.92,
          min_p: llm.minP ?? 0.06,
          repeat_penalty: llm.repeatPenalty ?? 1.0,
          repeat_last_n: llm.repeatLastN ?? 0,
          presence_penalty: llm.presencePenalty ?? 0.06,
          dry_multiplier: llm.dryMultiplier ?? 0.85,
          dry_base: llm.dryBase ?? 1.75,
          dry_allowed_length: llm.dryAllowedLength ?? 3,
          dry_penalty_last_n: llm.dryPenaltyLastN ?? 2048,
          dry_sequence_breakers: Array.isArray(llm.drySequenceBreakers) && llm.drySequenceBreakers.length
            ? llm.drySequenceBreakers
            : ['\n', '"', '“', '”'],
          max_tokens: maxTokens ?? llm.maxTokens ?? 260,
          cache_prompt: true,
          stream: true,
          stream_options: { include_usage: true },
          chat_template_kwargs: {
            enable_thinking: useThinking,
          },
        };

    const t0 = performance.now();
    let firstTokenAt = 0;
    this.status.provider = provider;
    this.status.state = this._warming ? 'warming' : 'processing';
    this.onStatusChange(this.getStatusSnapshot());

    try {
      const res = await fetch(`${this._baseUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        if (isDeepseek && res.status === 401) {
          throw new Error('DeepSeek API Key 无效或未授权（401），请检查密钥');
        }
        if (isDeepseek && res.status === 402) {
          throw new Error('DeepSeek 账户余额不足（402），请充值后重试');
        }
        throw new Error(`${isDeepseek ? 'DeepSeek' : '模型'}接口 HTTP ${res.status}：${body.slice(0, 200)}`);
      }
      const ctype = String(res.headers.get('content-type') || '');
      let rawContent = '';
      let rawReasoning = '';
      let timings = {};
      let usage = {};

      if (ctype.includes('text/event-stream') && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buf = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const dataStr = trimmed.slice(5).trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            let chunk;
            try { chunk = JSON.parse(dataStr); } catch { continue; }
            const delta = chunk.choices?.[0]?.delta;
            if (delta?.content) {
              if (!firstTokenAt) firstTokenAt = performance.now();
              rawContent += delta.content;
              if (typeof onContentDelta === 'function') {
                try { onContentDelta(delta.content, rawContent); } catch {}
              }
            }
            if (delta?.reasoning_content) {
              if (!firstTokenAt) firstTokenAt = performance.now();
              rawReasoning += delta.reasoning_content;
            }
            if (chunk.timings) timings = chunk.timings;
            if (chunk.usage) usage = chunk.usage;
          }
        }
      } else {
        const data = await res.json();
        const msg = data.choices?.[0]?.message ?? {};
        rawContent = msg.content ?? '';
        rawReasoning = msg.reasoning_content ?? '';
        timings = data.timings ?? {};
        usage = data.usage ?? {};
      }

      const totalMs = Math.round(performance.now() - t0);
      const cacheN = isDeepseek
        ? (Number(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens) || 0)
        : (Number(timings.cache_n) || 0);
      const promptN = isDeepseek
        ? (Number(usage.prompt_cache_miss_tokens) || Math.max(0, (Number(usage.prompt_tokens) || 0) - cacheN))
        : (Number(timings.prompt_n) || 0);
      const totalPrompt = cacheN + promptN || Number(usage.prompt_tokens) || 0;
      const predN = Number(timings.predicted_n) || Number(usage.completion_tokens) || 0;
      let tokPerSec = Number(timings.predicted_per_second) || 0;
      if (!tokPerSec && predN > 0 && totalMs > 0) {
        const genSec = firstTokenAt > t0 && (performance.now() - firstTokenAt) > 80
          ? (performance.now() - firstTokenAt) / 1000
          : totalMs / 1000;
        tokPerSec = predN / Math.max(0.05, genSec);
      }
      const promptMs = Number(timings.prompt_ms) || (firstTokenAt > t0 ? Math.round(firstTokenAt - t0) : 0);
      const hitRate = totalPrompt > 0 ? Number(((cacheN / totalPrompt) * 100).toFixed(1)) : 0;

      let billed = null;
      if (isDeepseek && typeof this.onUsage === 'function' && (totalPrompt > 0 || predN > 0)) {
        try {
          billed = this.onUsage({
            provider: 'deepseek',
            model: activeModel,
            cacheHit: cacheN,
            cacheMiss: promptN,
            output: predN,
            totalMs,
            source,
          });
        } catch {}
      }

      const metrics = {
        provider,
        model: activeModel,
        totalPrompt,
        cacheN,
        promptN,
        hitRate,
        predN,
        tokPerSec: Number(tokPerSec.toFixed(1)),
        promptMs: Math.round(promptMs),
        totalMs,
        ...(billed ? { costYuan: billed.costYuan, peak: billed.peak } : {}),
        at: Date.now(),
      };
      this.status.lastMetrics = metrics;
      this.status.slotPromptTokens = totalPrompt + predN;
      this.status.lastError = '';
      this.status.state = 'ready';
      this.onStatusChange(this.getStatusSnapshot());
      if (!isDeepseek) this.saveQqSlotAsync(totalPrompt + predN);

      return {
        rawContent,
        rawReasoning,
        metrics,
      };
    } catch (err) {
      this.status.lastError = err?.message || String(err);
      this.status.state = isDeepseek && !String(ds.apiKey || '').trim() ? 'offline' : 'ready';
      void this.pollStatus();
      throw err;
    }
  }

  /**
   * 后台 KV 缓存预热：将静态前缀刷进显存/云端缓存，后续第一条消息直接秒回
   */
  async warmup(systemPrompt) {
    if (this._warming) return { ok: false, error: '正在预热中' };
    await this.pollStatus();
    if (this.status.state === 'offline' || this.status.state === 'loading') {
      return {
        ok: false,
        error: this.getProvider() === 'deepseek'
          ? '请先填写有效的 DeepSeek API Key'
          : '模型尚未就绪，请先启动本地模型 模型',
      };
    }
    if (this.status.slotProcessing) {
      return { ok: false, error: '模型正在处理其他任务，已跳过预热' };
    }
    this._warming = true;
    this.status.state = 'warming';
    this.onStatusChange(this.getStatusSnapshot());
    const t0 = performance.now();
    try {
      const r = await this.chat(
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: '（系统静默预热，不必回复）' },
        ],
        { enableThinking: false, maxTokens: 1, timeoutMs: 180000, source: 'warmup' }
      );
      const ms = Math.round(performance.now() - t0);
      this.status.lastWarmupAt = Date.now();
      this.status.lastWarmupMs = ms;
      this.status.lastWarmupTokens = r.metrics.totalPrompt;
      return { ok: true, ms, tokens: r.metrics.totalPrompt, hitRate: r.metrics.hitRate };
    } finally {
      this._warming = false;
      this.status.state = 'ready';
      this.onStatusChange(this.getStatusSnapshot());
    }
  }
}
