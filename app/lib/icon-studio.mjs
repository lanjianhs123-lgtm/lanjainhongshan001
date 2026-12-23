import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { APP_DIR, STATE_DIR, atomicWriteJson } from './config.mjs';

export const ICON_SETTINGS_FILE = path.join(STATE_DIR, 'icon-settings.json');
export const ICON_SOURCE_CUTOUT = path.join(STATE_DIR, 'icon-source-cutout.png');
export const ICON_SOURCE_RAW = path.join(STATE_DIR, 'icon-source-raw.png');
export const ICON_CUSTOM_UPLOAD = path.join(STATE_DIR, 'icon-custom-upload.png');
export const ICONS_DIR = path.join(APP_DIR, 'icons');

export const DEFAULT_ICON_SETTINGS = {
  scale: 1.06,
  offsetX: 0,
  offsetY: 0,
  radiusPct: 18, // 小圆角方框 (0 = 直角, 18 = 小圆角方形, 50 = 圆形)
  paddingPct: 4,
  bgColor: '#CAE4FF',
  bgGradient: true,
  transparentBg: false,
  removeWhiteBg: true,
  shadow: true,
  useCustomUpload: false,
  showArrowGuide: true,
  updatedAt: 0,
};

export function loadIconSettings() {
  try {
    if (fs.existsSync(ICON_SETTINGS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ICON_SETTINGS_FILE, 'utf8'));
      return { ...DEFAULT_ICON_SETTINGS, ...(parsed || {}) };
    }
  } catch {}
  return { ...DEFAULT_ICON_SETTINGS };
}

export function saveIconSettings(next) {
  const merged = { ...DEFAULT_ICON_SETTINGS, ...(next || {}), updatedAt: Date.now() };
  atomicWriteJson(ICON_SETTINGS_FILE, merged);
  return merged;
}

/** 纯原生零依赖封装标准多分辨率 PNG-in-ICO 二进制文件（Windows 10/11 & 现代浏览器全支持） */
export function packMultiSizeIco(entries) {
  const valid = (entries || [])
    .filter((e) => e && Number(e.size) > 0 && Buffer.isBuffer(e.buf) && e.buf.length > 0)
    .sort((a, b) => a.size - b.size);
  if (!valid.length) throw new Error('缺少有效图标切片');

  const headerSize = 6 + 16 * valid.length;
  let totalSize = headerSize;
  for (const e of valid) totalSize += e.buf.length;

  const out = Buffer.alloc(totalSize);
  out.writeUInt16LE(0, 0); // reserved
  out.writeUInt16LE(1, 2); // type = 1 (ICO)
  out.writeUInt16LE(valid.length, 4);

  let offset = headerSize;
  for (let i = 0; i < valid.length; i++) {
    const { size, buf } = valid[i];
    const dirPos = 6 + i * 16;
    out.writeUInt8(size >= 256 ? 0 : size, dirPos);
    out.writeUInt8(size >= 256 ? 0 : size, dirPos + 1);
    out.writeUInt8(0, dirPos + 2); // color count
    out.writeUInt8(0, dirPos + 3); // reserved
    out.writeUInt16LE(1, dirPos + 4); // planes
    out.writeUInt16LE(32, dirPos + 6); // bpp
    out.writeUInt32LE(buf.length, dirPos + 8);
    out.writeUInt32LE(offset, dirPos + 12);
    buf.copy(out, offset);
    offset += buf.length;
  }
  return out;
}

function decodeBase64Png(b64) {
  const clean = String(b64 || '').replace(/^data:image\/[^;]+;base64,/, '').trim();
  if (!clean) return null;
  return Buffer.from(clean, 'base64');
}

