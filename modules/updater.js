/**
 * st-novel-reader: Manual Update Checker & SillyTavern Extension Updater
 *
 * Works with:
 *  - SillyTavern 1.12+ per-user installs (`global: false`, `data/<user>/extensions/st-novel-reader`)
 *  - Legacy global installs (`global: true`, `public/scripts/extensions/third-party/st-novel-reader`)
 *  - Checks remote `manifest.json` on the `main` branch of GitHub.
 */

import { getSTContext } from './storage.js';

function detectExtensionFolderName() {
  try {
    const pathname = new URL('..', import.meta.url).pathname.replace(/\/+$/, '');
    const seg = pathname.split('/').filter(Boolean).pop();
    if (seg && /^[a-zA-Z0-9._-]+$/.test(seg)) return seg;
  } catch {
    // Fallback below
  }
  return 'st-novel-reader';
}

export const EXTENSION_NAME = detectExtensionFolderName();
export const REMOTE_MANIFEST_URL =
  'https://raw.githubusercontent.com/wslzwliao/st-novel-reader/main/manifest.json';
export const FALLBACK_VERSION = '1.2.3';

let cachedLocalVersion = null;

/**
 * Compare two semver-like strings (e.g. "1.1.0" vs "1.2.0").
 * Returns >0 if a > b, <0 if a < b, 0 if equal.
 */
export function compareVersions(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/**
 * Read local manifest.json version relative to the extension folder.
 */
export async function getLocalVersion() {
  if (cachedLocalVersion) return cachedLocalVersion;
  try {
    const url = new URL('../manifest.json', import.meta.url).href;
    const res = await fetch(url, { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data?.version) {
        cachedLocalVersion = String(data.version);
        return cachedLocalVersion;
      }
    }
  } catch {
    // Fallback to bundled constant in preview/Node environments
  }
  cachedLocalVersion = FALLBACK_VERSION;
  return cachedLocalVersion;
}

/**
 * Check remote GitHub `st-ext` branch for a newer manifest version.
 */
export async function checkRemoteUpdate() {
  const currentVersion = await getLocalVersion();
  try {
    const sep = REMOTE_MANIFEST_URL.includes('?') ? '&' : '?';
    const res = await fetch(`${REMOTE_MANIFEST_URL}${sep}t=${Date.now()}`, {
      cache: 'no-store',
    });
    if (!res.ok) {
      return {
        ok: false,
        currentVersion,
        remoteVersion: null,
        hasUpdate: false,
        message: `无法获取远端版本信息（HTTP ${res.status}）`,
      };
    }
    const remote = await res.json();
    const remoteVersion = String(remote?.version || '').trim();
    if (!remoteVersion) {
      return {
        ok: false,
        currentVersion,
        remoteVersion: null,
        hasUpdate: false,
        message: '远端 manifest.json 缺少版本号',
      };
    }
    const hasUpdate = compareVersions(remoteVersion, currentVersion) > 0;
    return {
      ok: true,
      currentVersion,
      remoteVersion,
      hasUpdate,
      message: hasUpdate
        ? `发现新版本 v${remoteVersion}（当前 v${currentVersion}）`
        : `已是最新版本 v${currentVersion}`,
    };
  } catch (err) {
    return {
      ok: false,
      currentVersion,
      remoteVersion: null,
      hasUpdate: false,
      message: `检查更新失败：${err?.message || '网络不可达'}`,
    };
  }
}

/**
 * Build request headers compatible with SillyTavern CSRF protection.
 */
function buildSTHeaders(ctx) {
  if (ctx && typeof ctx.getRequestHeaders === 'function') {
    const hdrs = ctx.getRequestHeaders();
    if (hdrs && typeof hdrs === 'object') {
      return { 'Content-Type': 'application/json', ...hdrs };
    }
  }
  return { 'Content-Type': 'application/json' };
}

/**
 * Trigger SillyTavern backend `/api/extensions/update` for this extension.
 * Tries per-user install (`global: false`) first, then global install (`global: true`).
 */
export async function triggerExtensionUpdate(ctx = getSTContext()) {
  const currentVersion = await getLocalVersion();
  if (!ctx) {
    return {
      ok: false,
      isUpToDate: false,
      needsReload: false,
      currentVersion,
      message: '当前不在 SillyTavern 环境中，请前往酒馆扩展面板更新。',
    };
  }

  const headers = buildSTHeaders(ctx);
  const attempts = [false, true];
  let lastError = '未知错误';

  for (const isGlobal of attempts) {
    try {
      const res = await fetch('/api/extensions/update', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          extensionName: EXTENSION_NAME,
          global: isGlobal,
        }),
      });

      const text = await res.text();
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
        payload = { message: text };
      }

      if (!res.ok) {
        lastError = payload?.message || payload?.error || `HTTP ${res.status}`;
        // If not found in per-user directory, retry with global: true
        if (!isGlobal && (res.status === 404 || res.status === 400 || res.status === 500)) {
          continue;
        }
        return {
          ok: false,
          isUpToDate: false,
          needsReload: false,
          currentVersion,
          message: `更新失败：${lastError}`,
        };
      }

      const shortHash = payload?.shortCommitHash || payload?.commit || '';
      const isUpToDate = Boolean(payload?.isUpToDate);
      if (isUpToDate) {
        return {
          ok: true,
          isUpToDate: true,
          needsReload: false,
          shortCommitHash: shortHash,
          currentVersion,
          message: shortHash
            ? `已是最新提交（${shortHash}），无需更新`
            : `已是最新版本 v${currentVersion}`,
        };
      }

      return {
        ok: true,
        isUpToDate: false,
        needsReload: true,
        shortCommitHash: shortHash,
        currentVersion,
        message: shortHash
          ? `已更新至提交 ${shortHash}，请刷新酒馆页面生效`
          : '已拉取最新版本，请刷新酒馆页面生效',
      };
    } catch (err) {
      lastError = err?.message || String(err);
      if (!isGlobal) continue;
    }
  }

  return {
    ok: false,
    isUpToDate: false,
    needsReload: false,
    currentVersion,
    message: `更新失败：${lastError}`,
  };
}
