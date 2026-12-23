import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MEMORY_ENGINE_DIR, MEMORY_HOME_DIR } from './config.mjs';
import { collectDiaryForMemorySync } from './diary.mjs';

let modsPromise = null;

async function loadEngineMods() {
  if (!modsPromise) {
    modsPromise = Promise.all([
      import(pathToFileURL(path.join(MEMORY_ENGINE_DIR, 'store.js')).href),
      import(pathToFileURL(path.join(MEMORY_ENGINE_DIR, 'decay.js')).href),
      import(pathToFileURL(path.join(MEMORY_ENGINE_DIR, 'recall.js')).href),
    ]).then(([storeMod, decayMod, recallMod]) => ({
      MemoryStore: storeMod.MemoryStore,
      retention: decayMod.retention,
      inferEmotion: decayMod.inferEmotion,
      recallFn: recallMod.recall,
    }));
  }
  return modsPromise;
}

export class MemoryManager {
  constructor() {
    this.store = null;
    this.retentionFn = null;
    this.recallFn = null;
    this.lastSync = null;
  }

  async init() {
    const mods = await loadEngineMods();
    this.store = new mods.MemoryStore({ home: MEMORY_HOME_DIR });
    this.retentionFn = mods.retention;
    this.recallFn = mods.recallFn;
    return this;
  }

  async ensure() {
    if (!this.store) await this.init();
  }

  async stats() {
    await this.ensure();
    const rows = this.store.read();
    const now = Date.now();
    let active = 0;
    let fading = 0;
    let dormant = 0;
    const kinds = {};
    for (const r of rows) {
      const ret = this.retentionFn(r, now);
      if (ret >= 0.65) active++;
      else if (ret >= 0.35) fading++;
      else dormant++;
      kinds[r.kind] = (kinds[r.kind] || 0) + 1;
    }
    return {
      total: rows.length,
      active,
      fading,
      dormant,
      kinds,
      lastSync: this.lastSync,
    };
  }

  async list({ q = '', kind = '', sort = 'retention', limit = 80, offset = 0 } = {}) {
    await this.ensure();
    const rows = this.store.read();
    const now = Date.now();
    const needle = String(q || '').trim().toLowerCase();
    let enriched = rows.map((r) => ({
      ...r,
      retention: Number(this.retentionFn(r, now).toFixed(3)),
    }));
    if (kind) enriched = enriched.filter((r) => r.kind === kind);
    if (needle) {
      enriched = enriched.filter((r) =>
        r.text.toLowerCase().includes(needle)
        || (r.kind && r.kind.toLowerCase().includes(needle))
        || (r.emotion || []).some((e) => String(e.tag || '').toLowerCase().includes(needle))
      );
    }
    if (sort === 'newest') enriched.sort((a, b) => b.ts - a.ts);
    else if (sort === 'heat') enriched.sort((a, b) => b.heat - a.heat || b.boosts - a.boosts || b.retention - a.retention);
    else if (sort === 'boosts') enriched.sort((a, b) => b.boosts - a.boosts || b.retention - a.retention);
    else enriched.sort((a, b) => b.retention - a.retention || b.heat - a.heat || b.ts - a.ts);

    const total = enriched.length;
    const items = enriched.slice(offset, offset + limit);
    return { total, items };
  }

  /**
   * 每日开局静态记忆召回（结合艾宾浩斯遗忘曲线保留度 + 关键词匹配 + 高热度核心记忆）
   * 不修改 boosts，保持只读稳定，避免重复刷高同一批词条。
   */
  async recallDailyCore({ query = '', limit = 12 } = {}) {
    await this.ensure();
    const rows = this.store.read();
    if (!rows.length) return [];
    const now = Date.now();
    const chosen = new Map();

    // 1. 关键词 + 遗忘曲线召回（约占 2/3）
    const qLimit = Math.max(4, Math.ceil(limit * 0.65));
    if (query && query.trim()) {
      const hits = this.recallFn(rows, { q: query, limit: qLimit }, now);
      for (const h of hits) {
        chosen.set(h.id, { ...h, retention: Number(this.retentionFn(h, now).toFixed(3)), source: 'recall' });
      }
    }

    // 2. 补充高保留度/高热度核心记忆（约占 1/3）
    const ranked = rows
      .map((r) => {
        const ret = this.retentionFn(r, now);
        const score = ret * (0.6 + 0.25 * r.heat + Math.min(0.4, r.boosts * 0.05));
        return { r, ret, score };
      })
      .sort((a, b) => b.score - a.score || b.r.ts - a.r.ts);

    for (const item of ranked) {
      if (chosen.size >= limit) break;
      if (!chosen.has(item.r.id)) {
        chosen.set(item.r.id, { ...item.r, retention: Number(item.ret.toFixed(3)), source: 'ebbinghaus' });
      }
    }
    return [...chosen.values()].slice(0, limit);
  }

  /**
   * 每轮收到用户消息后的实时动态召回（只挂在当轮 user 末尾，不破坏历史 KV 缓存）
   * 命中则自动给记忆 boost +1（艾宾浩斯复习强化！）
   */
  async recallForMessage(messageText, { limit = 3, excludeIds = new Set(), reinforce = true } = {}) {
    await this.ensure();
    const q = String(messageText || '').trim();
    if (q.length < 2) return [];
    const rows = this.store.read();
    if (!rows.length) return [];
    const now = Date.now();
    const rawHits = this.recallFn(rows, { q, limit: limit + 4, hops: 1 }, now);
    const filtered = rawHits.filter((h) => !excludeIds.has(h.id)).slice(0, limit);
    if (filtered.length && reinforce) {
      const selected = new Set(filtered.map((f) => f.id));
      for (const r of rows) {
        if (selected.has(r.id)) r.boosts = (r.boosts || 0) + 1;
      }
      this.store.write(rows);
    }
    return filtered.map((h) => ({
      id: h.id,
      kind: h.kind,
      text: h.text,
      ts: h.ts,
      retention: Number(this.retentionFn(h, now).toFixed(3)),
    }));
  }

  async add({ text, kind = '约定', heat = 2, who = '他' }) {
    await this.ensure();
    return this.store.save({ text, kind, heat, who });
  }

  async update(id, changes) {
    await this.ensure();
    return this.store.updateItem(id, changes);
  }

  async remove(id) {
    await this.ensure();
    return this.store.deleteItem(id);
  }

  async syncFromDiary(convKey) {
    await this.ensure();
    const collected = collectDiaryForMemorySync(convKey);
    let added = 0;
    let merged = 0;
    for (const entry of collected.entries) {
      const res = this.store.save({ text: entry.text, kind: entry.kind, ts: entry.ts, who: entry.who });
      if (res?.merged) merged++;
      else added++;
    }
    const total = this.store.read().length;
    this.lastSync = { at: Date.now(), files: collected.files, added, merged, total };
    return this.lastSync;
  }
}