/** 更新 Windows 桌面快捷方式图标指向新版本号 .ico（彻底绕过资源管理器旧路径图标缓存） */
export function refreshDesktopShortcutIcon(icoFilePath) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ ok: true, skipped: true });
    const escapedIco = String(icoFilePath).replace(/'/g, "''");
    const rootDir = path.resolve(APP_DIR, '..').replace(/'/g, "''");
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
$desktop = [Environment]::GetFolderPath('Desktop')
$lnkPath = Join-Path $desktop 'DualStudio.lnk'
$wsh = New-Object -ComObject WScript.Shell
$s = $wsh.CreateShortcut($lnkPath)
if (-not $s.TargetPath) {
  $s.TargetPath = Join-Path '${rootDir}' '2_start.bat'
  $s.WorkingDirectory = '${rootDir}'
}
$s.IconLocation = '${escapedIco},0'
$s.Save()
$env:LIB = ''
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class IconShellNotify {
    [DllImport("shell32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    public static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);
}
"@
[IconShellNotify]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
& ie4uinit.exe -show | Out-Null
Write-Output 'OK'
`;
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      windowsHide: true,
      timeout: 12000,
    }, (err, stdout) => {
      resolve({ ok: !err, detail: String(stdout || err?.message || '').trim() });
    });
  });
}

export async function applyCustomIcon({ png512, png192, icoSlices, settings, customSourceBase64 }) {
  const buf512 = decodeBase64Png(png512);
  if (!buf512 || buf512.length < 200) throw new Error('无效的 512px 图标数据');
  const buf192 = decodeBase64Png(png192) || buf512;

  const slices = [];
  if (Array.isArray(icoSlices) && icoSlices.length) {
    for (const item of icoSlices) {
      const sz = Number(item?.size);
      const buf = decodeBase64Png(item?.base64);
      if (sz >= 16 && sz <= 256 && buf && buf.length > 64) {
        slices.push({ size: sz, buf });
      }
    }
  }
  if (!slices.length) {
    slices.push({ size: 256, buf: buf512 });
  }

  const icoBuf = packMultiSizeIco(slices);
  const pubDir = path.join(APP_DIR, 'public');
  fs.mkdirSync(pubDir, { recursive: true });
  fs.mkdirSync(ICONS_DIR, { recursive: true });
  fs.mkdirSync(STATE_DIR, { recursive: true });

  // 写入网页与标准路径
  fs.writeFileSync(path.join(pubDir, 'icon.png'), buf512);
  fs.writeFileSync(path.join(pubDir, 'icon-192.png'), buf192);
  fs.writeFileSync(path.join(pubDir, 'favicon.ico'), icoBuf);
  fs.writeFileSync(path.join(APP_DIR, 'icon.ico'), icoBuf);

  // 写入带时间戳版本号的 .ico，让桌面快捷方式零缓存延迟立刻切换
  const stamp = Date.now();
  const versionedIco = path.join(ICONS_DIR, `app_${stamp}.ico`);
  fs.writeFileSync(versionedIco, icoBuf);

  // 清理旧版本号 .ico，仅保留最新 3 个
  try {
    const olds = fs.readdirSync(ICONS_DIR)
      .filter((f) => /^app_\d+\.ico$/.test(f))
      .sort()
      .reverse();
    for (const old of olds.slice(3)) {
      try { fs.unlinkSync(path.join(ICONS_DIR, old)); } catch {}
    }
  } catch {}

  if (customSourceBase64) {
    const srcBuf = decodeBase64Png(customSourceBase64);
    if (srcBuf && srcBuf.length > 200) {
      fs.writeFileSync(ICON_CUSTOM_UPLOAD, srcBuf);
    }
  }

  const savedSettings = saveIconSettings(settings);
  const desktopRes = await refreshDesktopShortcutIcon(versionedIco);

  // 顺手清理独立 Edge App 配置文件里的旧 Favicon 缓存（若未锁定时立即生效，托盘图标也会在 3 秒内自动热刷新）
  try {
    const edgeFav = path.resolve(APP_DIR, '..', 'data', 'edge-app-profile', 'Default', 'Favicons');
    if (fs.existsSync(edgeFav)) fs.unlinkSync(edgeFav);
  } catch {}

  return {
    ok: true,
    version: stamp,
    versionedIco,
    desktopRefreshed: desktopRes.ok,
    settings: savedSettings,
  };
}
