const $ = (id) => document.getElementById(id);

const TAB_TITLES = {
  overview: '总览与试聊',
  prompts: '背景与前置词',
  memories: '每日记忆',
  rotation: '每日轮转',
  voice: '语音与主动',
  diary: '对话与日记',
  icon: '图标定制',
  'mojian-write': '长文写作台',
  'mojian-templates': '前置词与模板',
};

const state = {
  workspace: 'qq', // qq | mojian
  activeTab: 'overview',
  bootWorkspaceApplied: false,
  config: null,
  llm: null,
  local35b: null,
  billing: null,
  onebot: null,
  qqProc: { running: false },
  session: null,
  memoryStats: null,
  logs: [],
  mojianFrameLoaded: false,
  mjStudio: null,
  mjSelectedZoneId: '',
  mjCatFilter: '',
  mjEditingModId: '',
  memOffset: 0,
  memLimit: 40,
  memTotal: 0,
  editingMemId: null,
  sandboxBusy: false,
  diaryLoaded: false,
  promptsLoaded: false,
  voiceProfiles: [],
  proactiveStatus: null,
  voiceKeywords: [],
  stagedClips: [], // { uid, fileName, sizeBytes, durationSec, base64, objectUrl, peaks }
  previewAudio: null,
  playingClipUid: null,
  mediaRecorder: null,
  recordChunks: [],
  recordStartedAt: 0,
  recordTimer: null,
  enrollingVoice: false,
  iconLoaded: false,
  iconSettings: {
    scale: 1.06,
    offsetX: 0,
    offsetY: 0,
    radiusPct: 18,
    paddingPct: 4,
    bgColor: '#CAE4FF',
    bgGradient: true,
    transparentBg: false,
    removeWhiteBg: true,
    shadow: true,
    useCustomUpload: false,
    showArrowGuide: true,
  },
  iconImgCutout: null,
  iconImgRaw: null,
  iconImgCustomRaw: null,
  iconImgCustomCutout: null,
  iconCustomPendingBase64: '',
  iconDragging: false,
  iconDragStart: null,
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, isError = false) {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `toast${isError ? ' error' : ''}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 220);
  }, isError ? 4200 : 2600);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data;
}

function estimateTokens(text) {
  const s = String(text ?? '');
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x4e00 && c <= 0x9fff) cjk++;
  }
  return Math.ceil(cjk * 0.72 + (s.length - cjk) * 0.32);
}

function fmtDuration(ms) {
  if (!ms || ms < 0) return '--';
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} 秒`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  if (m < 60) return `${m} 分 ${rem} 秒`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}

