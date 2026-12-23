import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ONEBOT_DIR } from './config.mjs';

export class OneBotClient {
  constructor(getConfig, { onMessage, onPoke, onStatusChange, onLog } = {}) {
    this.getConfig = getConfig;
    this.onMessage = onMessage || (() => {});
    this.onPoke = onPoke || (() => {});
    this.onStatusChange = onStatusChange || (() => {});
    this.onLog = onLog || (() => {});

    this.ws = null;
    this.reconnectTimer = null;
    this.stopped = false;

    this.status = {
      wsConnected: false,
      httpOk: false,
      selfId: '',
      selfNickname: '',
      lastEventAt: 0,
      lastError: '',
      reconnectCount: 0,
    };
  }

  start() {
    this.stopped = false;
    this.connect();
    void this.checkHttpStatus();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
  }

  reconnect() {
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.status.wsConnected = false;
    this.onStatusChange(this.getStatus());
    this.connect();
    void this.checkHttpStatus();
  }

  getStatus() {
    const cfg = this.getConfig();
    return {
      ...this.status,
      wsUrl: cfg.qq?.wsUrl || '',
      httpUrl: cfg.qq?.httpUrl || '',
    };
  }

  connect() {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const cfg = this.getConfig();
    const rawUrl = String(cfg.qq?.wsUrl || 'ws://127.0.0.1:3003').trim();
    const token = String(cfg.qq?.accessToken || '').trim();
    let wsUrl = rawUrl;
    if (token) {
      const sep = wsUrl.includes('?') ? '&' : '?';
      wsUrl = `${wsUrl}${sep}access_token=${encodeURIComponent(token)}`;
    }

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener('open', () => {
        this.status.wsConnected = true;
        this.status.lastError = '';
        this.onLog('OneBot v11 WebSocket 已连接');
        this.onStatusChange(this.getStatus());
        void this.checkHttpStatus();
      });

      ws.addEventListener('message', (ev) => {
        this.status.lastEventAt = Date.now();
        let data;
        try {
          data = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        } catch {
          return;
        }
        this._handleEvent(data);
      });

      ws.addEventListener('error', () => {
        this.status.lastError = 'WebSocket 连接失败（请确认 OneBot v11 网关已启动）';
      });

      ws.addEventListener('close', () => {
        const wasConnected = this.status.wsConnected;
        this.status.wsConnected = false;
        this.ws = null;
        if (wasConnected) this.onLog('OneBot WebSocket 断开，5 秒后自动重连');
        this.onStatusChange(this.getStatus());
        if (!this.stopped) {
          this.status.reconnectCount++;
          this.reconnectTimer = setTimeout(() => this.connect(), 5000);
          this.reconnectTimer.unref?.();
        }
      });
    } catch (err) {
      this.status.wsConnected = false;
      this.status.lastError = err?.message || String(err);
      this.onStatusChange(this.getStatus());
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this.connect(), 5000);
        this.reconnectTimer.unref?.();
      }
    }
  }

  _extractPlainText(event) {
    if (Array.isArray(event.message)) {
      const parts = [];
      for (const seg of event.message) {
        if (!seg || typeof seg !== 'object') continue;
        if (seg.type === 'text') parts.push(seg.data?.text || '');
        else if (seg.type === 'image') parts.push('[图片]');
        else if (seg.type === 'face') parts.push('[表情]');
        else if (seg.type === 'record') parts.push('[语音]');
        else if (seg.type === 'reply') parts.push('[引用回复] ');
      }
      return parts.join('').trim();
    }
    return String(event.raw_message || event.message || '')
      .replace(/\[CQ:image[^\]]*\]/g, '[图片]')
      .replace(/\[CQ:face[^\]]*\]/g, '[表情]')
      .replace(/\[CQ:record[^\]]*\]/g, '[语音]')
      .replace(/\[CQ:reply[^\]]*\]/g, '[引用] ')
      .replace(/\[CQ:[^\]]*\]/g, '')
      .trim();
  }

  _extractImages(event) {
    const out = [];
    if (Array.isArray(event.message)) {
      for (const seg of event.message) {
        if (!seg || typeof seg !== 'object' || seg.type !== 'image') continue;
        const url = String(seg.data?.url || '').trim();
        const file = String(seg.data?.file || '').trim();
        if (url || file) out.push({ url, file });
      }
    }
    if (!out.length) {
      const raw = String(event.raw_message || event.message || '');
      const re = /\[CQ:image,([^\]]+)\]/g;
      let m;
      while ((m = re.exec(raw)) !== null) {
        const kv = m[1];
        const um = kv.match(/(?:^|,)url=([^,\]]+)/);
        const fm = kv.match(/(?:^|,)file=([^,\]]+)/);
        const url = um ? um[1].replace(/&amp;/g, '&').trim() : '';
        const file = fm ? fm[1].trim() : '';
        if (url || file) out.push({ url, file });
      }
    }
    return out.slice(0, 4);
  }

  async resolveImageDataUrls(imageRefs = []) {
    const dataUrls = [];
    const guessMime = (buf, hdrType = '') => {
      if (hdrType && hdrType.startsWith('image/')) return hdrType.split(';')[0].trim();
      if (buf.length >= 4) {
        if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
        if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
        if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
        if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return 'image/webp';
      }
      return 'image/jpeg';
    };

    for (const ref of (imageRefs || []).slice(0, 3)) {
      let url = String(ref?.url || '').trim();
      let file = String(ref?.file || '').trim();
      let buf = null;
      let mime = '';

      const tryFetch = async (u) => {
        if (!u || !/^https?:\/\//i.test(u)) return null;
        try {
          const r = await fetch(u, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            signal: AbortSignal.timeout(10000),
          });
          if (!r.ok) return null;
          const ab = await r.arrayBuffer();
          if (!ab || ab.byteLength < 64 || ab.byteLength > 8 * 1024 * 1024) return null;
          return { buf: Buffer.from(ab), ct: String(r.headers.get('content-type') || '') };
        } catch {
          return null;
        }
      };

      if (url) {
        const fetched = await tryFetch(url);
        if (fetched) { buf = fetched.buf; mime = fetched.ct; }
      }
      if (!buf && file) {
        if (fs.existsSync(file)) {
          try {
            const b = fs.readFileSync(file);
            if (b.length >= 64 && b.length <= 8 * 1024 * 1024) buf = b;
          } catch {}
        }
        if (!buf) {
          try {
            const info = await this.callApi('get_image', { file });
            if (info?.base64) {
              buf = Buffer.from(String(info.base64), 'base64');
            } else if (info?.file && fs.existsSync(info.file)) {
              buf = fs.readFileSync(info.file);
            } else if (info?.url) {
              const fetched = await tryFetch(info.url);
              if (fetched) { buf = fetched.buf; mime = fetched.ct; }
            }
          } catch {}
        }
      }
      if (buf && buf.length >= 64) {
        const finalMime = guessMime(buf, mime);
        dataUrls.push(`data:${finalMime};base64,${buf.toString('base64')}`);
      }
    }
    return dataUrls;
  }

  _handleEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (event.self_id && !this.status.selfId) this.status.selfId = String(event.self_id);

    if (event.post_type === 'message' && event.message_type === 'private') {
      const userId = Number(event.user_id);
      if (!userId || String(userId) === String(event.self_id)) return;
      const text = this._extractPlainText(event);
      const images = this._extractImages(event);
      if (!text && !images.length) return;
      this.onMessage({
        userId,
        nickname: event.sender?.nickname || String(userId),
        messageId: event.message_id,
        text: text || '[图片]',
        images,
        time: (Number(event.time) || Math.floor(Date.now() / 1000)) * 1000,
      });
    } else if (event.post_type === 'notice' && event.notice_type === 'notify' && event.sub_type === 'poke') {
      const userId = Number(event.user_id);
      const targetId = Number(event.target_id);
      if (userId && (!targetId || String(targetId) === String(event.self_id))) {
        this.onPoke({ userId, time: Date.now() });
      }
    }
  }

  async callApi(action, params = {}) {
    const cfg = this.getConfig();
    const base = String(cfg.qq?.httpUrl || 'http://127.0.0.1:3002').replace(/\/+$/, '');
    const token = String(cfg.qq?.accessToken || '').trim();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${base}/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`OneBot HTTP ${res.status}`);
    const data = await res.json();
    if (data?.status === 'failed' || (typeof data?.retcode === 'number' && data.retcode !== 0)) {
      throw new Error(data?.message || data?.wording || `OneBot retcode=${data?.retcode}`);
    }
    return data?.data ?? data;
  }

  async checkHttpStatus() {
    try {
      const info = await this.callApi('get_login_info', {});
      this.status.httpOk = true;
      if (info?.user_id) this.status.selfId = String(info.user_id);
      if (info?.nickname) this.status.selfNickname = String(info.nickname);
      this.onStatusChange(this.getStatus());
      return true;
    } catch {
      this.status.httpOk = false;
      this.onStatusChange(this.getStatus());
      return false;
    }
  }

  async sendPrivateText(userId, text) {
    return this.callApi('send_private_msg', {
      user_id: Number(userId),
      message: [{ type: 'text', data: { text: String(text) } }],
    });
  }

  async sendPrivateVoice(userId, wavFilePath) {
    const b64 = fs.readFileSync(wavFilePath).toString('base64');
    return this.callApi('send_private_msg', {
      user_id: Number(userId),
      message: [{ type: 'record', data: { file: `base64://${b64}` } }],
    });
  }

  launchBundledOneBot() {
    const vbs = path.resolve(ONEBOT_DIR, '..', 'scripts', 'run-hidden.vbs');
    const entry = path.join(ONEBOT_DIR, 'index.mjs');
    if (fs.existsSync(entry)) {
      if (process.platform === 'win32' && fs.existsSync(vbs)) {
        const child = spawn('wscript.exe', [vbs, '--cwd', ONEBOT_DIR, process.execPath, entry], {
          cwd: ONEBOT_DIR,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
      } else {
        const child = spawn(process.execPath, [entry], {
          cwd: ONEBOT_DIR,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
      }
      return { ok: true, path: entry };
    }
    const bat = path.join(ONEBOT_DIR, 'launcher.bat');
    if (!fs.existsSync(bat)) throw new Error(`未找到本地 OneBot 网关启动器：${bat}`);
    const child = spawn('wscript.exe', [vbs, '--cwd', ONEBOT_DIR, 'cmd.exe', '/c', bat], {
      cwd: ONEBOT_DIR,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return { ok: true, path: bat };
  }
}
