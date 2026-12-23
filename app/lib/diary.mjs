import fs from 'node:fs';
import path from 'node:path';
import { DIARY_DIR, localClock, localDayKey } from './config.mjs';

export function safeConvFolder(convKey) {
  return String(convKey || 'private:default').replace(/[\\/:*?"<>|]/g, '_');
}

export function convDiaryDir(convKey) {
  return path.join(DIARY_DIR, safeConvFolder(convKey));
}

export function appendDiaryLine(convKey, who, text, ms = Date.now()) {
  const clean = String(text ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!clean) return;
  const dir = convDiaryDir(convKey);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${localDayKey(ms)}.md`);
  const line = `${localClock(ms)}\t${who}\t${clean}\n`;
  fs.appendFileSync(file, line, 'utf8');
}

export function listDiaryDays(convKey) {
  const dir = convDiaryDir(convKey);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .map((f) => {
      const full = path.join(dir, f);
      const st = fs.statSync(full);
      const lines = fs.readFileSync(full, 'utf8').split('\n').filter((l) => l.trim()).length;
      return { day: f.replace(/\.md$/, ''), size: st.size, lines, mtime: st.mtimeMs };
    })
    .sort((a, b) => b.day.localeCompare(a.day));
}

export function readDiaryDay(convKey, day) {
  const safeDay = String(day || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(safeDay)) throw new Error('日期格式需为 YYYY-MM-DD');
  const file = path.join(convDiaryDir(convKey), `${safeDay}.md`);
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  return raw.split('\n').filter((l) => l.trim()).map((line) => {
    const [time, who, ...rest] = line.split('\t');
    return { time: time || '', who: who || '', text: rest.join('\t').trim() };
  });
}

/** 读取最近 N 天（不含今天或含今天，按倒序取尾部）用于每日新会话的轻量背景衔接 */
export function readRecentDiarySummary(convKey, { days = 2, maxChars = 1600, excludeToday = true } = {}) {
  const today = localDayKey();
  const list = listDiaryDays(convKey)
    .filter((d) => !excludeToday || d.day !== today)
    .slice(0, Math.max(0, days))
    .reverse();
  if (!list.length) return '';
  const blocks = [];
  for (const item of list) {
    const entries = readDiaryDay(convKey, item.day);
    if (!entries.length) continue;
    const lines = entries.map((e) => `${e.time} ${e.who}：${e.text}`);
    blocks.push(`【${item.day}】\n${lines.join('\n')}`);
  }
  const full = blocks.join('\n\n');
  if (full.length <= maxChars) return full;
  return '…（前略）\n' + full.slice(full.length - maxChars);
}

/** 扫描所有日记提取“他”说过的 >=8 字句子，用于同步到艾宾浩斯遗忘曲线记忆库 */
export function collectDiaryForMemorySync(convKey, { minChars = 8 } = {}) {
  const dir = convDiaryDir(convKey);
  if (!fs.existsSync(dir)) return { entries: [], files: 0, totalLines: 0 };
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort();
  const seen = new Map();
  let totalLines = 0;
  for (const file of files) {
    const day = file.replace(/\.md$/, '');
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (!m) continue;
    const raw = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const [hhmm, who, ...rest] = line.split('\t');
      if (!hhmm || !who) continue;
      totalLines++;
      if (who === '我') continue;
      const body = rest.join('\t').trim();
      if (body.length < minChars) continue;
      const t = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
      if (!t) continue;
      const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(t[1]), Number(t[2]), 0, 0).getTime();
      if (!Number.isFinite(ts)) continue;
      const dedupeKey = body.slice(0, 40);
      if (!seen.has(dedupeKey)) {
        seen.set(dedupeKey, { text: body.slice(0, 2000), ts, kind: '对话', who });
      }
    }
  }
  return { entries: [...seen.values()], files: files.length, totalLines };
}