function fmtTime(ts) {
  if (!ts) return '--';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtDate(ts) {
  if (!ts) return '--';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function applyTheme(theme) {
  const t = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
  $('themeLabel').textContent = t === 'dark' ? '日间瓷白' : '夜间模式';
  localStorage.setItem('dualstudio-theme', t);
  try {
    const frame = $('mojianFrame');
    if (frame?.contentWindow && state.mojianFrameLoaded) {
      frame.contentWindow.postMessage({ type: 'dualstudio-theme', theme: t }, window.location.origin);
    }
  } catch {}
}

// ── 顶部、双链路与本地模型 小抽屉 + 实时活动进度渲染 ───────────────────────────
function renderHealthChips() {
  const qqChip = $('chipQQ');
  qqChip.className = `chip ${state.qqProc?.running ? 'ok' : 'warn'}`;

  const snow = state.onebot || {};
  const snowChip = $('chipSnow');
  snowChip.className = `chip ${snow.wsConnected ? 'ok' : (snow.httpOk ? 'warn' : 'danger')}`;
  snowChip.title = snow.wsConnected ? `已连接 ${snow.wsUrl}` : (snow.lastError || '未连接');

  const llm = state.llm || {};
  const isDs = (llm.provider || getActiveLlmProvider()) === 'deepseek';
  const llmClass = llm.state === 'ready'
    ? 'ok'
    : ((llm.state === 'loading' || llm.state === 'warming' || llm.state === 'processing') ? 'warn' : 'danger');
  const llmChip = $('chipLlm');
  llmChip.className = `chip ${llmClass}`;

  const dsModel = state.config?.llm?.deepseek?.model || 'deepseek-flash';
  const qqRouteShort = isDs ? (dsModel.includes('pro') ? 'DS Pro' : 'DeepSeek') : '本地模型';

  const loc = state.local35b || {};
  const act = loc.activity || (loc.state === 'offline' ? 'off' : 'idle');
  const mode = loc.mode || (loc.state === 'offline' ? 'off' : (isDs ? 'writing' : 'qq_local'));
  const isBusy = act === 'loading' || act === 'restoring' || act === 'prefilling' || act === 'generating';
  const isReady = loc.state === 'ready';
  const locClass = isReady ? 'ok' : (isBusy ? 'warn' : '');

  const shortTagMap = {
    off: '已关闭',
    loading: '装载中',
    restoring: '恢复快照',
    prefilling: loc.progressPct ? `读上下文 ${loc.progressPct}%` : '读上下文',
    generating: '创作中',
    idle: mode === 'qq_local' ? 'QQ 本地' : '写作就绪',
  };
  const shortTag = shortTagMap[act] || '已关闭';

  const chipLocal = $('chipLocal35b');
  if (chipLocal) chipLocal.className = `chip chip-btn ${locClass}`;
  const chipLocalLbl = $('chipLocal35bLabel');
  if (chipLocalLbl) chipLocalLbl.textContent = `本地 ${shortTag}`;

  const chipMj35b = $('chipMj35b');
  if (chipMj35b) chipMj35b.className = `chip chip-btn ${locClass}`;
  const chipMj35bLbl = $('chipMj35bLabel');
  if (chipMj35bLbl) chipMj35bLbl.textContent = `本地模型 · ${shortTag}`;

  const chipMjQQ = $('chipMjQQ');
  if (chipMjQQ) chipMjQQ.className = `chip ${llmClass}`;
  const chipMjQQLbl = $('chipMjQQLabel');
  if (chipMjQQLbl) chipMjQQLbl.textContent = `QQ ${qqRouteShort}`;

  const btnMjLaunch = $('btnMojianLaunch35b');
  if (btnMjLaunch) btnMjLaunch.classList.toggle('hidden', loc.state !== 'offline' || state.activeTab === 'mojian-write');

  // 左侧「DeepSeek」与「本地模型」小抽屉状态同步
  const dsDot = $('dsDot');
  if (dsDot) dsDot.className = `md-dot ${isDs ? (llmClass || 'ok') : 'off'}`;
  const dsHeadChip = $('dsHeadChip');
  if (dsHeadChip) dsHeadChip.textContent = dsModel.includes('pro') ? 'V4 Pro' : 'Flash';

  const mdDot = $('mdDot');
  if (mdDot) mdDot.className = `md-dot ${isReady ? 'ok' : (isBusy ? 'warn' : 'off')}`;
  const ram35b = Number(loc.ramUsedGB || 0);
  const ramFree = Number(loc.sysFreeRamGB || 0);
  if ($('mdRamChip')) $('mdRamChip').textContent = ram35b > 0.05 ? `${ram35b.toFixed(1)} GB` : '0 GB';
  if ($('drwRamFree')) $('drwRamFree').textContent = ramFree > 0 ? `${ramFree.toFixed(1)} GB` : '-- GB';

  // 三态按钮高亮
  document.querySelectorAll('#modelModeSeg .mm-btn').forEach((btn) => {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  // 抽屉内单行状态与进度条（不重复写内存数字）
  const drwActText = $('drwActText');
  const drwActTrack = $('drwActTrack');
  const drwActFill = $('drwActFill');
  const pct = Math.max(0.08, Math.min(1, (Number(loc.progressPct) || 0) / 100));
  if (drwActText) {
    drwActText.textContent = act === 'off' ? '已关闭' : shortTag;
  }
  if (drwActTrack && drwActFill) {
    drwActTrack.classList.toggle('hidden', !isBusy);
    drwActTrack.classList.toggle('active', isBusy);
    drwActFill.style.transform = `scaleX(${act === 'generating' ? 1 : pct})`;
  }

  // 把真实进度转发给写作台 iframe 内部的输入框右上角 60fps 进度条
  try {
    const frame = $('mojianFrame');
    if (frame?.contentWindow && state.mojianFrameLoaded) {
      frame.contentWindow.postMessage({ type: 'dualstudio-local-progress', data: loc }, window.location.origin);
    }
  } catch {}

  // 长文写作区顶部极简状态条（仅在关模型或装载入内存时显示；读上下文进度已移至输入框右上角）
  const msb = $('mojianStateBanner');
  const msbDot = $('msbDot');
  const msbText = $('msbText');
  const msbBtn = $('btnMsbStart35b');
  const msbTrack = $('msbTrack');
  const msbFill = $('msbFill');
  if (msb && msbDot && msbText && msbBtn && msbTrack && msbFill) {
    if (loc.state === 'offline') {
      msb.classList.remove('hidden');
      msbDot.className = 'msb-dot';
      msbText.textContent = '本地模型 已关闭';
      msbBtn.classList.remove('hidden');
      msbTrack.classList.add('hidden');
    } else if (act === 'loading') {
      msb.classList.remove('hidden');
      msbDot.className = 'msb-dot warn';
      msbText.textContent = loc.activityText || '正在装载本地模型…';
      msbBtn.classList.add('hidden');
      msbTrack.classList.remove('hidden');
      msbFill.style.transform = `scaleX(${pct})`;
    } else {
      msb.classList.add('hidden');
    }
  }

  $('ovQqLogin').textContent = snow.selfId
    ? `QQ ${snow.selfNickname || ''} (${snow.selfId})`
    : (snow.wsConnected ? 'OneBot 已连' : 'OneBot 未连接');
}

function getActiveLlmProvider() {
  return state.config?.llm?.provider === 'deepseek' ? 'deepseek' : 'local';
}

function fmtYuan(val) {
  const n = Number(val) || 0;
  if (n >= 1) return `¥${n.toFixed(2)}`;
  if (n >= 0.01) return `¥${n.toFixed(3)}`;
  return `¥${n.toFixed(4)}`;
}

function applyLlmProviderUI(provider) {
  const isDs = provider === 'deepseek';
  document.querySelectorAll('#llmProviderSeg .seg-btn').forEach((btn) => {
    const active = btn.dataset.llmProvider === (isDs ? 'deepseek' : 'local');
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  $('localConnFields')?.classList.toggle('hidden', isDs);
  $('dsConnFields')?.classList.toggle('hidden', !isDs);
  $('dsBillingBlock')?.classList.toggle('hidden', !isDs);
  $('btnLaunchLlm')?.classList.toggle('hidden', isDs);
  const hasDsKey = Boolean(state.config?.llm?.deepseek?.apiKeyMasked);
  $('dsSetupHint')?.classList.toggle('hidden', !(isDs && !hasDsKey));
  const sub = $('sandboxSub');
  if (sub) {
    sub.textContent = isDs ? '仅测试，不发 QQ（支持贴图识图）' : '仅测试，不发 QQ';
  }
  const loadLabel = $('ovLoadTimeLabel');
  if (loadLabel) loadLabel.textContent = isDs ? '运行' : '装载 / 运行';
  const chipLabel = $('chipLlmLabel');
  if (chipLabel) {
    const dsModel = state.config?.llm?.deepseek?.model || 'deepseek-flash';
    chipLabel.textContent = isDs ? (dsModel.includes('pro') ? 'DS Pro' : 'DS Flash') : '本地模型';
  }
}

function renderBillingCard() {
  const b = state.billing;
  if (!b) return;
  const isPeak = Boolean(b.isPeakNow);
  const tierChip = $('dsTierChip');
  const tierLabel = $('dsTierLabel');
  if (tierChip && tierLabel) {
    tierChip.className = `chip ${isPeak ? 'warn' : 'ok'}`;
    tierLabel.textContent = isPeak ? '高峰时段' : '空闲时段 · 5折';
  }

  const bal = b.balance;
  if (bal && bal.ok) {
    const sym = bal.currency === 'USD' ? '$' : '¥';
    $('dsBalanceVal').textContent = `${sym}${bal.totalBalance}`;
    $('dsBalanceSub').textContent = `充值 ${sym}${bal.toppedUpBalance} · 赠送 ${sym}${bal.grantedBalance}`;
  } else {
    $('dsBalanceVal').textContent = '--';
    $('dsBalanceSub').textContent = state.config?.llm?.deepseek?.apiKeyMasked ? '点「查余额」获取实时余额' : '填写密钥后可查余额';
  }

  $('dsTodayCost').textContent = fmtYuan(b.today?.costYuan);
  $('dsTodayCalls').textContent = `${b.today?.calls || 0} 次`;
  const drwBalBtn = $('btnDrwDsBal');
  if (drwBalBtn) {
    if (bal && bal.ok) {
      const sym = bal.currency === 'USD' ? '$' : '¥';
      drwBalBtn.textContent = `余 ${sym}${bal.totalBalance} · 今 ${fmtYuan(b.today?.costYuan)}`;
    } else {
      drwBalBtn.textContent = `今日 ${fmtYuan(b.today?.costYuan)}`;
    }
  }
  $('dsMonthCost').textContent = fmtYuan(b.month?.costYuan);
  $('dsMonthCalls').textContent = `${b.month?.calls || 0} 次调用`;
  $('dsTotalCost').textContent = fmtYuan(b.total?.costYuan);
  $('dsTotalCalls').textContent = `${b.total?.calls || 0} 次 · 命中 ${b.total?.hitRate ?? 0}%`;

  $('dsTokHit').textContent = (b.total?.cacheHit || 0).toLocaleString();
  $('dsTokMiss').textContent = (b.total?.cacheMiss || 0).toLocaleString();
  $('dsTokOut').textContent = (b.total?.output || 0).toLocaleString();

  const off = b.rates?.offPeak || { hit: 0.02, miss: 1, output: 4 };
  const pk = b.rates?.peak || { hit: 0.04, miss: 2, output: 8 };
  $('dsRateNote').textContent = `${b.activeModel || 'deepseek-flash'}（元 / 百万 Token）：空闲 命中 ¥${off.hit.toFixed(2)} · 未命中 ¥${off.miss.toFixed(2)} · 输出 ¥${off.output.toFixed(2)}｜高峰 命中 ¥${pk.hit.toFixed(2)} · 未命中 ¥${pk.miss.toFixed(2)} · 输出 ¥${pk.output.toFixed(2)}`;

  const srcMap = { qq: 'QQ', sandbox: '沙盒', proactive: '主动', proactive_preview: '演练', warmup: '预热', chat: '对话' };
  const list = $('dsRecentList');
  const recent = Array.isArray(b.recent) ? b.recent : [];
  if (!recent.length) {
    list.innerHTML = '<div class="muted-note">暂无 DeepSeek 调用记录</div>';
  } else {
    list.innerHTML = recent.map((r) => `
      <div class="billing-row num">
        <span class="bt">${fmtTime(r.at)}</span>
        <span class="bm">${esc(srcMap[r.source] || r.source)} · ${r.peak ? '高峰' : '空闲'} · 命中 ${r.cacheHit.toLocaleString()} / 未命中 ${r.cacheMiss.toLocaleString()} / 输出 ${r.output.toLocaleString()}</span>
        <span class="bc">${fmtYuan(r.costYuan)}</span>
      </div>
    `).join('');
  }
}

function renderLlmCard() {
  const llm = state.llm || {};
  const isDs = (llm.provider || getActiveLlmProvider()) === 'deepseek';
  const mapState = {
    offline: isDs ? (llm.lastError || '未配置 API Key') : '离线（未启动或无法访问）',
    loading: `正在装载模型（已耗时 ${fmtDuration(llm.loadingElapsedMs)}）`,
    warming: '正在预热 KV 缓存…',
    ready: isDs ? '云端就绪 · 待命中' : '已就绪 · 待命中',
    processing: '正在生成回复…',
  };
  $('ovLlmState').textContent = mapState[llm.state] || llm.state || '--';
  $('ovModelName').textContent = llm.modelName || llm.baseUrl || '--';
  $('ovModelName').title = llm.modelPath || llm.baseUrl || '';

  const upStr = llm.uptimeMs ? `已稳跑 ${fmtDuration(llm.uptimeMs)}` : '未运行';
  if (isDs) {
    $('ovLoadTime').textContent = `DeepSeek 云端 API / ${upStr}`;
  } else {
    const loadStr = llm.loadDurationMs ? `装载 ${fmtDuration(llm.loadDurationMs)}` : '装载耗时：跟随已有服务';
    $('ovLoadTime').textContent = `${loadStr} / ${upStr}`;
  }

  $('ovWarmup').textContent = llm.lastWarmupAt
    ? `${fmtTime(llm.lastWarmupAt)} · ${(llm.lastWarmupMs / 1000).toFixed(1)}s (${llm.lastWarmupTokens} tok)`
    : (isDs ? '云端自动前缀缓存（也可点右上角预热）' : '尚未预热（建议轮转后点一次预热）');

  if (llm.lastMetrics) {
    const m = llm.lastMetrics;
    const costSuffix = typeof m.costYuan === 'number' ? ` · 本轮 ${fmtYuan(m.costYuan)}` : '';
    $('ovPerf').textContent = `命中 ${m.hitRate}% (${m.cacheN}/${m.totalPrompt}) · ${m.tokPerSec} tok/s · ${(m.totalMs / 1000).toFixed(2)}s${costSuffix}`;
  } else {
    $('ovPerf').textContent = '暂无本轮推理数据';
  }
}

function renderSessionViews() {
  const sess = state.session;
  if (!sess) return;
  const ctx = sess.context || { usedTokens: 0, limit: 32768, percent: 0, level: 'ok', turns: 0, prefixTokens: 0 };

  $('sidebarRoleName').textContent = `角色：${sess.roleName || '--'}`;
  $('topCtxText').textContent = `${ctx.usedTokens.toLocaleString()} / ${ctx.limit.toLocaleString()} (${ctx.percent}%)`;
  const bar = $('topCtxBar');
  bar.style.width = `${Math.min(100, ctx.percent)}%`;
  bar.className = `progress-fill${ctx.level === 'ok' ? '' : ' ' + ctx.level}`;

  $('ovCtxDetail').textContent = `${ctx.percent}% · ${ctx.usedTokens.toLocaleString()} / ${ctx.limit.toLocaleString()} tok（前缀 ${ctx.prefixTokens.toLocaleString()} · 今日 ${ctx.turns} 轮）`;
  $('ovRotated').textContent = sess.isRotatedToday ? `已完成 (${sess.day})` : `待首条消息触发 (${sess.day || '未初始化'})`;
  $('ovProactive').textContent = `${sess.proactiveCountToday || 0} / ${state.config?.proactive?.dailyCap ?? 5} 次`;

  // 每日已注入记忆
  const dm = sess.dailyMemories || [];
  const dList = $('dailyMemList');
  if (!dm.length) {
    dList.innerHTML = '<div class="muted-note">当前会话暂无注入的每日记忆，可点击「立即轮转」刷新。</div>';
  } else {
    dList.innerHTML = dm.map((m) => `
      <div class="daily-mem-item">
        <div class="daily-mem-head">
          <span>${esc(m.kind || '记忆')} · ${m.source === 'recall' ? '关键词匹配' : '高保留度'}</span>
          <span class="num">保留度 ${Math.min(100, Math.round((m.retention ?? 1) * 100))}%</span>
        </div>
        <div>${esc(m.text)}</div>
      </div>
    `).join('');
  }

  // 轮转历史
  $('rotTodayBadge').textContent = sess.isRotatedToday ? `今日 ${sess.day} 已轮转` : `当前会话日期：${sess.day || '--'}`;
  const rHist = sess.rotationHistory || [];
  const rWrap = $('rotHistoryList');
  if (!rHist.length) {
    rWrap.innerHTML = '<div class="muted-note">暂无轮转记录</div>';
  } else {
    rWrap.innerHTML = rHist.map((r) => `
      <div class="rot-item">
        <div>
          <strong>${esc(r.day)}</strong> · <span class="muted-note">${esc(r.reason)}</span>
          <div class="muted-note">召回 ${r.recalledCount} 条记忆 · 前缀约 ${r.prefixTokens} tok · 同步新增 ${r.syncAdded || 0} 条</div>
        </div>
        <span class="muted-note num">${fmtTime(r.at)}</span>
      </div>
    `).join('');
  }

  // 今日实时对话流
  const msgs = sess.recentMessages || [];
  $('liveTurnCount').textContent = `${Math.floor(msgs.length / 2)} 轮`;
  const feed = $('liveChatFeed');
  if (!msgs.length) {
    feed.innerHTML = '<div class="empty-hint">今天还没有 QQ 对话记录。发一条 QQ 消息或在总览页试聊吧。</div>';
  } else {
    feed.innerHTML = msgs.map((m) => {
      const cls = m.role === 'user' ? 'user' : 'assistant';
      const items = Array.isArray(m.bubbles) && m.bubbles.length ? m.bubbles : [m.content || ''];
      const voices = Array.isArray(m.voices) ? m.voices : [];
      const meta = m.metrics
        ? `命中 ${m.metrics.hitRate}% · ${(m.metrics.totalMs / 1000).toFixed(2)}s · ${fmtTime(m.ts)}`
        : fmtTime(m.ts);
      const recallHtml = Array.isArray(m.recalled) && m.recalled.length
        ? `<div class="recall-note">动态召回：${m.recalled.map((r) => esc(r.text.slice(0, 36))).join(' / ')}</div>`
        : '';
      return `
        <div class="msg-group ${cls}">
          ${items.map((b) => `<div class="bubble">${esc(b)}</div>`).join('')}
          ${voices.map((v) => `<div class="bubble voice-tag">语音条：${esc(v)}</div>`).join('')}
          ${recallHtml}
          <div class="msg-sub">${esc(meta)}</div>
        </div>
      `;
    }).join('');
    feed.scrollTop = feed.scrollHeight;
  }
}

function renderLogs() {
  const box = $('ovLogs');
  box.innerHTML = state.logs.slice(-30).reverse().map((l) => `
    <div class="log-line ${esc(l.level || 'info')}">
      <span class="t">${esc(l.clock)}</span>
      <span>${esc(l.msg)}</span>
    </div>
  `).join('');
}

function fillConfigInputs() {
  const c = state.config;
  if (!c) return;
  $('cfgLlmUrl').value = c.llm?.baseUrl || '';
  $('cfgLlmKey').placeholder = c.llm?.apiKeyMasked ? `已保存 (${c.llm.apiKeyMasked})，留空不变` : '本机直连留空，跨局域网填 2006';
  const ds = c.llm?.deepseek || {};
  const dsModel = ds.model || 'deepseek-flash';
  const dsEffort = ['none', 'low', 'high', 'max'].includes(ds.reasoningEffort)
    ? ds.reasoningEffort
    : (ds.enableThinking ? 'high' : 'none');
  $('cfgDsBaseUrl').value = ds.baseUrl || 'https://api.deepseek.com';
  $('cfgDsModel').value = dsModel;
  $('cfgDsThinking').value = dsEffort;
  $('cfgDsCtxLimit').value = ds.ctxLimit ?? 131072;
  $('cfgDsKey').placeholder = ds.apiKeyMasked ? `已保存 (${ds.apiKeyMasked})` : 'sk-...';

  // 同步左侧 DeepSeek 小抽屉控件
  document.querySelectorAll('#dsDrwModelSeg .mm-btn').forEach((b) => {
    const active = b.dataset.dsModel === dsModel;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('#dsDrwEffortSeg .mm-btn').forEach((b) => {
    const active = b.dataset.effort === dsEffort;
    b.classList.toggle('active', active);
    b.setAttribute('aria-pressed', String(active));
  });
  if ($('chkDsVision')) $('chkDsVision').checked = ds.visionEnabled !== false;
  if ($('dsHeadChip')) $('dsHeadChip').textContent = dsModel.includes('pro') ? 'V4 Pro' : 'Flash';
  $('cfgWsUrl').value = c.qq?.wsUrl || '';
  $('cfgHttpUrl').value = c.qq?.httpUrl || '';
  applyLlmProviderUI(c.llm?.provider === 'deepseek' ? 'deepseek' : 'local');

  // 采样
  $('cfgThinking').value = String(Boolean(c.llm?.enableThinking));
  $('cfgTemp').value = c.llm?.temperature ?? 0.74;
  $('cfgDry').value = c.llm?.dryMultiplier ?? 0.8;
  $('cfgMaxTok').value = c.llm?.maxTokens ?? 260;

  // 轮转
  $('cfgDailyRotate').value = String(c.rotation?.dailyEnabled !== false);
  $('cfgAutoWarmup').value = String(c.llm?.autoWarmupOnRotate !== false);
  $('cfgDailyMemLimit').value = c.memory?.dailyRecallLimit ?? 12;
  $('cfgDynMemLimit').value = c.memory?.dynamicRecallLimit ?? 3;
  $('cfgDiaryDays').value = c.memory?.recentDiaryDays ?? 2;
  $('cfgOverflowPct').value = c.rotation?.autoContextThresholdPct ?? 85;

  // 语音 & 主动
  const voiceEnabled = c.voice?.enabled !== false;
  $('cfgVoiceEnabled').checked = voiceEnabled;
  $('voiceEnabledLabel').textContent = voiceEnabled ? '语音已开启' : '语音已关闭';
  const provider = c.voice?.provider === 'bailian' ? 'bailian' : 'minimax';
  const mm = c.voice?.minimax || {};
  const tempo = Number(c.voice?.tempoFactor ?? 1.0);
  $('cfgVoiceTempo').value = tempo.toFixed(2);
  $('cfgVoiceTempoRange').value = Math.min(1.55, Math.max(0.75, tempo));
  $('cfgVoiceTempoReadout').textContent = `${tempo.toFixed(2)}x`;

  const mmSpeed = Number(mm.speed ?? 1.0);
  $('cfgMinimaxSpeed').value = mmSpeed.toFixed(2);
  $('cfgMinimaxSpeedRange').value = Math.min(1.8, Math.max(0.5, mmSpeed));
  $('cfgMinimaxSpeedReadout').textContent = `${mmSpeed.toFixed(2)}x`;

  const mmPitch = Math.round(Number(mm.pitch ?? 0));
  $('cfgMinimaxPitch').value = String(mmPitch);
  $('cfgMinimaxPitchRange').value = String(Math.max(-12, Math.min(12, mmPitch)));
  $('cfgMinimaxPitchReadout').textContent = mmPitch > 0 ? `+${mmPitch}` : String(mmPitch);

  $('cfgMinimaxEmotion').value = mm.emotion || '';
  $('cfgMinimaxNoise').checked = mm.needNoiseReduction !== false;
  $('cfgMinimaxNorm').checked = mm.needVolumeNormalization !== false;
  $('cfgMinimaxBaseUrl').value = mm.baseUrl || 'https://api.minimaxi.com';
  $('cfgMinimaxGroupId').value = mm.groupId || '';
  const mmModelSel = $('cfgMinimaxModel');
  const mmModelVal = mm.model || 'speech-2.8-hd';
  if (![...mmModelSel.options].some((o) => o.value === mmModelVal)) {
    const opt = document.createElement('option');
    opt.value = mmModelVal;
    opt.textContent = mmModelVal;
    mmModelSel.appendChild(opt);
  }
  mmModelSel.value = mmModelVal;
  $('cfgMinimaxKey').placeholder = mm.apiKeyMasked
    ? `已保存 (${mm.apiKeyMasked})，留空不变`
    : '粘贴海螺开放平台 MiniMax API Key';

  $('cfgVoiceMaxChars').value = c.voice?.maxChars ?? 60;
  $('cfgVoiceInstruction').value = c.voice?.bailian?.instruction || '';
  $('cfgBailianBaseUrl').value = c.voice?.bailian?.baseUrl || '';
  $('cfgBailianModel').value = c.voice?.bailian?.model || 'qwen-audio-3.1-tts-flash';
  $('cfgBailianKey').placeholder = c.voice?.bailian?.apiKeyMasked
    ? `已保存 (${c.voice.bailian.apiKeyMasked})，留空不变`
    : '填写阿里云百炼 API Key';
  state.voiceKeywords = Array.isArray(c.voice?.triggerKeywords) ? [...c.voice.triggerKeywords] : [];
  applyVoiceProviderUI(provider);
  renderVoiceKeywords();
  renderActiveVoiceBanner();

  $('cfgProactiveEnabled').value = String(c.proactive?.enabled !== false);
  $('cfgSkipBusy').value = String(c.proactive?.skipWhenLlmBusy !== false);
  $('cfgProactiveCap').value = c.proactive?.dailyCap ?? 5;
  $('cfgProactiveIdle').value = c.proactive?.idleMinMinutes ?? 45;
  $('cfgCheckMin').value = c.proactive?.checkMinMinutes ?? 30;
  $('cfgCheckMax').value = c.proactive?.checkMaxMinutes ?? 60;
  const prob = Number(c.proactive?.probability ?? 0.35);
  $('cfgProactiveProb').value = prob;
  $('cfgProactiveProbRange').value = Math.min(1, Math.max(0.05, prob));
  $('cfgProactiveProbReadout').textContent = `${Math.round(prob * 100)}%`;
  $('cfgQuietStart').value = c.proactive?.quietStartHour ?? 1;
  $('cfgQuietEnd').value = c.proactive?.quietEndHour ?? 8;
  $('cfgDebounceMs').value = c.qq?.debounceMs ?? 10000;
  $('cfgAllowPrivate').value = (c.qq?.allowPrivate || []).join(', ');
  renderQuietTimeline();

  // 暂停开关 & 关窗自动卸载本地模型 开关
  const paused = Boolean(c.ui?.paused);
  const pill = $('btnTogglePause');
  if (pill) pill.classList.toggle('paused', paused);
  if ($('pauseText')) $('pauseText').textContent = paused ? 'QQ 已暂停' : 'QQ 回复中';
  if ($('chkAutoUnload35b')) {
    $('chkAutoUnload35b').checked = c.local35b?.autoUnloadOnWindowClose !== false;
  }
}

function renderMemStats(st) {
  if (!st) return;
  state.memoryStats = st;
  $('navMemCount').textContent = st.total ?? '--';
  $('ovMemTotal').textContent = st.total ?? '--';
  $('msTotal').textContent = st.total ?? 0;
  $('msActive').textContent = st.active ?? 0;
  $('msFading').textContent = st.fading ?? 0;
  $('msDormant').textContent = st.dormant ?? 0;
}

// ── 加载数据 ──────────────────────────────────────────────────────────────────
async function loadOverview() {
  const data = await api('/api/overview');
  state.config = data.config;
  state.llm = data.llm;
  state.local35b = data.local35b || null;
  state.billing = data.billing || null;
  state.onebot = data.onebot;
  state.qqProc = data.qqProc;
  state.session = data.session;
  state.proactiveStatus = data.proactiveStatus || null;
  state.voiceProfiles = Array.isArray(data.voiceProfiles) ? data.voiceProfiles : [];
  state.logs = data.logs || [];

  const savedTheme = localStorage.getItem('dualstudio-theme') || data.config?.ui?.theme || 'light';
  applyTheme(savedTheme);

  fillConfigInputs();
  renderHealthChips();
  renderLlmCard();
  renderBillingCard();
  renderSessionViews();
  renderVoiceProfiles();
  renderProactiveStatus();
  renderMemStats(data.memoryStats);
  renderLogs();

  if (!state.bootWorkspaceApplied) {
    state.bootWorkspaceApplied = true;
    const qp = new URLSearchParams(window.location.search);
    const qTab = qp.get('tab');
    const qWs = qp.get('ws');
    if (typeof window.__setDualStudioWorkspace === 'function') {
      if (qTab === 'mojian-templates' || qTab === 'mojian-write') {
        window.__setDualStudioWorkspace('mojian', qTab);
      } else if (qWs === 'mojian') {
        window.__setDualStudioWorkspace('mojian', 'mojian-write');
      } else if (qTab && TAB_TITLES[qTab]) {
        window.__setDualStudioWorkspace('qq', qTab);
      } else {
        // 开机/每次新打开默认落到 聊天助手（DeepSeek 云端直连，不自动拉起本地模型）
        window.__setDualStudioWorkspace('qq', 'overview');
      }
    }
  }
  finishLaunchSplash();
}

// ── 启动欢迎动画生命周期控制器 ────────────────────────────────────────────────
const __splashStartAt = performance.now();
let __splashFinished = false;
function setSplashProgress(ratio, text) {
  const bar = $('splashBar');
  const st = $('splashStatus');
  if (bar) bar.style.transform = `scaleX(${Math.max(0.08, Math.min(1, ratio))})`;
  if (st && text) st.textContent = text;
}
function finishLaunchSplash() {
  if (__splashFinished) return;
  __splashFinished = true;
  const el = $('launchSplash');
  if (!el || document.documentElement.classList.contains('skip-splash')) return;
  const isDs = state.config?.llm?.provider === 'deepseek';
  const locOn = state.local35b?.state && state.local35b.state !== 'offline';
  setSplashProgress(1, locOn ? '双栖创作台已就绪 · 本地模型 在线' : (isDs ? 'DeepSeek 云端已就绪 · 本地模型 待命' : '欢迎回来'));
  const elapsed = performance.now() - __splashStartAt;
  const wait = Math.max(220, 920 - elapsed);
  setTimeout(() => {
    el.classList.add('done');
    try { sessionStorage.setItem('dualstudio-splashed', '1'); } catch {}
    setTimeout(() => { el.style.display = 'none'; }, 340);
  }, wait);
}
if (!document.documentElement.classList.contains('skip-splash')) {
  requestAnimationFrame(() => setSplashProgress(0.58, '正在同步 DeepSeek 与工作台状态…'));
  setTimeout(() => finishLaunchSplash(), 2600);
}

// ── 语音块工坊、音色库与主动搭话实时仪 ───────────────────────────────────────
function getActiveVoiceProvider() {
  return state.config?.voice?.provider === 'bailian' ? 'bailian' : 'minimax';
}

function getProviderActiveVoiceId(provider = getActiveVoiceProvider()) {
  return provider === 'bailian'
    ? (state.config?.voice?.bailian?.voice || '')
    : (state.config?.voice?.minimax?.voice || '');
}

function applyVoiceProviderUI(provider) {
  const isMinimax = provider !== 'bailian';
  document.querySelectorAll('#voiceProviderSeg .seg-btn').forEach((btn) => {
    const active = btn.dataset.provider === (isMinimax ? 'minimax' : 'bailian');
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  $('minimaxTuningFields')?.classList.toggle('hidden', !isMinimax);
  $('bailianTuningFields')?.classList.toggle('hidden', isMinimax);
  $('minimaxApiDetails')?.classList.toggle('hidden', !isMinimax);
  $('bailianApiDetails')?.classList.toggle('hidden', isMinimax);
  $('minimaxPresetRow')?.classList.toggle('hidden', !isMinimax);
  $('enrollVoiceInstField')?.classList.toggle('hidden', isMinimax);
  $('enrollMetaGrid')?.classList.toggle('two-col', !isMinimax);

  const step2 = $('enrollStep2Label');
  if (step2) step2.textContent = isMinimax ? '2. MiniMax 声音复刻并激活' : '2. 百炼声音复刻';
  const sub = $('dropzoneSubText');
  if (sub) {
    sub.textContent = isMinimax
      ? '支持 WAV / MP3 / M4A / OGG / FLAC / WEBM，MiniMax 建议 10 秒–3 分钟清晰人声（自动降噪，支持多段合并）'
      : '支持 WAV / MP3 / M4A / OGG / FLAC / WEBM，建议 5–20 秒清晰人声（可一次拖入多个片段合并）';
  }
  const syncBtn = $('btnSyncCloudVoices');
  if (syncBtn && !syncBtn.disabled) syncBtn.textContent = isMinimax ? '同步 MiniMax 云端' : '同步百炼云端';
  const idLabel = $('importVoiceIdLabel');
  if (idLabel) idLabel.textContent = isMinimax ? 'MiniMax Voice ID' : '百炼 Voice ID';
  const idInput = $('importVoiceId');
  if (idInput) idInput.placeholder = isMinimax ? '如 voice_xxx 或官方音色 ID' : 'qwen-audio-3.1-tts-flash-...';

  // 若切换到 MiniMax 且尚未填写 API Key，自动展开密钥面板并给出明确引导
  const hasMinimaxKey = Boolean(state.config?.voice?.minimax?.apiKeyMasked);
  const setupHint = $('voiceSetupHint');
  if (isMinimax && !hasMinimaxKey) {
    const det = $('minimaxApiDetails');
    if (det) det.open = true;
    if (setupHint) {
      setupHint.textContent = '还差最后一步：去海螺开放平台（platform.minimaxi.com）创建 API Key 填到下方「MiniMax 接口与密钥设置」并保存，然后在音色库点击「装载到 MiniMax」即可一键复刻并启用！';
      setupHint.classList.remove('hidden');
    }
  } else if (setupHint) {
    setupHint.classList.add('hidden');
  }
}

function updateActiveTempoReadout() {
  const provider = getActiveVoiceProvider();
  const badge = $('activeVoiceTempoBadge');
  if (!badge) return;
  if (provider === 'minimax') {
    const speed = Number($('cfgMinimaxSpeed')?.value ?? state.config?.voice?.minimax?.speed ?? 1.0);
    const pitch = Math.round(Number($('cfgMinimaxPitch')?.value ?? state.config?.voice?.minimax?.pitch ?? 0));
    const pStr = pitch > 0 ? `+${pitch}` : String(pitch);
    badge.textContent = `音高 ${pStr} · ${speed.toFixed(2)}x`;
  } else {
    const tempo = Number($('cfgVoiceTempo')?.value ?? state.config?.voice?.tempoFactor ?? 1.0);
    badge.textContent = `${tempo.toFixed(2)}x`;
  }
}

function renderActiveVoiceBanner() {
  const provider = getActiveVoiceProvider();
  const voiceId = getProviderActiveVoiceId(provider);
  const model = provider === 'bailian'
    ? (state.config?.voice?.bailian?.model || 'qwen-audio-3.1-tts-flash')
    : (state.config?.voice?.minimax?.model || 'speech-2.8-hd');
  const engineLabel = provider === 'bailian' ? '百炼' : 'MiniMax';
  const match = state.voiceProfiles.find((p) => p.voiceId && p.voiceId === voiceId && (!p.provider || p.provider === provider));
  $('activeVoiceName').textContent = match ? match.name : (voiceId ? `当前 ${engineLabel} 音色` : `尚未选择 ${engineLabel} 音色`);
  $('activeVoiceId').textContent = voiceId || (
    provider === 'minimax'
      ? '填写下方 MiniMax Key 后，在音色库点「装载到 MiniMax」或点「导入 / 预置音色」快速试听'
      : '请拖入语音块装载全新音色，或在音色库中选择'
  );
  $('activeVoiceModel').textContent = `${engineLabel} · ${model}`;
  updateActiveTempoReadout();
}

function renderVoiceKeywords() {
  const box = $('voiceKeywordTags');
  if (!box) return;
  if (!state.voiceKeywords.length) {
    box.innerHTML = '<span class="muted-note">暂无触发词，仅在角色主动写 [VOICE:...] 时发语音</span>';
    return;
  }
  box.innerHTML = state.voiceKeywords.map((kw, idx) => `
    <span class="kw-chip">
      <span>${esc(kw)}</span>
      <button type="button" data-kw-idx="${idx}" aria-label="移除关键词 ${esc(kw)}">×</button>
    </span>
  `).join('');
}

function renderVoiceProfiles() {
  renderActiveVoiceBanner();
  const list = $('voiceProfileList');
  if (!list) return;
  const activeProvider = getActiveVoiceProvider();
  const activeVoiceId = getProviderActiveVoiceId(activeProvider);
  const targetEngineLabel = activeProvider === 'bailian' ? '百炼' : 'MiniMax';
  if (!state.voiceProfiles.length) {
    list.innerHTML = '<div class="muted-note">音色库为空，在上方拖入语音块即可装载全新音色。</div>';
    return;
  }
  list.innerHTML = state.voiceProfiles.map((p) => {
    const pProvider = p.provider || (p.voiceId ? 'bailian' : '');
    const isActive = Boolean(p.voiceId && p.voiceId === activeVoiceId && pProvider === activeProvider);
    const isPending = p.status !== 'ready' || !p.voiceId;
    const badgeCls = isActive ? 'active' : (isPending ? 'pending' : 'ready');
    const badgeText = isActive ? '当前使用' : (isPending ? '待装载' : '已就绪');
    const providerTag = pProvider === 'minimax' ? 'MiniMax' : (pProvider === 'bailian' ? '百炼' : '本地样本');
    const sourceLabel = p.sampleDurationSec
      ? `${p.sampleDurationSec}s 参考语音块${p.clipCount > 1 ? ` (${p.clipCount}段拼接)` : ''}`
      : (p.source === 'cloud_sync' ? `${providerTag}云端同步` : p.source === 'manual_import' ? '手动导入 / 官方预置' : `${providerTag}预置音色`);
    const idShort = p.voiceId ? p.voiceId : `可直接点击「装载到 ${targetEngineLabel}」一键复刻`;
    const canCloneToActive = Boolean(!isPending && p.sampleFile && pProvider && pProvider !== activeProvider);
    return `
      <div class="vp-row${isActive ? ' active' : ''}" data-vp-id="${esc(p.id)}">
        <div class="vp-info">
          <div class="vp-title-line">
            <span class="vp-name">${esc(p.name)}</span>
            <span class="vp-badge provider">${esc(providerTag)}</span>
            <span class="vp-badge ${badgeCls}">${badgeText}</span>
          </div>
          <div class="vp-meta num">${esc(sourceLabel)} · <span class="mono">${esc(idShort)}</span></div>
          ${p.lastError ? `<div class="vp-err">${esc(p.lastError)}</div>` : ''}
        </div>
        <div class="vp-actions">
          ${p.sampleFile ? '<button class="btn subtle sm act-play-sample" type="button">听原声</button>' : ''}
          ${isPending && p.sampleFile ? `<button class="btn primary sm act-reenroll" type="button">装载到 ${esc(targetEngineLabel)}</button>` : ''}
          ${canCloneToActive ? `<button class="btn subtle sm act-reenroll" type="button">克隆到 ${esc(targetEngineLabel)}</button>` : ''}
          ${!isPending ? '<button class="btn subtle sm act-audition-vp" type="button">试听</button>' : ''}
          ${!isPending && !isActive ? '<button class="btn secondary sm act-use-vp" type="button">设为当前</button>' : ''}
          <button class="btn danger sm act-del-vp" type="button">删</button>
        </div>
      </div>
    `;
  }).join('');
}

async function refreshVoiceTabData() {
  try {
    const data = await api('/api/voice/profiles');
    state.voiceProfiles = data.profiles || [];
    state.proactiveStatus = data.proactiveStatus || state.proactiveStatus;
    renderVoiceProfiles();
    renderProactiveStatus();
  } catch {}
}

function renderQuietTimeline() {
  const qs = Number($('cfgQuietStart')?.value ?? state.config?.proactive?.quietStartHour ?? 1);
  const qe = Number($('cfgQuietEnd')?.value ?? state.config?.proactive?.quietEndHour ?? 8);
  const pad = (n) => String(Math.max(0, Math.min(23, Number(n) || 0))).padStart(2, '0');
  const nowH = new Date().getHours();
  const label = $('quietRangeLabel');
  if (label) label.textContent = qs === qe ? '全天允许主动' : `免打扰 ${pad(qs)}:00 – ${pad(qe)}:00`;
  const box = $('quietTimeline');
  if (!box) return;
  let html = '';
  for (let h = 0; h < 24; h++) {
    const isQuiet = qs === qe ? false : (qs < qe ? (h >= qs && h < qe) : (h >= qs || h < qe));
    const isNow = h === nowH;
    const tip = `${pad(h)}:00 · ${isQuiet ? '夜间免打扰' : '活跃时段'}${isNow ? '（当前）' : ''}`;
    html += `<div class="qt-cell${isQuiet ? ' quiet' : ''}${isNow ? ' now' : ''}" title="${tip}"></div>`;
  }
  box.innerHTML = html;
}

function renderProactiveStatus() {
  renderQuietTimeline();
  const st = state.proactiveStatus;
  if (!st) return;
  const chip = $('proactiveReadyChip');
  const txt = $('proactiveReadyText');
  if (chip && txt) {
    chip.className = `chip ${st.ready ? 'ok' : (st.enabled && !st.paused ? 'warn' : '')}`;
    txt.textContent = st.blockingReason || (st.ready ? '已就绪' : '待命中');
  }
  $('prStatCount').textContent = `${st.countToday ?? 0} / ${st.dailyCap ?? 5} 次`;
  $('prStatIdle').textContent = `${st.idleMinutes ?? 0} 分钟`;
  const remainMs = st.nextCheckAt ? Math.max(0, st.nextCheckAt - Date.now()) : 0;
  $('prStatNext').textContent = st.enabled && remainMs > 0
    ? `约 ${Math.max(1, Math.ceil(remainMs / 60000))} 分钟后`
    : (st.enabled ? '即将巡检' : '未启用');
}

function setEnrollStep(stepNum) {
  document.querySelectorAll('#enrollSteps .step-pill').forEach((el) => {
    const n = Number(el.dataset.step);
    el.classList.toggle('done', stepNum > n);
    el.classList.toggle('active', stepNum === n);
  });
}

function showEnrollFeedback(msg, tone = 'ok') {
  const box = $('enrollFeedback');
  if (!msg) {
    box.classList.add('hidden');
    return;
  }
  box.className = `feedback-banner ${tone}`;
  box.textContent = msg;
  box.classList.remove('hidden');
}

function drawMiniWaveform(canvas, peaks) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const bars = peaks && peaks.length ? peaks : Array.from({ length: 28 }, (_, i) => 0.25 + 0.45 * Math.abs(Math.sin(i * 0.6)));
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#2d6a5b';
  ctx.fillStyle = accent;
  const step = w / bars.length;
  const barW = Math.max(2, step - 1.5);
  for (let i = 0; i < bars.length; i++) {
    const amp = Math.max(0.12, Math.min(1, bars[i]));
    const bh = Math.max(3, amp * (h - 4));
    const x = i * step;
    const y = (h - bh) / 2;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x, y, barW, bh, 2) : ctx.fillRect(x, y, barW, bh);
    ctx.fill();
  }
}

async function decodeClipMeta(file) {
  const arrBuf = await file.arrayBuffer();
  const bytes = new Uint8Array(arrBuf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  const base64 = btoa(binary);
  let durationSec = 0;
  let peaks = [];
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      const ctx = new AudioCtx();
      const decoded = await ctx.decodeAudioData(arrBuf.slice(0));
      durationSec = Number(decoded.duration.toFixed(1));
      const ch = decoded.getChannelData(0);
      const count = 28;
      const block = Math.max(1, Math.floor(ch.length / count));
      for (let i = 0; i < count; i++) {
        let max = 0;
        const start = i * block;
        const end = Math.min(ch.length, start + block);
        for (let j = start; j < end; j += Math.max(1, Math.floor(block / 64))) {
          const v = Math.abs(ch[j]);
          if (v > max) max = v;
        }
        peaks.push(max);
      }
      const peakMax = Math.max(0.05, ...peaks);
      peaks = peaks.map((p) => p / peakMax);
      void ctx.close().catch(() => {});
    }
  } catch {}
  return {
    uid: `clip_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    fileName: file.name || '录音语音块.webm',
    sizeBytes: file.size || bytes.length,
    durationSec,
    base64,
    objectUrl: URL.createObjectURL(file),
    peaks,
  };
}

function renderStagedClips() {
  const wrap = $('stagedClipsWrap');
  const list = $('stagedClipsList');
  if (!state.stagedClips.length) {
    wrap.classList.add('hidden');
    setEnrollStep(0);
    return;
  }
  wrap.classList.remove('hidden');
  const totalSec = state.stagedClips.reduce((acc, c) => acc + (c.durationSec || 0), 0);
  const totalKB = Math.round(state.stagedClips.reduce((acc, c) => acc + (c.sizeBytes || 0), 0) / 1024);
  $('stagedSummary').textContent = `已放入 ${state.stagedClips.length} 个语音块 · ${totalSec > 0 ? `合计约 ${totalSec.toFixed(1)} 秒 · ` : ''}${totalKB} KB${state.stagedClips.length > 1 ? '（装载时将自动拼接）' : ''}`;

  list.innerHTML = state.stagedClips.map((c) => {
    const playing = state.playingClipUid === c.uid;
    return `
      <div class="clip-row" data-clip-uid="${esc(c.uid)}">
        <button class="clip-play-btn act-play-clip" type="button" aria-label="试听语音块 ${esc(c.fileName)}">
          ${playing
            ? '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>'
            : '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>'}
        </button>
        <div class="clip-info">
          <div class="clip-name">${esc(c.fileName)}</div>
          <div class="clip-meta num">${c.durationSec ? `${c.durationSec}s · ` : ''}${Math.round(c.sizeBytes / 1024)} KB</div>
        </div>
        <canvas class="clip-wave" width="110" height="28" data-wave-uid="${esc(c.uid)}"></canvas>
        <button class="btn subtle sm act-remove-clip" type="button">移除</button>
      </div>
    `;
  }).join('');

  for (const c of state.stagedClips) {
    const cv = list.querySelector(`canvas[data-wave-uid="${c.uid}"]`);
    drawMiniWaveform(cv, c.peaks);
  }

  if (!$('enrollVoiceName').value.trim()) {
    const baseName = state.stagedClips[0].fileName.replace(/\.[^.]+$/, '').slice(0, 16);
    $('enrollVoiceName').value = baseName || '新装载音色';
  }
}

async function addFilesToStagedClips(fileList) {
  const files = Array.from(fileList || []).filter((f) => f && f.size > 0);
  if (!files.length) return;
  showEnrollFeedback('', 'ok');
  for (const f of files) {
    if (state.stagedClips.length >= 8) {
      toast('单次最多放入 8 个语音块', true);
      break;
    }
    if (f.size > 20 * 1024 * 1024) {
      toast(`「${f.name}」超过 20MB 限制，已跳过`, true);
      continue;
    }
    const item = await decodeClipMeta(f);
    state.stagedClips.push(item);
  }
  renderStagedClips();
}

function stopLocalPreviewAudio() {
  if (state.previewAudio) {
    try { state.previewAudio.pause(); } catch {}
    state.previewAudio = null;
  }
  state.playingClipUid = null;
}

function clearStagedClips() {
  stopLocalPreviewAudio();
  for (const c of state.stagedClips) {
    if (c.objectUrl) URL.revokeObjectURL(c.objectUrl);
  }
  state.stagedClips = [];
  $('voiceFileInput').value = '';
  renderStagedClips();
}

async function loadPromptsTab() {
  const [rolesData, rulesData] = await Promise.all([api('/api/roles'), api('/api/prompt-rules')]);
  const sel = $('roleSelect');
  sel.innerHTML = rolesData.roles.map((r) => `<option value="${esc(r.name)}">${esc(r.name)} (${r.chars}字)</option>`).join('');
  sel.value = rolesData.active;
  $('roleEditor').value = rolesData.content || '';
  updateRoleStats();
  fillBackupSelect($('roleBackupSelect'), rolesData.backups);

  $('rulesEditor').value = rulesData.content || '';
  updateRulesStats();
  fillBackupSelect($('rulesBackupSelect'), rulesData.backups);
  state.promptsLoaded = true;
}

function fillBackupSelect(selectEl, backups = []) {
  selectEl.innerHTML = '<option value="">历史备份…</option>' + backups.map((b) =>
    `<option value="${esc(b.name)}">${fmtTime(b.mtime)} (${Math.round(b.size / 1024 * 10) / 10}KB)</option>`
  ).join('');
}

function updateRoleStats() {
  const t = $('roleEditor').value || '';
  $('roleStats').textContent = `${t.length} 字 · 约 ${estimateTokens(t)} tok`;
}

function updateRulesStats() {
  const t = $('rulesEditor').value || '';
  $('rulesStats').textContent = `${t.length} 字 · 约 ${estimateTokens(t)} tok`;
}

async function loadMemoriesTab(resetOffset = false) {
  if (resetOffset) state.memOffset = 0;
  const q = $('memSearch').value.trim();
  const kind = $('memKindFilter').value;
  const sort = $('memSort').value;
  const params = new URLSearchParams({ q, kind, sort, limit: String(state.memLimit), offset: String(state.memOffset) });
  const data = await api(`/api/memories?${params}`);
  renderMemStats(data.stats);
  state.memTotal = data.total;
  const tbody = $('memTableBody');

  if (!data.items.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted-note" style="text-align:center;padding:24px">没有匹配的记忆条目</td></tr>';
  } else {
    tbody.innerHTML = data.items.map((m) => {
      const pct = Math.min(100, Math.round((m.retention ?? 0) * 100));
      const isEdit = state.editingMemId === m.id;
      const emotions = (m.emotion || []).map((e) => e.tag).slice(0, 3).join(' · ');
      if (isEdit) {
        return `
          <tr data-id="${esc(m.id)}">
            <td>
              <select class="edit-kind">
                ${['对话', '约定', '喜好', '习惯'].map((k) => `<option value="${k}" ${m.kind === k ? 'selected' : ''}>${k}</option>`).join('')}
              </select>
            </td>
            <td><input type="text" class="edit-text" value="${esc(m.text)}"></td>
            <td class="num">${pct}%</td>
            <td>
              <select class="edit-heat">
                ${[1, 2, 3].map((h) => `<option value="${h}" ${m.heat === h ? 'selected' : ''}>热度 ${h}</option>`).join('')}
              </select>
            </td>
            <td class="num muted-note">${fmtDate(m.ts)}</td>
            <td>
              <button class="btn primary sm act-save-mem" type="button">保存</button>
              <button class="btn subtle sm act-cancel-mem" type="button">取消</button>
            </td>
          </tr>
        `;
      }
      return `
        <tr data-id="${esc(m.id)}">
          <td><span class="kind-tag">${esc(m.kind)}</span></td>
          <td>
            <div>${esc(m.text)}</div>
            ${emotions ? `<div class="muted-note" style="margin-top:2px">${esc(emotions)}</div>` : ''}
          </td>
          <td>
            <div class="ret-bar-wrap">
              <div class="ret-track"><div class="ret-fill" style="width:${pct}%"></div></div>
              <span class="num" style="width:34px;text-align:right">${pct}%</span>
            </div>
          </td>
          <td class="num">×${m.boosts || 0} / H${m.heat}</td>
          <td class="num muted-note">${fmtDate(m.ts)}</td>
          <td>
            <button class="btn subtle sm act-edit-mem" type="button">编辑</button>
            <button class="btn danger sm act-del-mem" type="button">删</button>
          </td>
        </tr>
      `;
    }).join('');
  }

  const start = data.total ? state.memOffset + 1 : 0;
  const end = Math.min(data.total, state.memOffset + data.items.length);
  $('memPager').innerHTML = `
    <span class="num">显示 ${start}–${end} / 共 ${data.total} 条</span>
    <div class="inline-actions">
      <button class="btn subtle sm" id="btnMemPrev" ${state.memOffset <= 0 ? 'disabled' : ''}>上一页</button>
      <button class="btn subtle sm" id="btnMemNext" ${end >= data.total ? 'disabled' : ''}>下一页</button>
    </div>
  `;
  $('btnMemPrev')?.addEventListener('click', () => { state.memOffset = Math.max(0, state.memOffset - state.memLimit); void loadMemoriesTab(); });
  $('btnMemNext')?.addEventListener('click', () => { state.memOffset += state.memLimit; void loadMemoriesTab(); });
}

async function loadDiaryTab() {
  const data = await api('/api/diary/days');
  const sel = $('diaryDaySelect');
  if (!data.days.length) {
    sel.innerHTML = '<option value="">暂无日记</option>';
    $('diaryFeed').innerHTML = '<div class="empty-hint">暂无历史日记文件</div>';
    return;
  }
  sel.innerHTML = data.days.map((d) => `<option value="${esc(d.day)}">${esc(d.day)} (${d.lines} 条)</option>`).join('');
  await loadDiaryDay(data.days[0].day);
  state.diaryLoaded = true;
}

async function loadDiaryDay(day) {
  if (!day) return;
  const data = await api(`/api/diary/day?day=${encodeURIComponent(day)}`);
  const feed = $('diaryFeed');
  if (!data.entries.length) {
    feed.innerHTML = '<div class="empty-hint">当天没有记录</div>';
    return;
  }
  feed.innerHTML = data.entries.map((e) => `
    <div class="diary-row">
      <span class="time">${esc(e.time)}</span>
      <span class="who ${e.who === '他' ? 'he' : ''}">${esc(e.who)}</span>
      <span>${esc(e.text)}</span>
    </div>
  `).join('');
}

// ── SSE 实时事件 ──────────────────────────────────────────────────────────────
function connectSSE() {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', () => { $('sseState').textContent = '实时连接'; });
  es.addEventListener('llm', (e) => {
    state.llm = JSON.parse(e.data);
    renderHealthChips();
    renderLlmCard();
  });
  es.addEventListener('local35b', (e) => {
    state.local35b = JSON.parse(e.data);
    renderHealthChips();
  });
  es.addEventListener('billing', (e) => {
    state.billing = JSON.parse(e.data);
    renderBillingCard();
  });
  es.addEventListener('onebot', (e) => {
    state.onebot = JSON.parse(e.data);
    renderHealthChips();
  });
  es.addEventListener('qqProc', (e) => {
    state.qqProc = JSON.parse(e.data);
    renderHealthChips();
  });
  es.addEventListener('session', (e) => {
    state.session = JSON.parse(e.data);
    renderSessionViews();
  });
  es.addEventListener('config', (e) => {
    state.config = JSON.parse(e.data);
    fillConfigInputs();
  });
  es.addEventListener('log', (e) => {
    state.logs.push(JSON.parse(e.data));
    if (state.logs.length > 100) state.logs.shift();
    renderLogs();
  });
  es.addEventListener('iconUpdated', (e) => {
    try {
      const info = JSON.parse(e.data);
      refreshLiveAppIcons(info.version || Date.now());
    } catch {}
  });
  es.onerror = () => { $('sseState').textContent = '重连中…'; };
}

// ── 交互式应用图标工坊 ────────────────────────────────────────────────────────
function refreshLiveAppIcons(ver = Date.now()) {
  const avatar = $('brandAvatarImg');
  if (avatar) avatar.src = `/icon.png?v=${ver}`;
  const favIco = $('faviconIco');
  if (favIco) favIco.href = `/favicon.ico?v=${ver}`;
  const favPng = $('faviconPng');
  if (favPng) favPng.href = `/icon.png?v=${ver}`;
}

function loadImageUrl(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片加载失败'));
    img.src = url;
  });
}

/** 对用户新上传的任意白底图片执行客户端四周漫水填充去白底，生成透明 Canvas */
function makeClientCutoutCanvas(img) {
  const maxSide = 760;
  const ratio = Math.min(1, maxSide / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
  const w = Math.max(1, Math.round((img.naturalWidth || img.width) * ratio));
  const h = Math.max(1, Math.round((img.naturalHeight || img.height) * ratio));
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const im = ctx.getImageData(0, 0, w, h);
  const d = im.data;
  const isBg = new Uint8Array(w * h);
  const stack = [];
  const isNearWhite = (p) => {
    const i = p * 4;
    if (d[i + 3] < 20) return true;
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const minC = Math.min(r, g, b);
    const maxC = Math.max(r, g, b);
    return minC >= 228 && (maxC - minC) <= 20;
  };
  const push = (x, y) => {
    const p = y * w + x;
    if (!isBg[p] && isNearWhite(p)) { isBg[p] = 1; stack.push(p); }
  };
  for (let x = 0; x < w; x++) { push(x, 0); push(x, h - 1); }
  for (let y = 0; y < h; y++) { push(0, y); push(w - 1, y); }
  while (stack.length) {
    const p = stack.pop();
    const x = p % w, y = (p / w) | 0;
    if (x > 0) push(x - 1, y);
    if (x + 1 < w) push(x + 1, y);
    if (y > 0) push(x, y - 1);
    if (y + 1 < h) push(x, y + 1);
  }
  for (let p = 0; p < w * h; p++) {
    if (isBg[p]) d[p * 4 + 3] = 0;
  }
  ctx.putImageData(im, 0, 0);
  return cv;
}

function getActiveIconSource() {
  const s = state.iconSettings;
  if (s.useCustomUpload && state.iconImgCustomRaw) {
    return s.removeWhiteBg && state.iconImgCustomCutout ? state.iconImgCustomCutout : state.iconImgCustomRaw;
  }
  return s.removeWhiteBg ? (state.iconImgCutout || state.iconImgRaw) : (state.iconImgRaw || state.iconImgCutout);
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, Math.min(w, h) * 0.5));
  ctx.beginPath();
  if (rr < 0.5) {
    ctx.rect(x, y, w, h);
  } else if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, rr);
  } else {
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }
}

function shadeHexColor(hex, delta) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const clamp = (v) => Math.max(0, Math.min(255, v));
  const r = clamp(((n >> 16) & 255) + delta);
  const g = clamp(((n >> 8) & 255) + delta);
  const b = clamp((n & 255) + delta);
  return `rgb(${r}, ${g}, ${b})`;
}

/** 渲染纯净图标（不含编辑参考线）到任意尺寸 Canvas */
function renderCleanIconCanvas(targetCanvas, size = 512) {
  const ctx = targetCanvas.getContext('2d');
  targetCanvas.width = size;
  targetCanvas.height = size;
  ctx.clearRect(0, 0, size, size);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const s = state.iconSettings;
  const pad = size * ((Number(s.paddingPct) || 0) / 100);
  const box = size - pad * 2;
  const radius = box * ((Number(s.radiusPct) || 0) / 100);

  ctx.save();
  drawRoundedRectPath(ctx, pad, pad, box, box, radius);
  ctx.clip();

  // 背景底色
  if (!s.transparentBg && s.bgColor && s.bgColor !== 'transparent') {
    if (s.bgGradient) {
      const grd = ctx.createRadialGradient(size * 0.5, size * 0.34, box * 0.05, size * 0.5, size * 0.5, box * 0.78);
      grd.addColorStop(0, shadeHexColor(s.bgColor, 14));
      grd.addColorStop(1, shadeHexColor(s.bgColor, -8));
      ctx.fillStyle = grd;
    } else {
      ctx.fillStyle = s.bgColor;
    }
    ctx.fillRect(pad, pad, box, box);
  }

  // 人物图层（以画布正中心为基准缩放和平移）
  const src = getActiveIconSource();
  if (src) {
    const sw = src.naturalWidth || src.width;
    const sh = src.naturalHeight || src.height;
    const baseFit = box / Math.min(sw, sh);
    const scale = Math.max(0.5, Math.min(2.2, Number(s.scale) || 1.06));
    const drawW = sw * baseFit * scale;
    const drawH = sh * baseFit * scale;
    const ratio = size / 512;
    const cx = size * 0.5 + (Number(s.offsetX) || 0) * ratio;
    const cy = size * 0.5 + (Number(s.offsetY) || 0) * ratio;
    const dx = cx - drawW * 0.5;
    const dy = cy - drawH * 0.5;

    if (s.shadow) {
      ctx.save();
      ctx.shadowColor = 'rgba(26, 48, 86, 0.22)';
      ctx.shadowBlur = 12 * ratio;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 6 * ratio;
      ctx.drawImage(src, dx, dy, drawW, drawH);
      ctx.restore();
    }
    ctx.drawImage(src, dx, dy, drawW, drawH);
  }

  ctx.restore();
}

function renderIconWorkspace() {
  const mainCanvas = $('iconEditorCanvas');
  if (!mainCanvas) return;
  renderCleanIconCanvas(mainCanvas, 512);

  // 编辑辅助层：淡淡的中心十字准星 + 可选桌面左下角快捷方式箭头参考
  const ctx = mainCanvas.getContext('2d');
  const s = state.iconSettings;
  ctx.save();
  ctx.strokeStyle = state.iconDragging ? 'rgba(45, 106, 91, 0.58)' : 'rgba(45, 106, 91, 0.22)';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 6]);
  ctx.beginPath();
  ctx.moveTo(256, 16); ctx.lineTo(256, 496);
  ctx.moveTo(16, 256); ctx.lineTo(496, 256);
  ctx.stroke();
  ctx.restore();

  if (s.showArrowGuide) {
    // 模拟 Windows 桌面左下角快捷方式小箭头占比（约 30% 宽）
    const sz = 144;
    const ax = 12;
    const ay = 512 - sz - 12;
    ctx.save();
    drawRoundedRectPath(ctx, ax, ay, sz, sz, 16);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.84)';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(110, 120, 134, 0.45)';
    ctx.stroke();
    ctx.strokeStyle = 'rgba(15, 111, 212, 0.85)';
    ctx.lineWidth = 12;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(ax + 38, ay + sz - 38);
    ctx.lineTo(ax + sz - 38, ay + 38);
    ctx.moveTo(ax + 58, ay + 38);
    ctx.lineTo(ax + sz - 38, ay + 38);
    ctx.lineTo(ax + sz - 38, ay + sz - 58);
    ctx.stroke();
    ctx.restore();
  }

  // 同步更新三场景小尺寸预览
  for (const [id, px] of [['iconPrevDesktop', 64], ['iconPrevTaskbar', 32], ['iconPrevSidebar', 40]]) {
    const el = $(id);
    if (el) renderCleanIconCanvas(el, px);
  }
}

function syncIconControlsFromState() {
  const s = state.iconSettings;
  const pct = Math.round((Number(s.scale) || 1.06) * 100);
  $('iconScaleRange').value = pct;
  $('iconScaleReadout').textContent = `${pct}%`;
  $('iconOffXRange').value = Math.round(Number(s.offsetX) || 0);
  $('iconOffXReadout').textContent = `${Math.round(Number(s.offsetX) || 0)} px`;
  $('iconOffYRange').value = Math.round(Number(s.offsetY) || 0);
  $('iconOffYReadout').textContent = `${Math.round(Number(s.offsetY) || 0)} px`;

  const r = Math.round(Number(s.radiusPct) ?? 18);
  $('iconRadiusRange').value = r;
  const rLabel = r === 0 ? '直角方框' : (r <= 22 ? '小圆角方框' : (r < 45 ? '大圆角方框' : '圆形徽章'));
  $('iconRadiusReadout').textContent = `${r}%（${rLabel}）`;
  document.querySelectorAll('#iconShapePresets .preset-pill').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.radius) === r);
  });

  const pad = Math.round(Number(s.paddingPct) ?? 4);
  $('iconPadRange').value = pad;
  $('iconPadReadout').textContent = `${pad}%`;

  $('iconRemoveWhiteBg').checked = s.removeWhiteBg !== false;
  $('iconBgGradient').checked = s.bgGradient !== false;
  $('iconShadow').checked = s.shadow !== false;
  $('iconShowArrowGuide').checked = s.showArrowGuide !== false;

  const activeColor = s.transparentBg ? 'transparent' : (s.bgColor || '#CAE4FF');
  if (!s.transparentBg && /^#[0-9a-f]{6}$/i.test(activeColor)) {
    $('iconBgPicker').value = activeColor;
  }
  document.querySelectorAll('#iconBgSwatches .swatch-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.color.toLowerCase() === activeColor.toLowerCase());
  });
}

async function loadIconStudioTab() {
  try {
    const data = await api('/api/icon/state');
    if (data.settings) {
      state.iconSettings = { ...state.iconSettings, ...data.settings };
    }
    const ts = Date.now();
    const loaders = [
      loadImageUrl(`/api/icon/source?mode=cutout&t=${ts}`).then((im) => { state.iconImgCutout = im; }).catch(() => {}),
      loadImageUrl(`/api/icon/source?mode=raw&t=${ts}`).then((im) => { state.iconImgRaw = im; }).catch(() => {}),
    ];
    if (data.hasCustomUpload) {
      loaders.push(
        loadImageUrl(`/api/icon/source?mode=custom&t=${ts}`).then((im) => {
          state.iconImgCustomRaw = im;
          state.iconImgCustomCutout = makeClientCutoutCanvas(im);
        }).catch(() => {})
      );
    }
    await Promise.all(loaders);
    state.iconLoaded = true;
    syncIconControlsFromState();
    renderIconWorkspace();
  } catch (err) {
    toast(`加载图标编辑器失败：${err.message}`, true);
  }
}

// ── 长文写作工作台 & 前置词模板管理器 ─────────────────────────────────────────
function ensureMojianFrameLoaded() {
  const frame = $('mojianFrame');
  const hint = $('mojianLoadingHint');
  if (!frame || state.mojianFrameLoaded) return;
  const curTheme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  frame.addEventListener('load', () => {
    state.mojianFrameLoaded = true;
    hint?.classList.add('ready');
    try {
      const t = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      frame.contentWindow?.postMessage({ type: 'dualstudio-theme', theme: t }, window.location.origin);
    } catch {}
  }, { once: true });
  frame.src = `/s?embed=1&theme=${curTheme}`;
}

function notifyMojianStudioChanged() {
  try {
    const frame = $('mojianFrame');
    if (frame?.contentWindow && state.mojianFrameLoaded) {
      frame.contentWindow.postMessage({ type: 'dualstudio-refresh-studio' }, window.location.origin);
    }
  } catch {}
}

async function mojianApi(subPath, opts = {}) {
  const res = await fetch(`/s${subPath}`, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok || data.error) {
    throw new Error(data.error || `写作台接口失败 (${res.status})`);
  }
  return data;
}

function updateMjPromptStat(textareaId, statId) {
  const txt = $(textareaId)?.value || '';
  const el = $(statId);
  if (el) el.textContent = `${txt.length} 字 · 约 ${estimateTokens(txt)} tok`;
}

function renderMojianStudio() {
  const st = state.mjStudio;
  if (!st) return;
  const zones = Array.isArray(st.zones) ? st.zones : [];
  const modules = Array.isArray(st.modules) ? st.modules : [];

  if ($('navMjModCount')) $('navMjModCount').textContent = String(modules.length);
  if ($('mjStudioCounts')) $('mjStudioCounts').textContent = `${zones.length} 个作品分区 · ${modules.length} 个模板模块`;

  // 总前置词
  $('mjUseGlobal').checked = st.use_global_prompt !== false;
  $('mjGlobalPrompt').value = st.global_prompt || '';
  updateMjPromptStat('mjGlobalPrompt', 'mjGlobalStats');

  // 选中分区
  if (!zones.some((z) => z.id === state.mjSelectedZoneId)) {
    state.mjSelectedZoneId = zones[0]?.id || '';
  }
  const activeZone = zones.find((z) => z.id === state.mjSelectedZoneId) || null;

  $('mjZoneTabs').innerHTML = zones.map((z) => `
    <button class="mj-zone-pill${z.id === state.mjSelectedZoneId ? ' active' : ''}" data-zid="${esc(z.id)}" type="button">
      ${esc(z.name || '未命名分区')}
    </button>
  `).join('');

  if (activeZone) {
    $('mjZoneName').value = activeZone.name || '';
    $('mjZoneDesc').value = activeZone.desc || '';
    $('mjZonePrompt').value = activeZone.prompt || '';
    updateMjPromptStat('mjZonePrompt', 'mjZonePromptStats');
    $('btnDeleteMjZone').disabled = activeZone.id === 'default';

    const attached = new Set(Array.isArray(activeZone.module_ids) ? activeZone.module_ids : []);
    $('mjZoneModChecks').innerHTML = modules.length
      ? modules.map((m) => `
          <label class="mj-mod-pill${attached.has(m.id) ? ' checked' : ''}" data-mid="${esc(m.id)}">
            <input type="checkbox" value="${esc(m.id)}" ${attached.has(m.id) ? 'checked' : ''}>
            <span>${esc(m.name)}</span>
          </label>
        `).join('')
      : '<span class="muted-note">右侧新建写作模板后，可在此一键挂载到当前分区</span>';
  }

  // 右侧模板模块列表
  const cat = state.mjCatFilter;
  const filtered = cat ? modules.filter((m) => (m.category || '自定义') === cat) : modules;
  const listEl = $('mjModList');
  if (!filtered.length) {
    listEl.innerHTML = `<div class="muted-note" style="padding:14px 4px">${cat ? `「${esc(cat)}」分类下暂无模板，点右上角「新建模板」添加` : '暂无写作模板，点右上角「新建模板」创建可复用前置词'}</div>`;
  } else {
    listEl.innerHTML = filtered.map((m) => `
      <div class="mj-mod-row" data-mid="${esc(m.id)}">
        <div class="mj-mod-info">
          <div class="mj-mod-head">
            <span class="mj-cat-tag">${esc(m.category || '自定义')}</span>
            <span class="mj-mod-title">${esc(m.name)}</span>
            <span class="muted-note num">约 ${estimateTokens(m.content || '')} tok</span>
          </div>
          <div class="mj-mod-preview">${esc(m.content || '（空内容）')}</div>
        </div>
        <div class="mj-mod-ops">
          <button class="btn subtle sm" data-mj-edit="${esc(m.id)}" type="button">编辑</button>
          <button class="btn danger sm" data-mj-del="${esc(m.id)}" type="button">删除</button>
        </div>
      </div>
    `).join('');
  }
}

async function loadMojianStudio(showToast = false) {
  try {
    state.mjStudio = await mojianApi('/api/studio');
    renderMojianStudio();
    if (showToast) toast('已与写作前置词库同步');
  } catch (err) {
    toast(`读取写作前置词库失败：${err.message}`, true);
  }
}

// ── 事件绑定 ──────────────────────────────────────────────────────────────────
function bindEvents() {
  // 导航与双工作区切换
  const switchTab = (tab) => {
    state.activeTab = tab;
    document.querySelectorAll('.nav-item').forEach((b) => {
      const active = b.dataset.tab === tab;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${tab}`));
    $('pageTitle').textContent = TAB_TITLES[tab] || tab;

    const isMojianWrite = tab === 'mojian-write';
    const isMojianTab = isMojianWrite || tab === 'mojian-templates';
    $('mainArea')?.classList.toggle('mode-mojian-write', isMojianWrite);
    $('qqHealthStrip')?.classList.toggle('hidden', isMojianTab);
    $('mojianHealthStrip')?.classList.toggle('hidden', !isMojianTab);
    $('qqTopbarCenter')?.classList.toggle('hidden', isMojianTab);
    $('qqTopbarActions')?.classList.toggle('hidden', isMojianTab);
    $('mojianTopbarActions')?.classList.toggle('hidden', !isMojianTab);
    $('btnGoMojianTemplates')?.classList.toggle('hidden', !isMojianWrite);
    $('btnBackToMojianWrite')?.classList.toggle('hidden', tab !== 'mojian-templates');
    if ($('btnMojianLaunch35b')) {
      $('btnMojianLaunch35b').classList.toggle('hidden', (state.local35b?.state !== 'offline') || isMojianWrite);
    }

    if (tab === 'prompts' && !state.promptsLoaded) void loadPromptsTab();
    if (tab === 'memories') void loadMemoriesTab();
    if (tab === 'voice') void refreshVoiceTabData();
    if (tab === 'diary' && !state.diaryLoaded) void loadDiaryTab();
    if (tab === 'icon') void loadIconStudioTab();
    if (tab === 'mojian-write') ensureMojianFrameLoaded();
    if (tab === 'mojian-templates') void loadMojianStudio();

    // 切离长文写作页时立即让内嵌 iframe 休眠，消除后台定时器与切换卡顿
    try {
      const frame = $('mojianFrame');
      if (frame?.contentWindow && state.mojianFrameLoaded) {
        frame.contentWindow.postMessage({ type: 'dualstudio-visibility', visible: isMojianWrite }, window.location.origin);
      }
    } catch {}
  };

  const setWorkspace = (ws, targetTab) => {
    const nextWs = ws === 'mojian' ? 'mojian' : 'qq';
    state.workspace = nextWs;
    document.querySelectorAll('#wsSwitcher .ws-btn').forEach((btn) => {
      const active = btn.dataset.ws === nextWs;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('[data-group]').forEach((el) => {
      const g = el.dataset.group;
      const show = g === 'all' || g === nextWs;
      el.classList.toggle('hidden', !show);
    });
    const fallbackTab = nextWs === 'mojian' ? 'mojian-write' : 'overview';
    switchTab(targetTab || fallbackTab);
    if (nextWs === 'mojian' && !state.mjStudio) {
      void loadMojianStudio();
    }
  };
  window.__setDualStudioWorkspace = setWorkspace;

  $('wsSwitcher')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-ws]');
    if (!btn) return;
    setWorkspace(btn.dataset.ws);
  });

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  $('btnBrandIconEdit')?.addEventListener('click', () => switchTab('icon'));

  // 左侧分组小抽屉展开/收起
  $('btnNavArchiveToggle')?.addEventListener('click', () => {
    const drw = $('navArchiveDrawer');
    if (!drw) return;
    const open = drw.classList.toggle('open');
    $('btnNavArchiveToggle').setAttribute('aria-expanded', String(open));
  });

  // 左侧「DeepSeek」与「本地模型」小抽屉展开/收起
  const toggleDsDrawer = (forceOpen = null) => {
    const drw = $('dsDrawer');
    if (!drw) return;
    const open = forceOpen === null ? drw.classList.toggle('open') : (drw.classList.toggle('open', forceOpen), forceOpen);
    $('btnDsDrawerToggle')?.setAttribute('aria-expanded', String(open));
  };
  $('btnDsDrawerToggle')?.addEventListener('click', () => toggleDsDrawer());
  $('chipLlm')?.addEventListener('click', () => {
    if (getActiveLlmProvider() === 'deepseek') toggleDsDrawer(true);
    else toggleModelDrawer(true);
  });
  $('chipMjQQ')?.addEventListener('click', () => toggleDsDrawer(true));

  const patchDeepseekQuick = async (dsPatch, tip) => {
    try {
      const res = await api('/api/config', { method: 'POST', body: JSON.stringify({ llm: { deepseek: dsPatch } }) });
      state.config = res.config;
      if (res.llm) state.llm = res.llm;
      if (res.billing) state.billing = res.billing;
      fillConfigInputs();
      renderHealthChips();
      renderLlmCard();
      renderBillingCard();
      if (tip) toast(tip);
    } catch (err) { toast(err.message, true); }
  };

  $('dsDrwModelSeg')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-ds-model]');
    if (!btn) return;
    const model = btn.dataset.dsModel;
    void patchDeepseekQuick({ model }, `已切换 ${model === 'deepseek-v4-pro' ? 'DeepSeek V4 Pro' : 'DeepSeek Flash'}`);
  });

  $('dsDrwEffortSeg')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-effort]');
    if (!btn) return;
    const effort = btn.dataset.effort;
    const labelMap = { none: '关闭', low: '低', high: '高', max: '极深' };
    void patchDeepseekQuick({ reasoningEffort: effort, enableThinking: effort !== 'none' }, `思考档位：${labelMap[effort] || effort}`);
  });

  $('chkDsVision')?.addEventListener('change', (e) => {
    const on = Boolean(e.target.checked);
    void patchDeepseekQuick({ visionEnabled: on }, on ? '已开启 DeepSeek 识图' : '已关闭 DeepSeek 识图');
  });

  $('btnDrwDsBal')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/llm/balance', { method: 'POST', body: '{}' });
      state.billing = res.billing;
      renderBillingCard();
      toast(`DeepSeek 余额：${res.balance.currency === 'USD' ? '$' : '¥'}${res.balance.totalBalance}`);
    } catch (err) { toast(err.message, true); }
  });

  // 左侧「本地模型 小抽屉」展开/收起
  const toggleModelDrawer = (forceOpen = null) => {
    const drw = $('modelDrawer');
    if (!drw) return;
    const open = forceOpen === null ? drw.classList.toggle('open') : (drw.classList.toggle('open', forceOpen), forceOpen);
    $('btnModelDrawerToggle')?.setAttribute('aria-expanded', String(open));
  };
  $('btnModelDrawerToggle')?.addEventListener('click', () => toggleModelDrawer());
  $('chipLocal35b')?.addEventListener('click', () => toggleModelDrawer(true));
  $('chipMj35b')?.addEventListener('click', () => toggleModelDrawer(true));

  // 三态统一控制函数（关模型 / 写作 / QQ 回复）
  const switchLocal35bMode = async (mode) => {
    const btns = [...document.querySelectorAll('#modelModeSeg .mm-btn')];
    btns.forEach((b) => { b.disabled = true; });
    try {
      const res = await api('/api/model/mode', { method: 'POST', body: JSON.stringify({ mode }) });
      if (res.local35b) state.local35b = res.local35b;
      if (res.config) state.config = res.config;
      if (res.llm) state.llm = res.llm;
      fillConfigInputs();
      renderHealthChips();
      renderLlmCard();
      if (mode === 'off') {
        toast(`已彻底关闭本地模型（本机可用内存 ${res.local35b?.sysFreeRamGB ?? '--'} GB），QQ 保持 DeepSeek 云端`);
      } else if (mode === 'writing') {
        toast(res.local35b?.state === 'loading' ? '正在启动本地模型（写作模式），顶栏可实时查看进度' : '本地模型 已就绪，切换至写作工作台');
        setWorkspace('mojian', 'mojian-write');
      } else {
        toast(res.local35b?.state === 'loading' ? '正在启动本地模型 并切换 QQ 本地回复…' : '已切换为本地模型 负责 QQ 回复');
        setWorkspace('qq', 'overview');
      }
    } catch (err) {
      toast(err.message, true);
    } finally {
      btns.forEach((b) => { b.disabled = false; });
    }
  };

  $('modelModeSeg')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn || btn.disabled) return;
    void switchLocal35bMode(btn.dataset.mode);
  });

  $('btnMojianLaunch35b')?.addEventListener('click', () => void switchLocal35bMode('writing'));
  $('btnMsbStart35b')?.addEventListener('click', () => void switchLocal35bMode('writing'));

  $('chkAutoUnload35b')?.addEventListener('change', async (e) => {
    const on = Boolean(e.target.checked);
    try {
      const res = await api('/api/config', { method: 'POST', body: JSON.stringify({ local35b: { autoUnloadOnWindowClose: on } }) });
      state.config = res.config;
      toast(on ? '已开启：关闭窗口缩入托盘后自动卸下本地模型 并切回 DS' : '已关闭自动卸载：关闭窗口后 本地模型将继续在后台保留');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('btnFullShutdown')?.addEventListener('click', async () => {
    if (!confirm('确认彻底退出双栖创作台（将同时关闭本地模型、系统托盘与后台自动回复）？')) return;
    try {
      await api('/api/system/shutdown', { method: 'POST', body: '{}' });
      toast('已彻底关闭本地模型 与全部后台服务');
      setTimeout(() => { try { window.close(); } catch {} }, 400);
    } catch (err) {
      toast(err.message, true);
    }
  });

  // 窗口关闭信标：通知后端缩入托盘半常驻，3.5 秒内无重连则自动卸载本地模型
  window.addEventListener('pagehide', () => {
    try { navigator.sendBeacon('/api/window/closed', '{}'); } catch {}
  });

  $('btnGoMojianTemplates')?.addEventListener('click', () => setWorkspace('mojian', 'mojian-templates'));
  $('btnBackToMojianWrite')?.addEventListener('click', () => setWorkspace('mojian', 'mojian-write'));

  // 预热当前作品分区的长前置词（顶栏自动展示实时阅读进度）
  $('btnWarmupMjZone')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const zid = state.mjSelectedZoneId || 'default';
    if (state.local35b?.state === 'offline') {
      toast('本地模型 尚未启动，请先在左下角「本地模型」小抽屉点「写作」启动模型', true);
      toggleModelDrawer(true);
      return;
    }
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '正在阅读前置词…';
    try {
      const res = await mojianApi('/api/kv/warmup', { method: 'POST', body: JSON.stringify({ zone_id: zid }) });
      toast(`前置词预热完成：${res.prompt_tokens || 0} tok，耗时 ${((res.ms || 0) / 1000).toFixed(1)}s，后续续写将秒出`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });

  // 写作前置词与模板交互事件
  $('btnRefreshMjStudio')?.addEventListener('click', () => void loadMojianStudio(true));
  $('mjGlobalPrompt')?.addEventListener('input', () => updateMjPromptStat('mjGlobalPrompt', 'mjGlobalStats'));
  $('mjZonePrompt')?.addEventListener('input', () => updateMjPromptStat('mjZonePrompt', 'mjZonePromptStats'));

  $('btnSaveMjGlobal')?.addEventListener('click', async () => {
    try {
      state.mjStudio = await mojianApi('/api/studio', {
        method: 'PUT',
        body: JSON.stringify({
          global_prompt: $('mjGlobalPrompt').value,
          use_global_prompt: $('mjUseGlobal').checked,
        }),
      });
      renderMojianStudio();
      notifyMojianStudioChanged();
      toast('总前置词已保存并同步到写作台');
    } catch (err) { toast(err.message, true); }
  });

  $('mjZoneTabs')?.addEventListener('click', (e) => {
    const pill = e.target.closest('button[data-zid]');
    if (!pill) return;
    state.mjSelectedZoneId = pill.dataset.zid;
    renderMojianStudio();
  });

  $('btnNewMjZone')?.addEventListener('click', () => {
    $('mjNewZoneRow')?.classList.toggle('hidden');
    $('mjNewZoneInput')?.focus();
  });
  $('btnCancelNewMjZone')?.addEventListener('click', () => {
    $('mjNewZoneRow')?.classList.add('hidden');
    if ($('mjNewZoneInput')) $('mjNewZoneInput').value = '';
  });
  $('btnConfirmNewMjZone')?.addEventListener('click', async () => {
    const name = $('mjNewZoneInput')?.value.trim();
    if (!name) return toast('请先输入新作品分区名称', true);
    try {
      const res = await mojianApi('/api/zones', { method: 'POST', body: JSON.stringify({ name }) });
      if (res.studio) state.mjStudio = res.studio;
      if (res.zone?.id) state.mjSelectedZoneId = res.zone.id;
      $('mjNewZoneInput').value = '';
      $('mjNewZoneRow')?.classList.add('hidden');
      renderMojianStudio();
      notifyMojianStudioChanged();
      toast(`已创建作品分区「${name}」`);
    } catch (err) { toast(err.message, true); }
  });

  $('mjZoneModChecks')?.addEventListener('change', (e) => {
    const pill = e.target.closest('.mj-mod-pill');
    if (pill) pill.classList.toggle('checked', e.target.checked);
  });

  $('btnSaveMjZone')?.addEventListener('click', async () => {
    const zid = state.mjSelectedZoneId;
    if (!zid) return;
    const modIds = [...document.querySelectorAll('#mjZoneModChecks input:checked')].map((el) => el.value);
    try {
      const res = await mojianApi(`/api/zones/${encodeURIComponent(zid)}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: $('mjZoneName').value.trim() || '未命名分区',
          desc: $('mjZoneDesc').value.trim(),
          prompt: $('mjZonePrompt').value,
          module_ids: modIds,
        }),
      });
      if (res.studio) state.mjStudio = res.studio;
      renderMojianStudio();
      notifyMojianStudioChanged();
      toast('分区前置词与模板挂载已保存');
    } catch (err) { toast(err.message, true); }
  });

  $('btnDeleteMjZone')?.addEventListener('click', async () => {
    const zid = state.mjSelectedZoneId;
    if (!zid || zid === 'default') return;
    if (!confirm('确认删除该作品分区？（其下章节将自动移入默认书架，不会丢失正文）')) return;
    try {
      const res = await mojianApi(`/api/zones/${encodeURIComponent(zid)}`, { method: 'DELETE' });
      if (res.studio) state.mjStudio = res.studio;
      state.mjSelectedZoneId = '';
      renderMojianStudio();
      notifyMojianStudioChanged();
      toast('已删除作品分区');
    } catch (err) { toast(err.message, true); }
  });

  $('mjModCatFilter')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cat]');
    if (!btn) return;
    state.mjCatFilter = btn.dataset.cat || '';
    document.querySelectorAll('#mjModCatFilter .mj-cat-btn').forEach((b) => {
      b.classList.toggle('active', (b.dataset.cat || '') === state.mjCatFilter);
    });
    renderMojianStudio();
  });

  const openModEditor = (mod = null) => {
    state.mjEditingModId = mod?.id || '';
    $('mjModEditId').value = state.mjEditingModId;
    $('mjModName').value = mod?.name || '';
    $('mjModCat').value = mod?.category || '题材';
    $('mjModContent').value = mod?.content || '';
    $('mjModEditor')?.classList.remove('hidden');
    $('mjModName')?.focus();
  };

  $('btnNewMjMod')?.addEventListener('click', () => openModEditor(null));
  $('btnCancelMjMod')?.addEventListener('click', () => {
    state.mjEditingModId = '';
    $('mjModEditor')?.classList.add('hidden');
  });

  $('btnSaveMjMod')?.addEventListener('click', async () => {
    const name = $('mjModName').value.trim();
    const category = $('mjModCat').value || '自定义';
    const content = $('mjModContent').value;
    if (!name) return toast('请填写模板名称', true);
    try {
      const mid = state.mjEditingModId;
      const res = mid
        ? await mojianApi(`/api/modules/${encodeURIComponent(mid)}`, {
            method: 'PUT',
            body: JSON.stringify({ name, category, content }),
          })
        : await mojianApi('/api/modules', {
            method: 'POST',
            body: JSON.stringify({ name, category, content }),
          });
      if (res.studio) state.mjStudio = res.studio;
      state.mjEditingModId = '';
      $('mjModEditor')?.classList.add('hidden');
      renderMojianStudio();
      notifyMojianStudioChanged();
      toast(mid ? `已更新模板「${name}」` : `已新建模板「${name}」`);
    } catch (err) { toast(err.message, true); }
  });

  $('mjModList')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('button[data-mj-edit]');
    if (editBtn) {
      const mod = (state.mjStudio?.modules || []).find((m) => m.id === editBtn.dataset.mjEdit);
      if (mod) openModEditor(mod);
      return;
    }
    const delBtn = e.target.closest('button[data-mj-del]');
    if (delBtn) {
      const mid = delBtn.dataset.mjDel;
      if (!confirm('确认删除这个写作模板模块？')) return;
      try {
        const res = await mojianApi(`/api/modules/${encodeURIComponent(mid)}`, { method: 'DELETE' });
        if (res.studio) state.mjStudio = res.studio;
        renderMojianStudio();
        notifyMojianStudioChanged();
        toast('已删除写作模板');
      } catch (err) { toast(err.message, true); }
    }
  });

  // 主题切换
  $('btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const next = cur === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    void api('/api/config', { method: 'POST', body: JSON.stringify({ ui: { theme: next } }) }).catch(() => {});
  });

  // 暂停/恢复（让卡给写作台）
  $('btnTogglePause').addEventListener('click', async () => {
    const next = !Boolean(state.config?.ui?.paused);
    try {
      const data = await api('/api/config', { method: 'POST', body: JSON.stringify({ ui: { paused: next } }) });
      state.config = data.config;
      fillConfigInputs();
      toast(next ? '已暂停 QQ 自动回复（可安心用写作台写小说）' : '已恢复 QQ 自动回复');
    } catch (err) { toast(err.message, true); }
  });

  // 预热 & 立即轮转
  const doWarmup = async (btn) => {
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '预热中…';
    try {
      const res = await api('/api/llm/warmup', { method: 'POST', body: '{}' });
      toast(`缓存预热完成：${res.tokens} tok，耗时 ${(res.ms / 1000).toFixed(1)}s`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  };
  $('btnTopWarmup').addEventListener('click', (e) => doWarmup(e.currentTarget));
  $('btnWarmupNow').addEventListener('click', (e) => doWarmup(e.currentTarget));

  const doRotate = async (btn) => {
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '轮转中…';
    try {
      const res = await api('/api/rotation/now', { method: 'POST', body: JSON.stringify({ warmup: true, sync: true }) });
      state.session = res.session;
      renderSessionViews();
      toast(`轮转完成，已召回 ${res.record.recalledCount} 条当日记忆`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  };
  $('btnTopRotate').addEventListener('click', (e) => doRotate(e.currentTarget));
  $('btnRotateNow').addEventListener('click', (e) => doRotate(e.currentTarget));

  // 拉起本地模型 / 重连 OneBot
  $('btnLaunchLlm').addEventListener('click', async () => {
    try {
      await api('/api/llm/launch', { method: 'POST', body: '{}' });
      toast('已触发启动本地模型脚本，请稍候装载完成');
    } catch (err) { toast(err.message, true); }
  });

  $('btnReconnectSnow').addEventListener('click', async () => {
    try {
      await api('/api/onebot/reconnect', { method: 'POST', body: '{}' });
      toast('正在重新连接 OneBot…');
    } catch (err) { toast(err.message, true); }
  });

  // 对话模型无缝切换：本地模型 <-> DeepSeek Flash
  $('llmProviderSeg').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-llm-provider]');
    if (!btn) return;
    const nextProvider = btn.dataset.llmProvider === 'deepseek' ? 'deepseek' : 'local';
    if (nextProvider === getActiveLlmProvider()) return;
    try {
      const res = await api('/api/config', { method: 'POST', body: JSON.stringify({ llm: { provider: nextProvider } }) });
      state.config = res.config;
      if (res.llm) state.llm = res.llm;
      if (res.session) state.session = res.session;
      if (res.billing) state.billing = res.billing;
      fillConfigInputs();
      renderHealthChips();
      renderLlmCard();
      renderBillingCard();
      renderSessionViews();
      toast(nextProvider === 'deepseek' ? '已无缝切换为 DeepSeek Flash' : '已切换回本地模型');
    } catch (err) { toast(err.message, true); }
  });

  $('btnRefreshDsBalance').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '查询中…';
    try {
      const res = await api('/api/llm/balance', { method: 'POST', body: '{}' });
      state.billing = res.billing;
      renderBillingCard();
      toast(`当前 DeepSeek 余额：${res.balance.currency === 'USD' ? '$' : '¥'}${res.balance.totalBalance}`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '查余额';
    }
  });

  $('btnResetDsBilling').addEventListener('click', async () => {
    if (!confirm('确认清零本地记录的 DeepSeek 计费统计？（不影响官方账户余额）')) return;
    try {
      const res = await api('/api/llm/billing/reset', { method: 'POST', body: '{}' });
      state.billing = res.billing;
      renderBillingCard();
      toast('已清零本地计费统计');
    } catch (err) { toast(err.message, true); }
  });

  // 保存连接配置
  $('btnSaveConn').addEventListener('click', async () => {
    try {
      const patch = {
        llm: {
          provider: getActiveLlmProvider(),
          baseUrl: $('cfgLlmUrl').value.trim(),
          deepseek: {
            baseUrl: $('cfgDsBaseUrl').value.trim() || 'https://api.deepseek.com',
            model: $('cfgDsModel').value || 'deepseek-flash',
            reasoningEffort: $('cfgDsThinking').value || 'none',
            enableThinking: ($('cfgDsThinking').value || 'none') !== 'none',
            ctxLimit: Number($('cfgDsCtxLimit').value) || 131072,
          },
        },
        qq: { wsUrl: $('cfgWsUrl').value.trim(), httpUrl: $('cfgHttpUrl').value.trim() },
      };
      const keyVal = $('cfgLlmKey').value.trim();
      if (keyVal) patch.llm.apiKey = keyVal;
      const dsKeyVal = $('cfgDsKey').value.trim();
      if (dsKeyVal) patch.llm.deepseek.apiKey = dsKeyVal;
      const res = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      state.config = res.config;
      if (res.llm) state.llm = res.llm;
      if (res.session) state.session = res.session;
      if (res.billing) state.billing = res.billing;
      $('cfgLlmKey').value = '';
      $('cfgDsKey').value = '';
      fillConfigInputs();
      renderHealthChips();
      renderLlmCard();
      renderBillingCard();
      renderSessionViews();
      toast('连接配置已保存并生效');
    } catch (err) { toast(err.message, true); }
  });

  // 沙盒贴图与图片附件（测试 DeepSeek 识图）
  state.sandboxImages = [];
  const renderSandboxImgBar = () => {
    const bar = $('sandboxImgBar');
    if (!bar) return;
    if (!state.sandboxImages.length) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = state.sandboxImages.map((src, i) => `
      <div class="sb-thumb">
        <img src="${src}" alt="">
        <button class="sb-thumb-rm" data-sb-rm="${i}" type="button" aria-label="移除">×</button>
      </div>
    `).join('');
  };
  const addSandboxImageFile = (file) => {
    if (!file || !file.type?.startsWith('image/')) return;
    if (state.sandboxImages.length >= 3) return toast('单轮最多附带 3 张图片', true);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string' && reader.result.startsWith('data:image/')) {
        state.sandboxImages.push(reader.result);
        renderSandboxImgBar();
      }
    };
    reader.readAsDataURL(file);
  };
  $('btnSandboxImg')?.addEventListener('click', () => $('sandboxImgFile')?.click());
  $('sandboxImgFile')?.addEventListener('change', (e) => {
    for (const f of (e.target.files || [])) addSandboxImageFile(f);
    e.target.value = '';
  });
  $('sandboxInput')?.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items || [];
    for (const it of items) {
      if (it.type?.startsWith('image/')) {
        addSandboxImageFile(it.getAsFile());
      }
    }
  });
  $('sandboxImgBar')?.addEventListener('click', (e) => {
    const rm = e.target.closest('button[data-sb-rm]');
    if (!rm) return;
    state.sandboxImages.splice(Number(rm.dataset.sbRm), 1);
    renderSandboxImgBar();
  });

  // 沙盒试聊
  $('sandboxForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.sandboxBusy) return;
    const input = $('sandboxInput');
    const text = input.value.trim();
    const images = state.sandboxImages.slice(0, 3);
    if (!text && !images.length) return;
    input.value = '';
    state.sandboxImages = [];
    renderSandboxImgBar();
    state.sandboxBusy = true;
    $('btnSendSandbox').disabled = true;

    const stream = $('sandboxStream');
    stream.querySelector('.empty-hint')?.remove();
    const uDiv = document.createElement('div');
    uDiv.className = 'msg-group user';
    uDiv.innerHTML = `${images.map((src) => `<img class="bubble-img" src="${src}" alt="">`).join('')}${text ? `<div class="bubble">${esc(text)}</div>` : ''}`;
    stream.appendChild(uDiv);

    const pending = document.createElement('div');
    pending.className = 'msg-group assistant';
    pending.innerHTML = '<div class="bubble">输入中…</div>';
    stream.appendChild(pending);
    stream.scrollTop = stream.scrollHeight;

    try {
      const res = await api('/api/sandbox/chat', { method: 'POST', body: JSON.stringify({ text, images }) });
      const r = res.reply;
      const m = res.metrics;
      const bubbles = r.bubbles?.length ? r.bubbles : [r.displayContent || '[静默]'];
      const voices = r.voices || [];
      const recallHtml = res.recalled?.length
        ? `<div class="recall-note">命中旧记忆：${res.recalled.map((x) => esc(x.text.slice(0, 32))).join(' / ')}</div>`
        : '';
      const costStr = typeof m.costYuan === 'number' ? ` · ${fmtYuan(m.costYuan)}` : '';
      pending.innerHTML = `
        ${bubbles.map((b) => `<div class="bubble">${esc(b)}</div>`).join('')}
        ${voices.map((v) => `<div class="bubble voice-tag">语音标记：${esc(v)}</div>`).join('')}
        ${recallHtml}
        <div class="msg-sub">命中 ${m.hitRate}% · ${(m.totalMs / 1000).toFixed(2)}s · ${m.tokPerSec} tok/s${costStr}</div>
      `;
      $('sandboxMeta').textContent = `总输入 ${m.totalPrompt} tok (缓存命中 ${m.cacheN} = ${m.hitRate}%) · 生成 ${m.predN} tok @ ${m.tokPerSec} tok/s${costStr}`;
    } catch (err) {
      pending.innerHTML = `<div class="bubble" style="color:var(--danger)">生成失败：${esc(err.message)}</div>`;
    } finally {
      state.sandboxBusy = false;
      $('btnSendSandbox').disabled = false;
      stream.scrollTop = stream.scrollHeight;
    }
  });

  $('btnResetSandbox').addEventListener('click', async () => {
    await api('/api/sandbox/reset', { method: 'POST', body: '{}' });
    $('sandboxStream').innerHTML = '<div class="empty-hint">已清空沙盒上下文。随时输入一句话继续测试语感。</div>';
    $('sandboxMeta').textContent = '';
    toast('沙盒会话已重置');
  });

  // 背景与前置词
  $('roleEditor').addEventListener('input', updateRoleStats);
  $('rulesEditor').addEventListener('input', updateRulesStats);

  $('roleSelect').addEventListener('change', async (e) => {
    const name = e.target.value;
    const data = await api(`/api/roles/read?name=${encodeURIComponent(name)}`);
    $('roleEditor').value = data.content || '';
    updateRoleStats();
    fillBackupSelect($('roleBackupSelect'), data.backups);
  });

  $('roleBackupSelect').addEventListener('change', async (e) => {
    if (!e.target.value) return;
    const data = await api(`/api/backups/read?name=${encodeURIComponent(e.target.value)}`);
    $('roleEditor').value = data.content || '';
    updateRoleStats();
    toast('已载入备份内容，点击「保存背景」即可生效');
    e.target.value = '';
  });

  $('rulesBackupSelect').addEventListener('change', async (e) => {
    if (!e.target.value) return;
    const data = await api(`/api/backups/read?name=${encodeURIComponent(e.target.value)}`);
    $('rulesEditor').value = data.content || '';
    updateRulesStats();
    toast('已载入备份内容，点击「保存前置词」即可生效');
    e.target.value = '';
  });

  $('btnSaveRole').addEventListener('click', async () => {
    try {
      const name = $('roleSelect').value || 'default';
      const res = await api('/api/roles/save', {
        method: 'POST',
        body: JSON.stringify({ name, content: $('roleEditor').value, setActive: true }),
      });
      state.session = res.session;
      renderSessionViews();
      void loadPromptsTab();
      toast('角色背景已保存并留档备份');
    } catch (err) { toast(err.message, true); }
  });

  $('btnSaveRules').addEventListener('click', async () => {
    try {
      const res = await api('/api/prompt-rules', {
        method: 'POST',
        body: JSON.stringify({ content: $('rulesEditor').value }),
      });
      state.session = res.session;
      renderSessionViews();
      void loadPromptsTab();
      toast('前置词已保存并留档备份');
    } catch (err) { toast(err.message, true); }
  });

  $('btnSaveSampler').addEventListener('click', async () => {
    try {
      await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({
          llm: {
            enableThinking: $('cfgThinking').value === 'true',
            temperature: Number($('cfgTemp').value) || 0.74,
            dryMultiplier: Number($('cfgDry').value) || 0.8,
            maxTokens: Number($('cfgMaxTok').value) || 260,
          },
        }),
      });
      toast('推理与采样参数已保存');
    } catch (err) { toast(err.message, true); }
  });

  // 记忆搜索、新增、编辑、删除、同步
  let searchTimer = null;
  $('memSearch').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadMemoriesTab(true), 220);
  });
  $('memKindFilter').addEventListener('change', () => void loadMemoriesTab(true));
  $('memSort').addEventListener('change', () => void loadMemoriesTab(true));

  $('btnOpenAddMem').addEventListener('click', () => {
    $('addMemBox').classList.remove('hidden');
    $('newMemText').focus();
  });
  $('btnCancelAddMem').addEventListener('click', () => $('addMemBox').classList.add('hidden'));

  $('btnSubmitAddMem').addEventListener('click', async () => {
    const text = $('newMemText').value.trim();
    if (!text) return toast('请先输入记忆内容', true);
    try {
      await api('/api/memories', {
        method: 'POST',
        body: JSON.stringify({ text, kind: $('newMemKind').value, heat: Number($('newMemHeat').value) }),
      });
      $('newMemText').value = '';
      $('addMemBox').classList.add('hidden');
      toast('已写入长期记忆库');
      void loadMemoriesTab(true);
    } catch (err) { toast(err.message, true); }
  });

  $('memTableBody').addEventListener('click', async (e) => {
    const tr = e.target.closest('tr');
    if (!tr) return;
    const id = tr.dataset.id;
    if (e.target.classList.contains('act-edit-mem')) {
      state.editingMemId = id;
      void loadMemoriesTab();
    } else if (e.target.classList.contains('act-cancel-mem')) {
      state.editingMemId = null;
      void loadMemoriesTab();
    } else if (e.target.classList.contains('act-save-mem')) {
      try {
        await api('/api/memories', {
          method: 'PUT',
          body: JSON.stringify({
            id,
            text: tr.querySelector('.edit-text').value.trim(),
            kind: tr.querySelector('.edit-kind').value,
            heat: Number(tr.querySelector('.edit-heat').value),
          }),
        });
        state.editingMemId = null;
        toast('记忆已更新');
        void loadMemoriesTab();
      } catch (err) { toast(err.message, true); }
    } else if (e.target.classList.contains('act-del-mem')) {
      if (!confirm('确认删除这条记忆？（删除前会自动在硬盘留备份）')) return;
      try {
        await api(`/api/memories?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast('记忆已删除');
        void loadMemoriesTab();
      } catch (err) { toast(err.message, true); }
    }
  });

  $('btnSyncDiary').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await api('/api/memories/sync', { method: 'POST', body: '{}' });
      toast(`日记同步完成：新增 ${res.result.added} 条，合并 ${res.result.merged} 条`);
      void loadMemoriesTab();
    } catch (err) { toast(err.message, true); }
    finally { btn.disabled = false; }
  });

  // 轮转配置保存
  $('btnSaveRotation').addEventListener('click', async () => {
    try {
      await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({
          rotation: {
            dailyEnabled: $('cfgDailyRotate').value === 'true',
            autoContextThresholdPct: Number($('cfgOverflowPct').value) || 85,
          },
          llm: { autoWarmupOnRotate: $('cfgAutoWarmup').value === 'true' },
          memory: {
            dailyRecallLimit: Number($('cfgDailyMemLimit').value) || 12,
            dynamicRecallLimit: Number($('cfgDynMemLimit').value) || 3,
            recentDiaryDays: Number($('cfgDiaryDays').value) || 2,
          },
        }),
      });
      toast('每日轮转与记忆注入规则已保存');
    } catch (err) { toast(err.message, true); }
  });

  // 语音设置、引擎切换、拖放语音块装载音色、音色库管理与试听
  $('voiceProviderSeg').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-provider]');
    if (!btn) return;
    const nextProvider = btn.dataset.provider === 'bailian' ? 'bailian' : 'minimax';
    if (nextProvider === getActiveVoiceProvider()) return;
    try {
      const res = await api('/api/config', { method: 'POST', body: JSON.stringify({ voice: { provider: nextProvider } }) });
      state.config = res.config;
      fillConfigInputs();
      renderVoiceProfiles();
      toast(`已切换语音引擎为 ${nextProvider === 'bailian' ? '阿里云百炼' : 'MiniMax 海螺'}`);
    } catch (err) { toast(err.message, true); }
  });

  const syncTempo = (val) => {
    const num = Math.max(0.7, Math.min(1.6, Number(val) || 1.0));
    $('cfgVoiceTempo').value = num.toFixed(2);
    $('cfgVoiceTempoRange').value = Math.min(1.55, Math.max(0.75, num));
    $('cfgVoiceTempoReadout').textContent = `${num.toFixed(2)}x`;
    updateActiveTempoReadout();
  };
  $('cfgVoiceTempoRange').addEventListener('input', (e) => syncTempo(e.target.value));
  $('cfgVoiceTempo').addEventListener('input', (e) => syncTempo(e.target.value));

  const syncMinimaxSpeed = (val) => {
    const num = Math.max(0.5, Math.min(2.0, Number(val) || 1.0));
    $('cfgMinimaxSpeed').value = num.toFixed(2);
    $('cfgMinimaxSpeedRange').value = Math.min(1.8, Math.max(0.5, num));
    $('cfgMinimaxSpeedReadout').textContent = `${num.toFixed(2)}x`;
    updateActiveTempoReadout();
  };
  $('cfgMinimaxSpeedRange').addEventListener('input', (e) => syncMinimaxSpeed(e.target.value));
  $('cfgMinimaxSpeed').addEventListener('input', (e) => syncMinimaxSpeed(e.target.value));

  const syncMinimaxPitch = (val) => {
    const num = Math.round(Math.max(-12, Math.min(12, Number(val) || 0)));
    $('cfgMinimaxPitch').value = String(num);
    $('cfgMinimaxPitchRange').value = String(num);
    $('cfgMinimaxPitchReadout').textContent = num > 0 ? `+${num}` : String(num);
    updateActiveTempoReadout();
  };
  $('cfgMinimaxPitchRange').addEventListener('input', (e) => syncMinimaxPitch(e.target.value));
  $('cfgMinimaxPitch').addEventListener('input', (e) => syncMinimaxPitch(e.target.value));

  $('cfgVoiceEnabled').addEventListener('change', async (e) => {
    const enabled = e.target.checked;
    $('voiceEnabledLabel').textContent = enabled ? '语音已开启' : '语音已关闭';
    try {
      await api('/api/config', { method: 'POST', body: JSON.stringify({ voice: { enabled } }) });
      toast(enabled ? '已开启语音回复' : '已关闭语音回复（仅发文字）');
    } catch (err) { toast(err.message, true); }
  });

  // 触发词标签编辑
  const addKeyword = () => {
    const val = $('voiceKeywordInput').value.trim();
    if (!val) return;
    if (!state.voiceKeywords.includes(val)) {
      state.voiceKeywords.push(val);
      renderVoiceKeywords();
    }
    $('voiceKeywordInput').value = '';
  };
  $('btnAddKeyword').addEventListener('click', addKeyword);
  $('voiceKeywordInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addKeyword();
    }
  });
  $('voiceKeywordTags').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-kw-idx]');
    if (!btn) return;
    const idx = Number(btn.dataset.kwIdx);
    if (Number.isInteger(idx) && idx >= 0) {
      state.voiceKeywords.splice(idx, 1);
      renderVoiceKeywords();
    }
  });

  // 拖放语音块 & 文件选择
  const dropzone = $('voiceDropzone');
  const fileInput = $('voiceFileInput');
  $('btnBrowseVoice').addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
  });
  dropzone.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    fileInput.click();
  });
  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileInput.click();
    }
  });
  ['dragenter', 'dragover'].forEach((ev) => {
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.add('drag-over');
    });
  });
  ['dragleave', 'drop'].forEach((ev) => {
    dropzone.addEventListener(ev, (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropzone.classList.remove('drag-over');
    });
  });
  dropzone.addEventListener('drop', (e) => {
    void addFilesToStagedClips(e.dataTransfer?.files);
  });
  fileInput.addEventListener('change', (e) => {
    void addFilesToStagedClips(e.target.files);
    e.target.value = '';
  });

  // 浏览器麦克风录制语音块
  $('btnRecordClip').addEventListener('click', async (e) => {
    e.stopPropagation();
    const btn = $('btnRecordClip');
    if (state.mediaRecorder && state.mediaRecorder.state === 'recording') {
      state.mediaRecorder.stop();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      return toast('当前浏览器环境不支持直接麦克风录音，请直接拖入音频文件', true);
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      state.mediaRecorder = rec;
      state.recordChunks = [];
      state.recordStartedAt = Date.now();
      btn.classList.add('recording');
      $('recordBtnText').textContent = '停止录音 (00:00)';
      state.recordTimer = setInterval(() => {
        const sec = Math.floor((Date.now() - state.recordStartedAt) / 1000);
        const mm = String(Math.floor(sec / 60)).padStart(2, '0');
        const ss = String(sec % 60).padStart(2, '0');
        $('recordBtnText').textContent = `停止录音 (${mm}:${ss})`;
        if (sec >= 55 && rec.state === 'recording') rec.stop();
      }, 400);
      rec.ondataavailable = (ev) => { if (ev.data?.size > 0) state.recordChunks.push(ev.data); };
      rec.onstop = async () => {
        clearInterval(state.recordTimer);
        state.recordTimer = null;
        stream.getTracks().forEach((t) => t.stop());
        btn.classList.remove('recording');
        $('recordBtnText').textContent = '麦克风录一段';
        const blob = new Blob(state.recordChunks, { type: rec.mimeType || 'audio/webm' });
        if (blob.size > 1024) {
          const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
          const file = new File([blob], `麦克风录音_${stamp}.webm`, { type: blob.type });
          await addFilesToStagedClips([file]);
          toast('录音完成，已加入语音块队列');
        }
        state.mediaRecorder = null;
      };
      rec.start();
    } catch (err) {
      toast(`无法打开麦克风：${err?.message || '请检查权限'}`, true);
    }
  });

  // 语音块队列内试听 & 移除
  $('stagedClipsList').addEventListener('click', (e) => {
    const row = e.target.closest('.clip-row');
    if (!row) return;
    const uid = row.dataset.clipUid;
    const idx = state.stagedClips.findIndex((c) => c.uid === uid);
    if (idx < 0) return;
    if (e.target.closest('.act-remove-clip')) {
      const [removed] = state.stagedClips.splice(idx, 1);
      if (state.playingClipUid === uid) stopLocalPreviewAudio();
      if (removed?.objectUrl) URL.revokeObjectURL(removed.objectUrl);
      renderStagedClips();
    } else if (e.target.closest('.act-play-clip')) {
      if (state.playingClipUid === uid) {
        stopLocalPreviewAudio();
        renderStagedClips();
        return;
      }
      stopLocalPreviewAudio();
      const clip = state.stagedClips[idx];
      const audio = new Audio(clip.objectUrl);
      state.previewAudio = audio;
      state.playingClipUid = uid;
      renderStagedClips();
      audio.onended = () => { state.playingClipUid = null; renderStagedClips(); };
      void audio.play().catch(() => { state.playingClipUid = null; renderStagedClips(); });
    }
  });

  $('btnClearClips').addEventListener('click', () => {
    clearStagedClips();
    showEnrollFeedback('', 'ok');
  });

  // 提交语音块 -> ffmpeg 规范转码 -> 当前引擎声音复刻 -> 装载全新音色
  $('btnEnrollVoice').addEventListener('click', async () => {
    if (state.enrollingVoice) return;
    if (!state.stagedClips.length) return toast('请先拖入或录制语音块', true);
    const provider = getActiveVoiceProvider();
    const engineLabel = provider === 'bailian' ? '百炼' : 'MiniMax';
    const name = $('enrollVoiceName').value.trim() || '新装载音色';
    const instruction = provider === 'bailian'
      ? ($('enrollVoiceInst').value.trim() || $('cfgVoiceInstruction').value.trim())
      : '';
    const autoActivate = $('enrollAutoActivate').checked;

    state.enrollingVoice = true;
    const btn = $('btnEnrollVoice');
    btn.disabled = true;
    btn.textContent = '正在转码并装载音色…';
    setEnrollStep(1);
    showEnrollFeedback(`正在使用随包 ffmpeg 将语音块规范化为 24kHz 单声道并提交 ${engineLabel} 声音复刻…`, 'ok');

    const stepTimer = setTimeout(() => setEnrollStep(2), 900);
    try {
      const res = await api('/api/voice/upload', {
        method: 'POST',
        body: JSON.stringify({
          provider,
          name,
          instruction,
          autoActivate,
          enrollNow: true,
          clips: state.stagedClips.map((c) => ({ fileName: c.fileName, base64: c.base64 })),
        }),
      });
      clearTimeout(stepTimer);
      state.voiceProfiles = res.profiles || [];
      if (res.config) {
        state.config = res.config;
        fillConfigInputs();
      }
      renderVoiceProfiles();

      if (res.enrolled) {
        setEnrollStep(4);
        if (res.previewUrl) {
          const audio = $('voiceAudio');
          audio.src = `${res.previewUrl}?t=${Date.now()}`;
          audio.classList.remove('hidden');
        }
        const extraWarn = [res.shortWarning, res.activationWarning].filter(Boolean).join(' ');
        showEnrollFeedback(
          `${engineLabel} 音色「${res.profile.name}」装载成功（样本 ${res.profile.sampleDurationSec}s）${res.activated ? '，并已立即切换启用，可直接点上方播放器或「合成并试听」验声！' : '，已加入下方音色库。'}${extraWarn ? ' ' + extraWarn : ''}`,
          res.activationWarning ? 'warn' : 'ok'
        );
        toast(`新音色「${res.profile.name}」装载完成`);
        clearStagedClips();
        $('enrollVoiceName').value = '';
        $('enrollVoiceInst').value = '';
      } else {
        setEnrollStep(2);
        showEnrollFeedback(
          `语音块已规范保存至本地音色库（${res.profile.sampleDurationSec}s · 24kHz WAV），但 ${engineLabel} 云端复刻暂未完成：${res.enrollError}。配置密钥或充值后，直接在下方音色库点「装载到 ${engineLabel}」即可，无需重新上传。`,
          'warn'
        );
        toast(`语音块已保存本地，${engineLabel} 云端装载待重试`, true);
        clearStagedClips();
        $('enrollVoiceName').value = '';
        $('enrollVoiceInst').value = '';
      }
    } catch (err) {
      clearTimeout(stepTimer);
      setEnrollStep(0);
      showEnrollFeedback(`语音块处理失败：${err.message}`, 'danger');
      toast(err.message, true);
    } finally {
      state.enrollingVoice = false;
      btn.disabled = false;
      btn.textContent = '解析语音块并装载新音色';
    }
  });

  // 手动导入音色 ID、官方预置音色一键加入 & 云端同步
  $('btnToggleImportVoice').addEventListener('click', () => {
    $('importVoiceBox').classList.toggle('hidden');
    if (!$('importVoiceBox').classList.contains('hidden')) $('importVoiceName').focus();
  });
  $('btnCancelImportVoice').addEventListener('click', () => $('importVoiceBox').classList.add('hidden'));
  $('minimaxPresetRow').addEventListener('click', async (e) => {
    const btn = e.target.closest('.act-quick-preset');
    if (!btn) return;
    const voiceId = btn.dataset.voiceId;
    const name = btn.dataset.voiceName || voiceId;
    try {
      const res = await api('/api/voice/import', {
        method: 'POST',
        body: JSON.stringify({ provider: 'minimax', name, voiceId, autoActivate: true }),
      });
      state.voiceProfiles = res.profiles || [];
      if (res.config) { state.config = res.config; fillConfigInputs(); }
      renderVoiceProfiles();
      $('importVoiceBox').classList.add('hidden');
      toast(`已选用官方预置音色「${name}」，可立即点击「合成并试听」`);
    } catch (err) { toast(err.message, true); }
  });
  $('btnConfirmImportVoice').addEventListener('click', async () => {
    const provider = getActiveVoiceProvider();
    const voiceId = $('importVoiceId').value.trim();
    const name = $('importVoiceName').value.trim();
    if (!voiceId) return toast(`请填写 ${provider === 'bailian' ? '百炼' : 'MiniMax'} Voice ID`, true);
    try {
      const res = await api('/api/voice/import', {
        method: 'POST',
        body: JSON.stringify({
          provider,
          name,
          voiceId,
          instruction: provider === 'bailian' ? $('cfgVoiceInstruction').value.trim() : '',
          autoActivate: true,
        }),
      });
      state.voiceProfiles = res.profiles || [];
      if (res.config) { state.config = res.config; fillConfigInputs(); }
      renderVoiceProfiles();
      $('importVoiceName').value = '';
      $('importVoiceId').value = '';
      $('importVoiceBox').classList.add('hidden');
      toast(`已将音色「${res.profile.name}」加入音色库并设为当前`);
    } catch (err) { toast(err.message, true); }
  });

  $('btnSyncCloudVoices').addEventListener('click', async (e) => {
    const provider = getActiveVoiceProvider();
    const engineLabel = provider === 'bailian' ? '百炼' : 'MiniMax';
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '同步中…';
    try {
      const res = await api('/api/voice/sync', { method: 'POST', body: JSON.stringify({ provider }) });
      state.voiceProfiles = res.profiles || [];
      renderVoiceProfiles();
      toast(`${engineLabel}同步完成：云端共 ${res.totalCloud} 个音色，新导入 ${res.added} 个`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = `同步 ${engineLabel} 云端`;
    }
  });

  // 音色库行内操作：听原声、重新装载、试听合成、设为当前、删除
  $('voiceProfileList').addEventListener('click', async (e) => {
    const row = e.target.closest('.vp-row');
    if (!row) return;
    const id = row.dataset.vpId;
    const profile = state.voiceProfiles.find((x) => x.id === id);
    if (!profile) return;

    if (e.target.closest('.act-play-sample')) {
      const audio = $('voiceAudio');
      audio.src = `/api/voice/sample/${encodeURIComponent(profile.sampleFile)}?t=${Date.now()}`;
      audio.classList.remove('hidden');
      void audio.play().catch(() => {});
      toast(`正在播放「${profile.name}」的参考语音块原声`);
    } else if (e.target.closest('.act-reenroll')) {
      const provider = getActiveVoiceProvider();
      const engineLabel = provider === 'bailian' ? '百炼' : 'MiniMax';
      const btn = e.target.closest('.act-reenroll');
      const prevText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '装载中…';
      try {
        const res = await api('/api/voice/enroll', {
          method: 'POST',
          body: JSON.stringify({ id, provider, autoActivate: true }),
        });
        state.voiceProfiles = res.profiles || [];
        if (res.config) { state.config = res.config; fillConfigInputs(); }
        renderVoiceProfiles();
        if (res.previewUrl) {
          const audio = $('voiceAudio');
          audio.src = `${res.previewUrl}?t=${Date.now()}`;
          audio.classList.remove('hidden');
          void audio.play().catch(() => {});
        }
        showEnrollFeedback(
          res.activationWarning
            ? `音色「${res.profile.name}」已复刻到 ${engineLabel}：${res.activationWarning}`
            : `音色「${res.profile.name}」已复刻装载到 ${engineLabel} 并启用！`,
          res.activationWarning ? 'warn' : 'ok'
        );
        toast(`已装载并启用「${res.profile.name}」`);
      } catch (err) {
        toast(err.message, true);
        void refreshVoiceTabData();
      } finally {
        btn.disabled = false;
        btn.textContent = prevText;
      }
    } else if (e.target.closest('.act-audition-vp')) {
      const btn = e.target.closest('.act-audition-vp');
      const targetProvider = profile.provider || getActiveVoiceProvider();
      btn.disabled = true;
      btn.textContent = '合成中…';
      try {
        const payload = {
          text: $('voiceTestText').value.trim() || '你好，这是语音试听示例。',
          provider: targetProvider,
          voiceId: profile.voiceId,
        };
        if (targetProvider === 'minimax') {
          payload.model = $('cfgMinimaxModel').value;
          payload.speed = Number($('cfgMinimaxSpeed').value) || 1.0;
          payload.pitch = Math.round(Number($('cfgMinimaxPitch').value) || 0);
          payload.emotion = $('cfgMinimaxEmotion').value;
        } else {
          payload.instruction = profile.instruction || $('cfgVoiceInstruction').value.trim();
          payload.tempoFactor = Number($('cfgVoiceTempo').value) || 1.0;
        }
        const res = await api('/api/voice/test', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        const audio = $('voiceAudio');
        audio.src = `${res.url}?t=${Date.now()}`;
        audio.classList.remove('hidden');
        void audio.play().catch(() => {});
        toast(`正在试听「${profile.name}」`);
      } catch (err) {
        toast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = '试听';
      }
    } else if (e.target.closest('.act-use-vp')) {
      try {
        const res = await api('/api/voice/activate', {
          method: 'POST',
          body: JSON.stringify({ id, applyInstruction: Boolean(profile.instruction) }),
        });
        state.voiceProfiles = res.profiles || [];
        if (res.config) { state.config = res.config; fillConfigInputs(); }
        renderVoiceProfiles();
        toast(`已切换当前音色为「${profile.name}」`);
      } catch (err) { toast(err.message, true); }
    } else if (e.target.closest('.act-del-vp')) {
      if (!confirm(`确认从本地音色库移除「${profile.name}」？`)) return;
      try {
        const res = await api(`/api/voice/profiles?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.voiceProfiles = res.profiles || [];
        if (res.config) { state.config = res.config; fillConfigInputs(); }
        renderVoiceProfiles();
        toast(`已移除「${profile.name}」`);
      } catch (err) { toast(err.message, true); }
    }
  });

  $('btnSaveVoice').addEventListener('click', async () => {
    try {
      const provider = getActiveVoiceProvider();
      const patch = {
        voice: {
          enabled: $('cfgVoiceEnabled').checked,
          provider,
          tempoFactor: Number($('cfgVoiceTempo').value) || 1.0,
          maxChars: Number($('cfgVoiceMaxChars').value) || 60,
          triggerKeywords: [...state.voiceKeywords],
          minimax: {
            baseUrl: $('cfgMinimaxBaseUrl').value.trim() || 'https://api.minimaxi.com',
            groupId: $('cfgMinimaxGroupId').value.trim(),
            model: $('cfgMinimaxModel').value || 'speech-2.8-hd',
            speed: Number($('cfgMinimaxSpeed').value) || 1.0,
            pitch: Math.round(Number($('cfgMinimaxPitch').value) || 0),
            emotion: $('cfgMinimaxEmotion').value || '',
            needNoiseReduction: $('cfgMinimaxNoise').checked,
            needVolumeNormalization: $('cfgMinimaxNorm').checked,
          },
          bailian: {
            instruction: $('cfgVoiceInstruction').value.trim(),
            baseUrl: $('cfgBailianBaseUrl').value.trim(),
            model: $('cfgBailianModel').value.trim() || 'qwen-audio-3.1-tts-flash',
          },
        },
      };
      const mk = $('cfgMinimaxKey').value.trim();
      if (mk) patch.voice.minimax.apiKey = mk;
      const bk = $('cfgBailianKey').value.trim();
      if (bk) patch.voice.bailian.apiKey = bk;
      const res = await api('/api/config', { method: 'POST', body: JSON.stringify(patch) });
      state.config = res.config;
      $('cfgMinimaxKey').value = '';
      $('cfgBailianKey').value = '';
      fillConfigInputs();
      renderVoiceProfiles();
      toast('语音参数、触发词与接口设置已保存');
    } catch (err) { toast(err.message, true); }
  });

  $('btnTestVoice').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const provider = getActiveVoiceProvider();
    btn.disabled = true;
    btn.textContent = '合成中…';
    try {
      const payload = {
        text: $('voiceTestText').value.trim() || '你好，这是语音试听示例。',
        provider,
      };
      if (provider === 'minimax') {
        payload.model = $('cfgMinimaxModel').value || 'speech-2.8-hd';
        payload.speed = Number($('cfgMinimaxSpeed').value) || 1.0;
        payload.pitch = Math.round(Number($('cfgMinimaxPitch').value) || 0);
        payload.emotion = $('cfgMinimaxEmotion').value || '';
      } else {
        payload.instruction = $('cfgVoiceInstruction').value.trim();
        payload.tempoFactor = Number($('cfgVoiceTempo').value) || 1.0;
      }
      const res = await api('/api/voice/test', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      const audio = $('voiceAudio');
      audio.src = `${res.url}?t=${Date.now()}`;
      audio.classList.remove('hidden');
      void audio.play().catch(() => {});
      toast(res.cached ? '命中语音缓存，开始试听' : `语音合成成功 (${(res.ms / 1000).toFixed(1)}s)`);
    } catch (err) { toast(err.message, true); }
    finally { btn.disabled = false; btn.textContent = '合成并试听'; }
  });

  // 主动搭话实时调节、预览与保存
  const syncProb = (val) => {
    const num = Math.max(0.05, Math.min(1, Number(val) || 0.35));
    $('cfgProactiveProb').value = num.toFixed(2);
    $('cfgProactiveProbRange').value = num;
    $('cfgProactiveProbReadout').textContent = `${Math.round(num * 100)}%`;
  };
  $('cfgProactiveProbRange').addEventListener('input', (e) => syncProb(e.target.value));
  $('cfgProactiveProb').addEventListener('input', (e) => syncProb(e.target.value));
  $('cfgQuietStart').addEventListener('input', renderQuietTimeline);
  $('cfgQuietEnd').addEventListener('input', renderQuietTimeline);

  $('btnPreviewProactive').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const box = $('proactivePreviewBox');
    btn.disabled = true;
    btn.textContent = '生成预览中…';
    try {
      const res = await api('/api/proactive/trigger', { method: 'POST', body: JSON.stringify({ dryRun: true }) });
      const r = res.reply || {};
      const m = res.metrics || {};
      const lines = r.silent ? ['[静默]（此刻助手选择安静不打扰）'] : [...(r.bubbles || []), ...(r.voices || []).map((v) => `[语音] ${v}`)];
      box.innerHTML = `
        <div class="muted-note">演练结果（未发真 QQ · 命中 ${m.hitRate ?? 0}% · ${((m.totalMs || 0) / 1000).toFixed(2)}s）</div>
        ${lines.map((line) => `<div class="bubble">${esc(line)}</div>`).join('')}
      `;
      box.classList.remove('hidden');
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '预览主动搭话（不发 QQ）';
    }
  });

  $('btnTriggerProactive').addEventListener('click', async (e) => {
    if (!confirm('确认立即触发一次真实主动搭话并发送到 QQ？')) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '发送中…';
    try {
      const res = await api('/api/proactive/trigger', { method: 'POST', body: JSON.stringify({ dryRun: false }) });
      if (res.session) { state.session = res.session; renderSessionViews(); }
      if (res.proactiveStatus) { state.proactiveStatus = res.proactiveStatus; renderProactiveStatus(); }
      toast('已触发主动搭话，可在运行动态查看发送结果');
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '立即发一条到 QQ';
    }
  });

  $('btnSaveProactive').addEventListener('click', async () => {
    try {
      const allow = $('cfgAllowPrivate').value
        .split(/[,，\s]+/)
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
      const minCheck = Math.max(5, Number($('cfgCheckMin').value) || 30);
      const maxCheck = Math.max(minCheck, Number($('cfgCheckMax').value) || 60);
      const res = await api('/api/config', {
        method: 'POST',
        body: JSON.stringify({
          proactive: {
            enabled: $('cfgProactiveEnabled').value === 'true',
            skipWhenLlmBusy: $('cfgSkipBusy').value === 'true',
            dailyCap: Number($('cfgProactiveCap').value) || 5,
            idleMinMinutes: Number($('cfgProactiveIdle').value) || 45,
            checkMinMinutes: minCheck,
            checkMaxMinutes: maxCheck,
            probability: Number($('cfgProactiveProb').value) || 0.35,
            quietStartHour: Math.max(0, Math.min(23, Number($('cfgQuietStart').value) || 0)),
            quietEndHour: Math.max(0, Math.min(23, Number($('cfgQuietEnd').value) || 0)),
          },
          qq: {
            debounceMs: Number($('cfgDebounceMs').value) || 10000,
            allowPrivate: allow,
          },
        }),
      });
      if (res.config) { state.config = res.config; fillConfigInputs(); }
      if (res.proactiveStatus) { state.proactiveStatus = res.proactiveStatus; renderProactiveStatus(); }
      toast('主动搭话策略、免打扰时段与白名单已保存');
    } catch (err) { toast(err.message, true); }
  });

  // 日记日期切换
  $('diaryDaySelect').addEventListener('change', (e) => void loadDiaryDay(e.target.value));

  // ── 交互式图标定制工坊事件 ──────────────────────────────────────────────────
  const iconCanvas = $('iconEditorCanvas');
  if (iconCanvas) {
    iconCanvas.addEventListener('pointerdown', (e) => {
      state.iconDragging = true;
      iconCanvas.classList.add('dragging');
      iconCanvas.setPointerCapture(e.pointerId);
      state.iconDragStart = {
        x: e.clientX,
        y: e.clientY,
        offX: Number(state.iconSettings.offsetX) || 0,
        offY: Number(state.iconSettings.offsetY) || 0,
      };
      renderIconWorkspace();
    });
    iconCanvas.addEventListener('pointermove', (e) => {
      if (!state.iconDragging || !state.iconDragStart) return;
      const rect = iconCanvas.getBoundingClientRect();
      const ratio = 512 / Math.max(1, rect.width);
      let nx = Math.round(state.iconDragStart.offX + (e.clientX - state.iconDragStart.x) * ratio);
      let ny = Math.round(state.iconDragStart.offY + (e.clientY - state.iconDragStart.y) * ratio);
      // 接近正中心时轻微吸附（±6px）
      if (Math.abs(nx) <= 6) nx = 0;
      if (Math.abs(ny) <= 6) ny = 0;
      state.iconSettings.offsetX = Math.max(-220, Math.min(220, nx));
      state.iconSettings.offsetY = Math.max(-220, Math.min(220, ny));
      syncIconControlsFromState();
      renderIconWorkspace();
    });
    const endDrag = () => {
      if (!state.iconDragging) return;
      state.iconDragging = false;
      state.iconDragStart = null;
      iconCanvas.classList.remove('dragging');
      renderIconWorkspace();
    };
    iconCanvas.addEventListener('pointerup', endDrag);
    iconCanvas.addEventListener('pointercancel', endDrag);
    iconCanvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.04 : -0.04;
      const next = Math.max(0.5, Math.min(2.2, Number((state.iconSettings.scale + delta).toFixed(2))));
      state.iconSettings.scale = next;
      syncIconControlsFromState();
      renderIconWorkspace();
    }, { passive: false });
  }

  $('iconScaleRange').addEventListener('input', (e) => {
    state.iconSettings.scale = Number(e.target.value) / 100;
    syncIconControlsFromState();
    renderIconWorkspace();
  });
  $('iconOffXRange').addEventListener('input', (e) => {
    state.iconSettings.offsetX = Number(e.target.value);
    syncIconControlsFromState();
    renderIconWorkspace();
  });
  $('iconOffYRange').addEventListener('input', (e) => {
    state.iconSettings.offsetY = Number(e.target.value);
    syncIconControlsFromState();
    renderIconWorkspace();
  });
  $('iconRadiusRange').addEventListener('input', (e) => {
    state.iconSettings.radiusPct = Number(e.target.value);
    syncIconControlsFromState();
    renderIconWorkspace();
  });
  $('iconPadRange').addEventListener('input', (e) => {
    state.iconSettings.paddingPct = Number(e.target.value);
    syncIconControlsFromState();
    renderIconWorkspace();
  });

  $('btnResetScale').addEventListener('click', () => {
    state.iconSettings.scale = 1.06;
    syncIconControlsFromState();
    renderIconWorkspace();
  });
  $('btnResetX').addEventListener('click', () => {
    state.iconSettings.offsetX = 0;
    syncIconControlsFromState();
    renderIconWorkspace();
  });
  $('btnResetY').addEventListener('click', () => {
    state.iconSettings.offsetY = 0;
    syncIconControlsFromState();
    renderIconWorkspace();
  });
  $('btnIconCenter').addEventListener('click', () => {
    state.iconSettings.scale = 1.06;
    state.iconSettings.offsetX = 0;
    state.iconSettings.offsetY = 0;
    syncIconControlsFromState();
    renderIconWorkspace();
    toast('已复位：人脸正中心对齐');
  });

  $('iconShapePresets').addEventListener('click', (e) => {
    const btn = e.target.closest('.preset-pill');
    if (!btn) return;
    state.iconSettings.radiusPct = Number(btn.dataset.radius);
    syncIconControlsFromState();
    renderIconWorkspace();
  });

  $('iconBgSwatches').addEventListener('click', (e) => {
    const btn = e.target.closest('.swatch-btn');
    if (!btn) return;
    const color = btn.dataset.color;
    if (color === 'transparent') {
      state.iconSettings.transparentBg = true;
    } else {
      state.iconSettings.transparentBg = false;
      state.iconSettings.bgColor = color;
    }
    syncIconControlsFromState();
    renderIconWorkspace();
  });
  $('iconBgPicker').addEventListener('input', (e) => {
    state.iconSettings.transparentBg = false;
    state.iconSettings.bgColor = e.target.value;
    syncIconControlsFromState();
    renderIconWorkspace();
  });

  for (const [id, key] of [
    ['iconRemoveWhiteBg', 'removeWhiteBg'],
    ['iconBgGradient', 'bgGradient'],
    ['iconShadow', 'shadow'],
    ['iconShowArrowGuide', 'showArrowGuide'],
  ]) {
    $(id).addEventListener('change', (e) => {
      state.iconSettings[key] = e.target.checked;
      renderIconWorkspace();
    });
  }

  $('btnIconUpload').addEventListener('click', () => $('iconFileInput').click());
  $('iconFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const reader = new FileReader();
      const dataUrl = await new Promise((resolve, reject) => {
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('读取图片失败'));
        reader.readAsDataURL(file);
      });
      const img = await loadImageUrl(dataUrl);
      state.iconImgCustomRaw = img;
      state.iconImgCustomCutout = makeClientCutoutCanvas(img);
      state.iconCustomPendingBase64 = dataUrl;
      state.iconSettings.useCustomUpload = true;
      state.iconSettings.scale = 1.05;
      state.iconSettings.offsetX = 0;
      state.iconSettings.offsetY = 0;
      syncIconControlsFromState();
      renderIconWorkspace();
      toast('已载入新图片，拖动缩放满意后点「保存并应用到桌面」');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('btnIconResetSource').addEventListener('click', () => {
    state.iconSettings.useCustomUpload = false;
    state.iconCustomPendingBase64 = '';
    state.iconSettings.scale = 1.06;
    state.iconSettings.offsetX = 0;
    state.iconSettings.offsetY = 0;
    syncIconControlsFromState();
    renderIconWorkspace();
    toast('已切回默认图标');
  });

  $('btnApplyIcon').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const fb = $('iconApplyFeedback');
    btn.disabled = true;
    btn.textContent = '生成多尺寸图标并刷新桌面…';
    try {
      const exportPng = (sz) => {
        const cv = document.createElement('canvas');
        renderCleanIconCanvas(cv, sz);
        return cv.toDataURL('image/png');
      };
      const icoSizes = [16, 24, 32, 48, 64, 128, 256];
      const icoSlices = icoSizes.map((sz) => ({ size: sz, base64: exportPng(sz) }));
      const png512 = exportPng(512);
      const png192 = exportPng(192);

      const res = await api('/api/icon/save', {
        method: 'POST',
        body: JSON.stringify({
          png512,
          png192,
          icoSlices,
          settings: state.iconSettings,
          customSourceBase64: state.iconCustomPendingBase64 || '',
        }),
      });
      state.iconCustomPendingBase64 = '';
      refreshLiveAppIcons(res.version || Date.now());
      fb.className = 'feedback-banner ok';
      fb.textContent = '新图标已应用到桌面快捷方式（聊天助手）、浏览器标签与控制台头像！如桌面暂未变化，在桌面按一下 F5 刷新即可。';
      fb.classList.remove('hidden');
      toast('自定义图标已保存并立即生效');
    } catch (err) {
      fb.className = 'feedback-banner danger';
      fb.textContent = `保存图标失败：${err.message}`;
      fb.classList.remove('hidden');
      toast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '保存并应用到桌面';
    }
  });
}

// 启动
bindEvents();
connectSSE();
void loadOverview().catch((err) => toast(`初始化加载失败：${err.message}`, true));
