import fs from 'node:fs';
import path from 'node:path';
import {
  STATE_DIR,
  atomicWriteJson,
  estimateTokens,
  loadPromptRules,
  localClock,
  localDayKey,
  readRole,
} from './config.mjs';
import { appendDiaryLine, readRecentDiarySummary } from './diary.mjs';
import { synthesizeVoice } from './tts.mjs';

const SESSION_FILE = path.join(STATE_DIR, 'active-session.json');
const ROTATION_LOG_FILE = path.join(STATE_DIR, 'rotation-history.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (min, max) => Math.floor(min + Math.random() * Math.max(1, max - min + 1));

export class ChatEngine {
  constructor({ getConfig, llm, memory, onebot, broadcast }) {
    this.getConfig = getConfig;
    this.llm = llm;
    this.memory = memory;
    this.onebot = onebot;
    this.broadcast = broadcast || (() => {});

    this.session = this._loadSession();
    this.rotationHistory = this._loadRotationHistory();
    this.sandboxMessages = [];
    this.sandboxSystemPrompt = '';
    this.sandboxLastMetrics = null;
    this.sandboxLastRecalls = [];

    this.pendingBuffer = [];
    this.debounceTimer = null;
    this.busy = false;
    this.proactiveTimer = null;
    this.nextProactiveCheckAt = 0;
    this.syncTimer = null;
    this.logs = [];
  }

  log(msg, level = 'info') {
    const item = { at: Date.now(), clock: localClock(), level, msg };
    this.logs.push(item);
    if (this.logs.length > 120) this.logs.splice(0, this.logs.length - 120);
    console.log(`[${item.clock}] ${msg}`);
    this.broadcast('log', item);
  }

  primaryConvKey() {
    const cfg = this.getConfig();
    const owner = cfg.qq?.ownerQQ || cfg.qq?.allowPrivate?.[0] || 0;
    return `private:${owner}`;
  }

  _loadSession() {
    try {
      const raw = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
      if (raw && typeof raw === 'object') return raw;
    } catch {}
    return {
      day: '',
      createdAt: 0,
      roleName: '',
      systemPrompt: '',
      dailyMemories: [],
      recentDiaryExcerpt: '',
      messages: [], // { role, content, _rawContent?, _rawReasoning?, ts, bubbles?, voices?, recalled?, metrics? }
      lastPromptTokens: 0,
      proactiveCountToday: 0,
      lastActivityAt: 0,
      lastRotationReason: '',
    };
  }

  _saveSession() {
    atomicWriteJson(SESSION_FILE, this.session);
  }

  _loadRotationHistory() {
    try {
      const arr = JSON.parse(fs.readFileSync(ROTATION_LOG_FILE, 'utf8'));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  _saveRotationHistory() {
    atomicWriteJson(ROTATION_LOG_FILE, this.rotationHistory.slice(0, 60));
  }

  /** 构造静态系统前缀（当日内逐字节不变，最大化 Hybrid DeltaNet 99% 缓存命中） */
  async buildStaticSystemPrompt({ dailyMemories = null, recentDiary = null } = {}) {
    const cfg = this.getConfig();
    const roleName = cfg.role?.activeRole || 'default';
    const roleCard = readRole(roleName).trim();
    const rules = loadPromptRules().trim();
    const convKey = this.primaryConvKey();

    const memories = dailyMemories ?? await this.memory.recallDailyCore({
      query: cfg.memory?.dailyRecallQuery || '偏好 约定 习惯 计划',
      limit: Number(cfg.memory?.dailyRecallLimit) || 12,
    });

    const diaryExcerpt = recentDiary ?? readRecentDiarySummary(convKey, {
      days: Number(cfg.memory?.recentDiaryDays) || 2,
      maxChars: Number(cfg.memory?.recentDiaryMaxChars) || 1600,
      excludeToday: true,
    });

    const memBlock = memories.length
      ? memories.map((m, i) => `${i + 1}. [${m.kind || '记忆'}] ${m.text}`).join('\n')
      : '（暂无历史记忆）';

    const sections = [
      rules,
      `【角色设定：${roleName}】\n${roleCard}`,
      `【关于对方的长期记忆（艾宾浩斯遗忘曲线今日召回，自然记得即可，不要生硬背诵）】\n${memBlock}`,
    ];
    if (diaryExcerpt) {
      sections.push(`【前两天的聊天片段（仅作衔接参考，不要重复问已经说过的话）】\n${diaryExcerpt}`);
    }

    const systemPrompt = sections.filter(Boolean).join('\n\n');
    return { systemPrompt, roleName, dailyMemories: memories, recentDiaryExcerpt: diaryExcerpt };
  }

  /** 如果当前尚未初始化静态前缀，构建一次 */
  async ensureSessionInitialized(reason = 'init') {
    if (this.session.systemPrompt && this.session.day) return false;
    await this.rotateSession({ reason, syncBefore: false, warmupAfter: false });
    return true;
  }

  /**
   * 每日轮转 / 上下文兜底轮转 / 手动轮转
   * 核心：同步旧日记 → 刷新艾宾浩斯今日记忆 → 清空旧上下文 → 可选自动 KV 预热
   */
  async rotateSession({ reason = 'manual', syncBefore = true, warmupAfter = true, keepTail = 0 } = {}) {
    const cfg = this.getConfig();
    const convKey = this.primaryConvKey();
    const today = localDayKey();

    let syncResult = null;
    if (syncBefore) {
      try {
        syncResult = await this.memory.syncFromDiary(convKey);
        this.log(`日记同步完成：新增 ${syncResult.added} 条，合并 ${syncResult.merged} 条，库内共 ${syncResult.total} 条`);
      } catch (err) {
        this.log(`日记同步失败（不阻塞轮转）：${err?.message || err}`, 'warn');
      }
    }

    const tailMessages = keepTail > 0 ? this.session.messages.slice(-keepTail) : [];
    const oldCount = this.session.messages.length;
    const oldTokens = this.getContextStats().usedTokens;

    const built = await this.buildStaticSystemPrompt();
    this.session = {
      day: today,
      createdAt: Date.now(),
      roleName: built.roleName,
      systemPrompt: built.systemPrompt,
      dailyMemories: built.dailyMemories,
      recentDiaryExcerpt: built.recentDiaryExcerpt,
      messages: tailMessages,
      lastPromptTokens: estimateTokens(built.systemPrompt),
      proactiveCountToday: this.session.day === today ? (this.session.proactiveCountToday || 0) : 0,
      lastActivityAt: Date.now(),
      lastRotationReason: reason,
    };
    this._saveSession();

    const record = {
      at: Date.now(),
      day: today,
      reason,
      oldMessages: oldCount,
      oldTokens,
      recalledCount: built.dailyMemories.length,
      prefixTokens: estimateTokens(built.systemPrompt),
      syncAdded: syncResult?.added ?? 0,
    };
    this.rotationHistory.unshift(record);
    this._saveRotationHistory();

    this.log(`会话轮转完成（原因：${reason}，今日召回 ${built.dailyMemories.length} 条记忆，前缀约 ${record.prefixTokens} tok）`);
    this.broadcast('session', this.getSessionSnapshot());

    if (warmupAfter && cfg.llm?.autoWarmupOnRotate !== false) {
      void this.warmupNow();
    }
    return record;
  }

  /** 修改背景或前置词后，原地刷新前缀并通知缓存更新（保留今日对话或按需重置） */
  async refreshSystemPrefix({ resetMessages = false, warmup = false } = {}) {
    const built = await this.buildStaticSystemPrompt({
      dailyMemories: this.session.dailyMemories?.length ? this.session.dailyMemories : null,
      recentDiary: this.session.recentDiaryExcerpt || null,
    });
    this.session.systemPrompt = built.systemPrompt;
    this.session.roleName = built.roleName;
    this.session.dailyMemories = built.dailyMemories;
    this.session.recentDiaryExcerpt = built.recentDiaryExcerpt;
    if (resetMessages) this.session.messages = [];
    this.session.lastPromptTokens = estimateTokens(built.systemPrompt) + this._estimateHistoryTokens();
    this._saveSession();
    this.broadcast('session', this.getSessionSnapshot());
    if (warmup) void this.warmupNow();
    return this.getSessionSnapshot();
  }

  async warmupNow() {
    await this.ensureSessionInitialized('warmup');
    this.log('开始后台 KV 缓存预热…');
    const res = await this.llm.warmup(this.session.systemPrompt);
    if (res.ok) {
      this.session.lastPromptTokens = res.tokens || this.session.lastPromptTokens;
      this._saveSession();
      this.log(`KV 预热完成：${res.tokens} tok，耗时 ${(res.ms / 1000).toFixed(1)}s（命中 ${res.hitRate}%）`);
    } else {
      this.log(`KV 预热跳过：${res.error}`, 'warn');
    }
    this.broadcast('llm', this.llm.getStatusSnapshot());
    this.broadcast('session', this.getSessionSnapshot());
    return res;
  }

  _estimateHistoryTokens() {
    let sum = 0;
    for (const m of this.session.messages || []) {
      sum += estimateTokens(m._rawContent ?? m.content ?? '') + estimateTokens(m._rawReasoning || '') + 12;
    }
    return sum;
  }

  /** 对话进行百分比统计（真实 token 优先，估算兜底） */
  getContextStats() {
    const cfg = this.getConfig();
    const isDs = cfg.llm?.provider === 'deepseek';
    const limit = isDs
      ? (Number(cfg.llm?.deepseek?.ctxLimit) || 131072)
      : (this.llm.status.ctxLimit || cfg.llm?.ctxLimit || 32768);
    const prefixTokens = estimateTokens(this.session.systemPrompt || '');
    const estTotal = prefixTokens + this._estimateHistoryTokens();
    const usedTokens = Math.max(this.session.lastPromptTokens || 0, estTotal);
    const percent = Number(Math.min(100, (usedTokens / Math.max(1, limit)) * 100).toFixed(1));
    const level = percent >= 80 ? 'danger' : percent >= 60 ? 'warn' : 'ok';
    return {
      usedTokens,
      prefixTokens,
      limit,
      percent,
      level,
      turns: Math.floor((this.session.messages?.length || 0) / 2),
      messageCount: this.session.messages?.length || 0,
    };
  }

  getSessionSnapshot() {
    const today = localDayKey();
    return {
      day: this.session.day,
      today,
      isRotatedToday: this.session.day === today,
      createdAt: this.session.createdAt,
      roleName: this.session.roleName,
      dailyMemories: this.session.dailyMemories || [],
      recentDiaryExcerpt: this.session.recentDiaryExcerpt || '',
      proactiveCountToday: this.session.proactiveCountToday || 0,
      lastActivityAt: this.session.lastActivityAt || 0,
      lastRotationReason: this.session.lastRotationReason || '',
      context: this.getContextStats(),
      recentMessages: (this.session.messages || []).slice(-40).map((m) => ({
        role: m.role,
        content: m.displayContent ?? m.content,
        bubbles: m.bubbles,
        voices: m.voices,
        recalled: m.recalled,
        metrics: m.metrics,
        ts: m.ts,
        kind: m.kind,
      })),
      rotationHistory: this.rotationHistory.slice(0, 20),
    };
  }

  /** 解析单行文本中的 [VOICE:...]、[MEM:...] 与纯文字气泡 */
  _extractLinePayload(rawLine) {
    let line = String(rawLine ?? '').trim();
    if (!line || line === '[静默]' || line === '[SILENT]' || line === '---SEND---') {
      return { bubble: '', voices: [], newMemories: [] };
    }
    const voices = [];
    const newMemories = [];

    const memRe = /\[MEM[:：]\s*([^\]]+)\]/gi;
    line = line.replace(memRe, (_, mText) => {
      if (mText.trim()) newMemories.push(mText.trim());
      return '';
    }).trim();

    const voiceRe = /\[VOICE[:：]\s*([^\]]+)\]/gi;
    line = line.replace(voiceRe, (_, vText) => {
      if (vText.trim()) voices.push(vText.trim());
      return '';
    }).trim();

    return { bubble: line, voices, newMemories };
  }

  /** 解析模型输出中的 [VOICE:...]、[MEM:...]、[静默] 与多行 QQ 气泡 */
  parseAssistantReply(rawText) {
    const text = String(rawText ?? '').trim();
    if (!text || text === '[静默]' || text === '[SILENT]') {
      return { silent: true, bubbles: [], voices: [], newMemories: [] };
    }
    // 兼容万一模型输出了 ---SEND--- 分隔符
    let body = text;
    const sepIdx = body.lastIndexOf('---SEND---');
    if (sepIdx >= 0) body = body.slice(sepIdx + '---SEND---'.length).trim();

    const bubbles = [];
    const voices = [];
    const newMemories = [];

    for (const rawLine of body.split(/\r?\n/)) {
      const part = this._extractLinePayload(rawLine);
      if (part.newMemories.length) newMemories.push(...part.newMemories);
      if (part.voices.length) voices.push(...part.voices);
      if (part.bubble) bubbles.push(part.bubble);
    }

    const maxBubbles = Number(this.getConfig().qq?.maxBubbles) || 5;
    return {
      silent: !bubbles.length && !voices.length,
      bubbles: bubbles.slice(0, maxBubbles),
      voices: voices.slice(0, 2),
      newMemories: newMemories.slice(0, 3),
    };
  }

  _buildUserPromptBlock(lines, { recalled = [], voiceAsk = false, proactive = false } = {}) {
    const clock = localClock();
    const parts = [`【现在】${clock}`];
    if (proactive) {
      parts.push('【主动机会】你们安静了一阵，想主动聊点什么就自然开口；不想说就只输出 [静默]。');
    } else {
      parts.push(...lines.map((l) => `他：${l}`));
    }
    if (voiceAsk) {
      parts.push('（系统提示：本轮回复请附带一条语音，把想念出的一句短话单独写成一行 [VOICE:要念的短句]，念完不要问“听见没有”。）');
    }
    if (recalled.length) {
      parts.push('（脑海里自然闪过的相关旧记忆，不要生硬背诵：\n' + recalled.map((r) => `- ${r.text}`).join('\n') + '）');
    }
    return parts.join('\n');
  }

  /** 收到 QQ 私聊消息：白名单校验 + 写日记 + 10 秒防抖合并 */
  handleIncomingQQ(msg) {
    const cfg = this.getConfig();
    const allow = Array.isArray(cfg.qq?.allowPrivate) ? cfg.qq.allowPrivate.map(Number) : [];
    if (allow.length && !allow.includes(Number(msg.userId))) {
      this.log(`忽略非白名单私聊消息：QQ ${msg.userId}`);
      return;
    }

    const convKey = `private:${msg.userId}`;
    appendDiaryLine(convKey, '他', msg.text, msg.time);
    this.session.lastActivityAt = Date.now();
    this.log(`收到 QQ 消息（${msg.userId}）：${msg.text}`);

    if (cfg.ui?.paused) {
      this.log('当前处于「写作免打扰 / 暂停回复」状态，已记录日记，暂不唤醒模型');
      this.broadcast('session', this.getSessionSnapshot());
      return;
    }

    this.pendingBuffer.push({
      userId: msg.userId,
      text: msg.text,
      images: Array.isArray(msg.images) ? msg.images : [],
      time: msg.time,
    });
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const delay = Math.max(1000, Number(cfg.qq?.debounceMs) || 10000);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this._flushPendingQQ();
    }, delay);
  }

  handleIncomingPoke(poke) {
    const cfg = this.getConfig();
    const allow = Array.isArray(cfg.qq?.allowPrivate) ? cfg.qq.allowPrivate.map(Number) : [];
    if (allow.length && !allow.includes(Number(poke.userId))) return;
    this.handleIncomingQQ({ userId: poke.userId, text: '[拍了拍你]', time: poke.time });
  }

  async _flushPendingQQ() {
    if (this.busy || !this.pendingBuffer.length) return;
    const cfg = this.getConfig();
    if (cfg.ui?.paused) {
      this.pendingBuffer = [];
      return;
    }

    const batch = this.pendingBuffer.splice(0, this.pendingBuffer.length);
    const userId = batch[batch.length - 1].userId;
    const lines = batch.map((b) => b.text);
    const rawImages = batch.flatMap((b) => (Array.isArray(b.images) ? b.images : [])).slice(0, 3);
    await this._runChatTurn({ userId, lines, rawImages, proactive: false });

    // 如果处理期间又有新消息进来，继续排下一次
    if (this.pendingBuffer.length && !this.debounceTimer) {
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        void this._flushPendingQQ();
      }, 2500);
    }
  }

  async _runChatTurn({ userId, lines = [], rawImages = [], proactive = false }) {
    if (this.busy) return;
    this.busy = true;
    const cfg = this.getConfig();
    const convKey = `private:${userId}`;

    try {
      // 1. 每日轮转检查（新的一天首条消息自动轮换并召回今日记忆）
      const today = localDayKey();
      if (!this.session.systemPrompt) {
        await this.rotateSession({ reason: 'boot', syncBefore: false, warmupAfter: false });
      } else if (cfg.rotation?.dailyEnabled !== false && this.session.day !== today) {
        await this.rotateSession({ reason: 'daily_first_message', syncBefore: true, warmupAfter: false });
      }

      // 2. 上下文 85% 防 OOM 自动平滑兜底轮转
      const ctxStats = this.getContextStats();
      const threshold = Number(cfg.rotation?.autoContextThresholdPct) || 85;
      if (ctxStats.percent >= threshold) {
        this.log(`上下文进度达到 ${ctxStats.percent}%（阈值 ${threshold}%），自动执行防爆仓平滑轮转`, 'warn');
        await this.rotateSession({
          reason: `overflow_${Math.round(ctxStats.percent)}pct`,
          syncBefore: true,
          warmupAfter: false,
          keepTail: Number(cfg.rotation?.keepRecentMessagesOnOverflow) || 6,
        });
      }

      // 3. 实时动态关键词召回（不污染静态前缀，只附在当轮 user 末尾）
      const joined = lines.join(' ');
      let recalled = [];
      if (!proactive && cfg.memory?.dynamicRecallEnabled !== false && joined.length >= 2) {
        const excludeIds = new Set((this.session.dailyMemories || []).map((m) => m.id));
        recalled = await this.memory.recallForMessage(joined, {
          limit: Number(cfg.memory?.dynamicRecallLimit) || 3,
          excludeIds,
          reinforce: true,
        });
      }

      // 4. 检测语音关键词
      const keywords = Array.isArray(cfg.voice?.triggerKeywords) ? cfg.voice.triggerKeywords : [];
      const voiceAsk = !proactive && cfg.voice?.enabled !== false && keywords.some((kw) => joined.includes(kw));

      const userPrompt = this._buildUserPromptBlock(lines, { recalled, voiceAsk, proactive });
      const userEntry = {
        role: 'user',
        content: userPrompt,
        displayContent: proactive ? '（触发主动搭话检查）' : lines.join('\n'),
        recalled,
        ts: Date.now(),
        kind: proactive ? 'proactive' : 'qq',
      };

      // DeepSeek 识图：仅当轮拉取图片转 base64 传入，历史记录仍保持轻文本 [图片] 不重复扣图费
      let turnImages = [];
      if (rawImages.length && cfg.llm?.provider === 'deepseek' && cfg.llm?.deepseek?.visionEnabled !== false) {
        try {
          turnImages = await this.onebot.resolveImageDataUrls(rawImages);
          if (turnImages.length) this.log(`已载入 ${turnImages.length} 张 QQ 图片送入 DeepSeek 识图`);
        } catch (err) {
          this.log(`拉取 QQ 图片失败，降级为纯文本：${err?.message || err}`, 'warn');
        }
      }
      const wireUser = turnImages.length ? { ...userEntry, _images: turnImages } : userEntry;
      const wire = [{ role: 'system', content: this.session.systemPrompt }, ...this.session.messages, wireUser];

      // 流式逐行发泡：第一条完整气泡一出换行立即发送，不再等整轮生成完；语音并行预合成
      const maxBubbles = Number(cfg.qq?.maxBubbles) || 5;
      let streamLineBuf = '';
      let queuedBubbles = 0;
      let firstBubbleAt = 0;
      let lastBubbleSentAt = 0;
      let sendFailed = false;
      let sendChain = Promise.resolve();
      const voiceTasks = [];
      const turnStartedAt = Date.now();

      const enqueueLine = (rawLine) => {
        const part = this._extractLinePayload(rawLine);
        for (const vText of part.voices) {
          if (voiceTasks.length < 2) {
            voiceTasks.push({
              text: vText,
              promise: synthesizeVoice(vText, cfg).catch((err) => ({ ok: false, error: err?.message || String(err) })),
            });
          }
        }
        if (!part.bubble || queuedBubbles >= maxBubbles) return;
        const idx = queuedBubbles++;
        const bubble = part.bubble;
        sendChain = sendChain.then(async () => {
          if (sendFailed) return;
          if (idx > 0 && lastBubbleSentAt > 0) {
            const isLong = Math.random() < (Number(cfg.qq?.longGapProbability) || 0.2);
            const targetGap = isLong
              ? randInt(Number(cfg.qq?.longGapMinMs) || 4500, Number(cfg.qq?.longGapMaxMs) || 7500)
              : randInt(Number(cfg.qq?.burstMinMs) || 2000, Number(cfg.qq?.burstMaxMs) || 3000);
            const remain = Math.max(0, targetGap - (Date.now() - lastBubbleSentAt));
            if (remain > 0) await sleep(remain);
          }
          try {
            await this.onebot.sendPrivateText(userId, bubble);
            appendDiaryLine(convKey, '我', bubble);
            lastBubbleSentAt = Date.now();
            if (idx === 0) {
              firstBubbleAt = lastBubbleSentAt - turnStartedAt;
              this.log(`首条气泡已流式发出（耗时 ${(firstBubbleAt / 1000).toFixed(2)}s）`);
            }
          } catch (err) {
            sendFailed = true;
            this.log(`发送 QQ 文字失败：${err?.message || err}`, 'error');
          }
        });
      };

      const result = await this.llm.chat(wire, {
        source: proactive ? 'proactive' : 'qq',
        onContentDelta: (deltaText) => {
          streamLineBuf += deltaText;
          let nlIdx;
          while ((nlIdx = streamLineBuf.indexOf('\n')) >= 0) {
            const completed = streamLineBuf.slice(0, nlIdx);
            streamLineBuf = streamLineBuf.slice(nlIdx + 1);
            enqueueLine(completed);
          }
        },
      });
      // 刷新最后一行没有换行符的尾巴
      if (streamLineBuf.trim()) {
        enqueueLine(streamLineBuf);
        streamLineBuf = '';
      }

      const parsed = this.parseAssistantReply(result.rawContent);

      // 5. 写入长期记忆（若模型输出了 [MEM:...]）
      for (const memText of parsed.newMemories) {
        try {
          await this.memory.add({ text: memText, kind: '约定', heat: 3, who: '他' });
          this.log(`助手自动记住了一条长期记忆：${memText}`);
        } catch {}
      }

      const assistantEntry = {
        role: 'assistant',
        content: result.rawContent,
        _rawContent: result.rawContent,
        _rawReasoning: result.rawReasoning,
        displayContent: parsed.silent ? '[静默]' : [...parsed.bubbles, ...parsed.voices.map((v) => `[语音] ${v}`)].join('\n'),
        bubbles: parsed.bubbles,
        voices: parsed.voices,
        metrics: result.metrics,
        ts: Date.now(),
        kind: proactive ? 'proactive' : 'qq',
      };

      this.session.messages.push(userEntry, assistantEntry);
      this.session.lastPromptTokens = (result.metrics.totalPrompt || 0) + (result.metrics.predN || 0);
      this.session.lastActivityAt = Date.now();
      if (proactive && !parsed.silent) {
        this.session.proactiveCountToday = (this.session.proactiveCountToday || 0) + 1;
      }
      this._saveSession();
      this.broadcast('session', this.getSessionSnapshot());

      if (parsed.silent) {
        this.log(`助手决定保持静默（耗时 ${(result.metrics.totalMs / 1000).toFixed(2)}s，缓存命中 ${result.metrics.hitRate}%）`);
        return;
      }

      this.log(`助手生成 ${parsed.bubbles.length} 条文字 + ${parsed.voices.length} 条语音（整轮 ${(result.metrics.totalMs / 1000).toFixed(2)}s${firstBubbleAt ? `，首条 ${(firstBubbleAt / 1000).toFixed(2)}s` : ''}，命中 ${result.metrics.hitRate}%，${result.metrics.tokPerSec} tok/s）`);

      // 6. 等待流式文字队列全部发送完毕
      await sendChain;

      // 7. 发送已并行预合成的语音条
      for (const task of voiceTasks) {
        try {
          const syn = await task.promise;
          if (!syn.ok) {
            this.log(`语音合成失败：${syn.error}`, 'error');
            continue;
          }
          await this.onebot.sendPrivateVoice(userId, syn.filePath);
          appendDiaryLine(convKey, '我', `[语音] ${syn.text}`);
          this.log(`已发送语音条：「${syn.text}」`);
        } catch (err) {
          this.log(`发送 QQ 语音失败：${err?.message || err}`, 'error');
        }
      }
    } catch (err) {
      this.log(`回复生成失败：${err?.message || err}`, 'error');
    } finally {
      this.busy = false;
    }
  }

  /**
   * 网页试聊沙盒：与 QQ 正式会话完全隔离，不发 QQ、不写日记、不修改 boosts，直接调试人设与前置词
   */
  async sandboxChat(text, { reset = false, images = [] } = {}) {
    const cfg = this.getConfig();
    if (reset || !this.sandboxSystemPrompt) {
      const built = await this.buildStaticSystemPrompt();
      this.sandboxSystemPrompt = built.systemPrompt;
      if (reset) {
        this.sandboxMessages = [];
        this.sandboxLastMetrics = null;
        this.sandboxLastRecalls = [];
      }
    }
    const clean = String(text || '').trim();
    const validImages = Array.isArray(images)
      ? images.filter((u) => typeof u === 'string' && u.startsWith('data:image/')).slice(0, 3)
      : [];
    if (!clean && !validImages.length) {
      return { ok: true, messages: this.sandboxMessages, metrics: this.sandboxLastMetrics };
    }
    const textForPrompt = clean || '[图片]';

    const recalled = cfg.memory?.dynamicRecallEnabled !== false
      ? await this.memory.recallForMessage(textForPrompt, { limit: 3, reinforce: false })
      : [];
    this.sandboxLastRecalls = recalled;

    const keywords = Array.isArray(cfg.voice?.triggerKeywords) ? cfg.voice.triggerKeywords : [];
    const voiceAsk = cfg.voice?.enabled !== false && keywords.some((kw) => textForPrompt.includes(kw));
    const userPrompt = this._buildUserPromptBlock([textForPrompt], { recalled, voiceAsk });

    const userMsg = {
      role: 'user',
      content: userPrompt,
      displayContent: validImages.length ? `${clean ? clean + ' ' : ''}[图片×${validImages.length}]` : clean,
      recalled,
      ts: Date.now(),
    };
    const wireUser = validImages.length ? { ...userMsg, _images: validImages } : userMsg;
    const wire = [{ role: 'system', content: this.sandboxSystemPrompt }, ...this.sandboxMessages, wireUser];
    const result = await this.llm.chat(wire, { source: 'sandbox' });
    const parsed = this.parseAssistantReply(result.rawContent);

    const assistantMsg = {
      role: 'assistant',
      content: result.rawContent,
      _rawContent: result.rawContent,
      _rawReasoning: result.rawReasoning,
      displayContent: parsed.silent ? '[静默]' : parsed.bubbles.join('\n'),
      bubbles: parsed.bubbles,
      voices: parsed.voices,
      newMemories: parsed.newMemories,
      metrics: result.metrics,
      ts: Date.now(),
    };
    this.sandboxMessages.push(userMsg, assistantMsg);
    this.sandboxLastMetrics = result.metrics;

    return {
      ok: true,
      reply: assistantMsg,
      recalled,
      metrics: result.metrics,
      totalMessages: this.sandboxMessages.length,
    };
  }

  resetSandbox() {
    this.sandboxMessages = [];
    this.sandboxSystemPrompt = '';
    this.sandboxLastMetrics = null;
    this.sandboxLastRecalls = [];
  }

  /** 启动定时任务：每小时日记同步记忆 + 主动搭话检查 */
  startSchedulers() {
    this._scheduleProactive();
    const minutes = Math.max(5, Number(this.getConfig().memory?.autoSyncIntervalMinutes) || 60);
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => {
      void this.memory.syncFromDiary(this.primaryConvKey()).catch(() => {});
    }, minutes * 60000);
    this.syncTimer.unref?.();
  }

  rescheduleProactive() {
    this._scheduleProactive();
  }

  _scheduleProactive() {
    if (this.proactiveTimer) clearTimeout(this.proactiveTimer);
    const cfg = this.getConfig().proactive || {};
    const minMs = Math.max(5, Number(cfg.checkMinMinutes) || 30) * 60000;
    const maxMs = Math.max(minMs, (Number(cfg.checkMaxMinutes) || 60) * 60000);
    const delay = randInt(minMs, maxMs);
    this.nextProactiveCheckAt = Date.now() + delay;
    this.proactiveTimer = setTimeout(async () => {
      try { await this._maybeProactive(); } catch {}
      this._scheduleProactive();
    }, delay);
    this.proactiveTimer.unref?.();
  }

  getProactiveStatus() {
    const cfg = this.getConfig();
    const p = cfg.proactive || {};
    const enabled = p.enabled !== false;
    const paused = Boolean(cfg.ui?.paused);
    const wsConnected = Boolean(this.onebot.status.wsConnected);
    const llmReady = this.llm.status.state === 'ready';
    const llmBusy = Boolean(this.llm.status.slotProcessing);
    const now = new Date();
    const currentHour = now.getHours();
    const currentMinute = now.getMinutes();
    const qs = Number(p.quietStartHour ?? 1);
    const qe = Number(p.quietEndHour ?? 8);
    const inQuietHours = qs === qe
      ? false
      : (qs < qe ? (currentHour >= qs && currentHour < qe) : (currentHour >= qs || currentHour < qe));
    const today = localDayKey();
    const countToday = this.session.day === today ? (this.session.proactiveCountToday || 0) : 0;
    const dailyCap = Number(p.dailyCap ?? 5);
    const idleMinMinutes = Number(p.idleMinMinutes ?? 45);
    const idleMinutes = this.session.lastActivityAt
      ? Math.max(0, Math.floor((Date.now() - this.session.lastActivityAt) / 60000))
      : 0;

    let blockingReason = '就绪 · 等待下次随机巡检';
    let ready = true;
    if (!enabled) { blockingReason = '主动搭话开关已关闭'; ready = false; }
    else if (paused) { blockingReason = '处于写作免打扰（已暂停回复）'; ready = false; }
    else if (inQuietHours) { blockingReason = `夜间免打扰时段（${String(qs).padStart(2, '0')}:00–${String(qe).padStart(2, '0')}:00）`; ready = false; }
    else if (countToday >= dailyCap) { blockingReason = `今日已达主动上限（${countToday}/${dailyCap} 次）`; ready = false; }
    else if (!wsConnected) { blockingReason = 'OneBot 网关尚未连接'; ready = false; }
    else if (!llmReady) { blockingReason = '本地模型未就绪'; ready = false; }
    else if (p.skipWhenLlmBusy !== false && llmBusy) { blockingReason = '本地模型正在忙（自动让路给写作台）'; ready = false; }
    else if (idleMinutes < idleMinMinutes) { blockingReason = `距上次互动仅 ${idleMinutes} 分钟（需静默满 ${idleMinMinutes} 分钟）`; ready = false; }

    return {
      enabled,
      paused,
      wsConnected,
      llmReady,
      llmBusy,
      ready,
      blockingReason,
      countToday,
      dailyCap,
      idleMinutes,
      idleMinMinutes,
      probability: Number(p.probability ?? 0.35),
      quietStartHour: qs,
      quietEndHour: qe,
      inQuietHours,
      currentHour,
      currentMinute,
      checkMinMinutes: Number(p.checkMinMinutes ?? 30),
      checkMaxMinutes: Number(p.checkMaxMinutes ?? 60),
      skipWhenLlmBusy: p.skipWhenLlmBusy !== false,
      nextCheckAt: this.nextProactiveCheckAt || 0,
    };
  }

  /** 手动预览或立即触发一次主动搭话 */
  async triggerProactiveNow({ dryRun = true } = {}) {
    await this.ensureSessionInitialized('proactive_manual');
    const cfg = this.getConfig();
    if (dryRun) {
      const userPrompt = this._buildUserPromptBlock([], { recalled: [], voiceAsk: false, proactive: true });
      const wire = [
        { role: 'system', content: this.session.systemPrompt },
        ...this.session.messages,
        { role: 'user', content: userPrompt },
      ];
      const result = await this.llm.chat(wire, { source: 'proactive_preview' });
      const parsed = this.parseAssistantReply(result.rawContent);
      return { ok: true, dryRun: true, reply: parsed, metrics: result.metrics };
    }
    if (this.busy) return { ok: false, error: '当前正在处理上一条回复，请稍后再试' };
    if (!this.onebot.status.wsConnected) return { ok: false, error: 'OneBot 网关尚未连接，无法发送真实主动消息' };
    const userId = cfg.qq?.ownerQQ || cfg.qq?.allowPrivate?.[0];
    if (!userId) return { ok: false, error: '未配置白名单接收 QQ 号' };
    this.log('手动触发了一次主动搭话');
    await this._runChatTurn({ userId, lines: [], proactive: true });
    return { ok: true, dryRun: false, session: this.getSessionSnapshot(), proactiveStatus: this.getProactiveStatus() };
  }

  async _maybeProactive() {
    const cfg = this.getConfig();
    const p = cfg.proactive || {};
    if (!p.enabled || cfg.ui?.paused || this.busy) return;
    if (!this.onebot.status.wsConnected) return;

    const hour = new Date().getHours();
    const qs = Number(p.quietStartHour ?? 1);
    const qe = Number(p.quietEndHour ?? 8);
    if (qs < qe ? (hour >= qs && hour < qe) : (hour >= qs || hour < qe)) return;

    const today = localDayKey();
    const countToday = this.session.day === today ? (this.session.proactiveCountToday || 0) : 0;
    if (countToday >= (Number(p.dailyCap) || 5)) return;

    const idleMs = Date.now() - (this.session.lastActivityAt || 0);
    if (idleMs < (Number(p.idleMinMinutes) || 45) * 60000) return;

    // 防打扰写作台：如果模型离线或正在忙碌则跳过
    await this.llm.pollStatus();
    if (this.llm.status.state !== 'ready') return;
    if (p.skipWhenLlmBusy !== false && this.llm.status.slotProcessing) return;

    if (Math.random() > (Number(p.probability) || 0.35)) return;

    const userId = cfg.qq?.ownerQQ || cfg.qq?.allowPrivate?.[0];
    if (!userId) return;
    this.log(`触发主动搭话（今日第 ${countToday + 1}/${p.dailyCap || 5} 次）`);
    await this._runChatTurn({ userId, lines: [], proactive: true });
  }
}
