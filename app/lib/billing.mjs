import fs from 'node:fs';
import { BILLING_FILE, atomicWriteJson, localDayKey } from './config.mjs';

/**
 * DeepSeek 官方 API 人民币定价表（单位：元 / 百万 Tokens）
 * 峰谷时段（北京时间 GMT+8）：
 * - 高峰：周一至周五（不含法定节假日）09:00–12:00、14:00–18:00
 * - 空闲：其余时段及周末全天（高峰价的 50%）
 */
export const DEEPSEEK_PRICING_RMB = {
  'deepseek-flash': {
    label: 'DeepSeek Flash',
    offPeak: { hit: 0.02, miss: 1.0, output: 4.0 },
    peak: { hit: 0.04, miss: 2.0, output: 8.0 },
  },
  'deepseek-v4-pro': {
    label: 'DeepSeek V4 Pro',
    offPeak: { hit: 0.15, miss: 4.5, output: 13.5 },
    peak: { hit: 0.3, miss: 9.0, output: 27.0 },
  },
};

function resolvePriceEntry(model) {
  const m = String(model || 'deepseek-flash').trim().toLowerCase();
  if (m.includes('pro')) return { key: 'deepseek-v4-pro', ...DEEPSEEK_PRICING_RMB['deepseek-v4-pro'] };
  return { key: 'deepseek-flash', ...DEEPSEEK_PRICING_RMB['deepseek-flash'] };
}

/** 判断指定时间戳是否处于 DeepSeek 北京时间高峰时段（按工作日近似，未内置法定节假日调休表） */
export function isDeepseekPeakHour(ts = Date.now()) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(new Date(ts)).map((p) => [p.type, p.value]));
    const wd = parts.weekday;
    if (wd === 'Sat' || wd === 'Sun') return false;
    const h = Number(parts.hour) % 24;
    return (h >= 9 && h < 12) || (h >= 14 && h < 18);
  } catch {
    const d = new Date(ts);
    const day = d.getDay();
    if (day === 0 || day === 6) return false;
    const h = d.getHours();
    return (h >= 9 && h < 12) || (h >= 14 && h < 18);
  }
}

export function calcDeepseekCost({ model = 'deepseek-flash', cacheHit = 0, cacheMiss = 0, output = 0, at = Date.now() }) {
  const entry = resolvePriceEntry(model);
  const peak = isDeepseekPeakHour(at);
  const rate = peak ? entry.peak : entry.offPeak;
  const hitCost = (Math.max(0, Number(cacheHit) || 0) / 1e6) * rate.hit;
  const missCost = (Math.max(0, Number(cacheMiss) || 0) / 1e6) * rate.miss;
  const outCost = (Math.max(0, Number(output) || 0) / 1e6) * rate.output;
  return {
    modelKey: entry.key,
    peak,
    rate,
    hitCost: Number(hitCost.toFixed(6)),
    missCost: Number(missCost.toFixed(6)),
    outCost: Number(outCost.toFixed(6)),
    costYuan: Number((hitCost + missCost + outCost).toFixed(6)),
  };
}

function emptyBucket() {
  return { calls: 0, cacheHit: 0, cacheMiss: 0, output: 0, costYuan: 0 };
}

function emptyLedger() {
  return {
    version: 1,
    updatedAt: Date.now(),
    total: emptyBucket(),
    byDay: {},
    recent: [],
  };
}

function addToBucket(bucket, { cacheHit, cacheMiss, output, costYuan }) {
  bucket.calls += 1;
  bucket.cacheHit += cacheHit;
  bucket.cacheMiss += cacheMiss;
  bucket.output += output;
  bucket.costYuan = Number((bucket.costYuan + costYuan).toFixed(6));
}

export class BillingTracker {
  constructor(filePath = BILLING_FILE) {
    this.filePath = filePath;
    this.ledger = this._load();
    this.lastBalance = null;
  }

  _load() {
    if (!fs.existsSync(this.filePath)) return emptyLedger();
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return {
        version: 1,
        updatedAt: Number(raw?.updatedAt) || Date.now(),
        total: { ...emptyBucket(), ...(raw?.total || {}) },
        byDay: raw?.byDay && typeof raw.byDay === 'object' ? raw.byDay : {},
        recent: Array.isArray(raw?.recent) ? raw.recent.slice(0, 30) : [],
      };
    } catch {
      return emptyLedger();
    }
  }

  _save() {
    this.ledger.updatedAt = Date.now();
    // 仅保留最近 90 天统计，避免文件无限膨胀
    const days = Object.keys(this.ledger.byDay).sort().reverse();
    for (const oldDay of days.slice(90)) {
      delete this.ledger.byDay[oldDay];
    }
    atomicWriteJson(this.filePath, this.ledger);
  }

  recordUsage({ model = 'deepseek-flash', cacheHit = 0, cacheMiss = 0, output = 0, totalMs = 0, source = 'chat', at = Date.now() }) {
    const hit = Math.max(0, Math.round(Number(cacheHit) || 0));
    const miss = Math.max(0, Math.round(Number(cacheMiss) || 0));
    const out = Math.max(0, Math.round(Number(output) || 0));
    const calc = calcDeepseekCost({ model, cacheHit: hit, cacheMiss: miss, output: out, at });
    const day = localDayKey(at);

    addToBucket(this.ledger.total, { cacheHit: hit, cacheMiss: miss, output: out, costYuan: calc.costYuan });
    if (!this.ledger.byDay[day]) this.ledger.byDay[day] = emptyBucket();
    addToBucket(this.ledger.byDay[day], { cacheHit: hit, cacheMiss: miss, output: out, costYuan: calc.costYuan });

    const entry = {
      at,
      day,
      model: String(model || calc.modelKey),
      peak: calc.peak,
      cacheHit: hit,
      cacheMiss: miss,
      output: out,
      costYuan: calc.costYuan,
      totalMs: Math.round(Number(totalMs) || 0),
      source: String(source || 'chat'),
    };
    this.ledger.recent.unshift(entry);
    if (this.ledger.recent.length > 30) this.ledger.recent.length = 30;
    this._save();
    return entry;
  }

  reset() {
    this.ledger = emptyLedger();
    this._save();
    return this.getSummary();
  }

  setLastBalance(bal) {
    this.lastBalance = bal;
  }

  getSummary(activeModel = 'deepseek-flash') {
    const now = Date.now();
    const todayKey = localDayKey(now);
    const monthPrefix = todayKey.slice(0, 7);

    const today = { ...emptyBucket(), ...(this.ledger.byDay[todayKey] || {}) };
    const month = emptyBucket();
    for (const [day, b] of Object.entries(this.ledger.byDay)) {
      if (day.startsWith(monthPrefix)) {
        month.calls += Number(b.calls) || 0;
        month.cacheHit += Number(b.cacheHit) || 0;
        month.cacheMiss += Number(b.cacheMiss) || 0;
        month.output += Number(b.output) || 0;
        month.costYuan = Number((month.costYuan + (Number(b.costYuan) || 0)).toFixed(6));
      }
    }

    const totalInput = this.ledger.total.cacheHit + this.ledger.total.cacheMiss;
    const totalHitRate = totalInput > 0 ? Number(((this.ledger.total.cacheHit / totalInput) * 100).toFixed(1)) : 0;
    const priceEntry = resolvePriceEntry(activeModel);
    const peakNow = isDeepseekPeakHour(now);

    return {
      today,
      month,
      total: { ...this.ledger.total, hitRate: totalHitRate },
      recent: this.ledger.recent.slice(0, 15),
      activeModel: priceEntry.key,
      activeModelLabel: priceEntry.label,
      isPeakNow: peakNow,
      currentRate: peakNow ? priceEntry.peak : priceEntry.offPeak,
      rates: {
        peak: priceEntry.peak,
        offPeak: priceEntry.offPeak,
      },
      balance: this.lastBalance,
      updatedAt: this.ledger.updatedAt,
    };
  }
}

/** 查询 DeepSeek 官方账户余额（GET /user/balance） */
export async function fetchDeepseekBalance(cfg) {
  const ds = cfg?.llm?.deepseek || {};
  const apiKey = String(ds.apiKey || '').trim();
  if (!apiKey) {
    return { ok: false, error: '尚未填写 DeepSeek API Key' };
  }
  const base = String(ds.baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  let res;
  try {
    res = await fetch(`${base}/user/balance`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    return { ok: false, error: `查询 DeepSeek 余额失败：${err?.message || err}` };
  }

  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = body?.error?.message || body?.message || `HTTP ${res.status}`;
    if (res.status === 401) {
      return { ok: false, error: 'DeepSeek API Key 无效或未授权，请检查密钥' };
    }
    return { ok: false, error: `查询余额失败：${msg}` };
  }

  const infos = Array.isArray(body?.balance_infos) ? body.balance_infos : [];
  const preferred = infos.find((x) => x.currency === 'CNY') || infos[0] || {};
  return {
    ok: true,
    isAvailable: Boolean(body?.is_available),
    currency: preferred.currency || 'CNY',
    totalBalance: String(preferred.total_balance ?? '0.00'),
    grantedBalance: String(preferred.granted_balance ?? '0.00'),
    toppedUpBalance: String(preferred.topped_up_balance ?? '0.00'),
    checkedAt: Date.now(),
  };
}
