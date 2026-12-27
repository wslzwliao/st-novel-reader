/**
 * st-novel-reader: Exact STBaiBaiImage API v1 Integration & Background Queue
 *
 * Removed legacy fuzzy plugin probes / slash-command auto-guessing.
 * Supported channels:
 *  1. Official `globalThis.STBaiBaiImage` Public API v1 (`apiVersion === 1`):
 *     - `getBackendStatus()` (uses exact `configured`, `backend`, `model`, `supportsCharacters`, `reason`)
 *     - `getCharacters({ floor? })` (read-only; `scope === 'global'` treated as locked)
 *     - `generate(request, { signal, onProgress })` (exact v1 shape, NO flattening, NO artist/quality append)
 *     - `subscribe(listener)` + `window 'st-baibai-image:ready'` event
 *     - Strict `error.code` handling: `aborted | not_configured | invalid_args | rate_limited | backend_error`
 *  2. Explicitly registered adapters via `globalThis.STNovelReader.registerImageProvider()`.
 *  3. Optional manual custom slash command templates (`custom:single` / `custom:chapter`, Advanced fallback only).
 *
 * Original novel prose (`message.mes`) is NEVER modified.
 */

import {
  formatInlineIllustrationBlock,
  insertInlineIllustrationIntoMessage,
  removeInlineIllustrationFromMessage,
} from './chapter-parser.js';
import { emit, registerAdapter } from './integrations.js';
import { logDebug, logError, logInfo, logWarn } from './logger.js';
import {
  EXTRA_KEY,
  deleteMediaAsset,
  ensureBookMetadata,
  ensureExtensionSettings,
  getMediaAsset,
  getSTContext,
  saveCurrentChat,
  saveMediaAsset,
} from './storage.js';

export const BAIBAI_PROVIDER_ID = 'baibai-v1';

const BAIBAI_ERROR_LABELS = {
  aborted: '已取消生图',
  not_configured: '柏宝绘后端未配置完成',
  invalid_args: '传给柏宝绘的参数不合法',
  rate_limited: '柏宝绘触发限流，已暂停自动队列',
  backend_error: '柏宝绘出图后端报错',
};

const BAIBAI_PHASE_LABELS = {
  queued: '柏宝绘队列等待中',
  generating: '柏宝绘正在出图',
  'queued-remote': '远端生图服务排队中',
  retrying: '触发限流重试中',
  saving: '正在写入柏宝绘图库',
};

const registeredProviders = new Map();
const backgroundQueue = [];
const activeDedupKeys = new Set();
let queueRunning = false;
let queuePausedUntil = 0;
let queueResumeTimer = null;

let baiBaiReadyBound = false;
let baiBaiUnsubscribe = null;
let baiBaiRevision = 0;

/* -------------------------------------------------------------------------- */
/* STBaiBaiImage API v1 Lifecycle & Event Subscription                        */
/* -------------------------------------------------------------------------- */

export function getBaiBaiApi() {
  const api = globalThis.STBaiBaiImage;
  if (!api || typeof api !== 'object') return null;
  if (api.apiVersion !== 1) return null;
  if (typeof api.generate !== 'function') return null;
  return api;
}

function attachBaiBaiSubscription() {
  const api = getBaiBaiApi();
  if (!api) return;
  if (typeof api.subscribe === 'function' && !baiBaiUnsubscribe) {
    try {
      baiBaiUnsubscribe = api.subscribe((notice) => {
        if (typeof notice?.revision === 'number') baiBaiRevision = notice.revision;
        logDebug('柏宝绘', `收到状态通知: ${notice?.type || 'changed'} (rev=${notice?.revision ?? '?'})`);
        emit('providers:changed', {
          id: BAIBAI_PROVIDER_ID,
          notice: notice || { type: 'changed' },
        });
      });
    } catch (err) {
      logWarn('柏宝绘', `订阅事件失败: ${err?.message || String(err)}`);
    }
  }
}

export function initBaiBaiListener() {
  if (typeof window === 'undefined' || baiBaiReadyBound) return;
  baiBaiReadyBound = true;

  if (getBaiBaiApi()) {
    attachBaiBaiSubscription();
    logInfo('柏宝绘', `检测到 STBaiBaiImage API v1 (插件版本 ${getBaiBaiApi().pluginVersion || 'unknown'})`);
  }

  window.addEventListener('st-baibai-image:ready', () => {
    const api = getBaiBaiApi();
    if (!api) return;
    attachBaiBaiSubscription();
    logInfo('柏宝绘', `柏宝绘已就绪 (API v${api.apiVersion} · 插件 v${api.pluginVersion || 'unknown'})`);
    emit('providers:changed', { id: BAIBAI_PROVIDER_ID, notice: { type: 'ready' } });
  });
}

export function getBaiBaiRevision() {
  return baiBaiRevision;
}

function formatBaiBaiProgress(p) {
  if (!p || typeof p !== 'object') return typeof p === 'string' ? p : '处理中…';
  const base = BAIBAI_PHASE_LABELS[p.phase] || p.phase || '处理中…';
  if (p.phase === 'queued' && typeof p.ahead === 'number' && p.ahead > 0) {
    return `${base}（前方 ${p.ahead} 张）`;
  }
  if (p.phase === 'retrying' && p.attempt && p.max) {
    return `${base}（${p.attempt}/${p.max}）`;
  }
  return base;
}

function wrapBaiBaiError(err) {
  const code = typeof err?.code === 'string' ? err.code : 'backend_error';
  const hint = BAIBAI_ERROR_LABELS[code] || '柏宝绘调用失败';
  const rawMsg = err?.message ? String(err.message) : '';
  const wrapped = new Error(rawMsg ? `${hint}：${rawMsg}` : hint);
  wrapped.code = code;
  wrapped.cause = err;
  return wrapped;
}

function createBaiBaiAdapter() {
  return {
    id: BAIBAI_PROVIDER_ID,
    name: '柏宝绘（STBaiBaiImage API v1）',
    kind: 'baibai-v1',
    version: 'api-v1',
    isBaiBaiV1: true,
    isAvailable: () => Boolean(getBaiBaiApi()),
    async getStatus() {
      const api = getBaiBaiApi();
      if (!api) {
        return {
          available: false,
          ready: false,
          configured: false,
          backend: null,
          model: '',
          supportsCharacters: false,
          label: '未检测到柏宝绘 API v1（globalThis.STBaiBaiImage）',
        };
      }
      attachBaiBaiSubscription();
      if (typeof api.getBackendStatus !== 'function') {
        return {
          available: true,
          ready: true,
          configured: true,
          backend: 'unknown',
          model: '',
          supportsCharacters: false,
          label: `柏宝绘 API v1 已连接（v${api.pluginVersion || '?'}）`,
        };
      }
      try {
        const s = await api.getBackendStatus();
        const configured = Boolean(s?.configured);
        const backend = s?.backend || 'unknown';
        const model = s?.model || '';
        const supportsCharacters = Boolean(s?.supportsCharacters);
        const reason = String(s?.reason || '').trim();
        const backendText = backend === 'nai' ? 'NovelAI' : backend === 'comfyui' ? 'ComfyUI' : backend;
        const charText = supportsCharacters ? '支持多角色' : '不支持多角色';
        const label = configured
          ? `已连接 · ${backendText}${model ? ` (${model})` : ''} · ${charText}`
          : `未配置 · ${backendText}${reason ? `：${reason}` : '（请先在柏宝绘内完成配置）'}`;
        return {
          available: true,
          ready: configured,
          configured,
          backend,
          model,
          supportsCharacters,
          reason,
          pluginVersion: api.pluginVersion || '',
          label,
        };
      } catch (err) {
        return {
          available: true,
          ready: false,
          configured: false,
          backend: null,
          model: '',
          supportsCharacters: false,
          label: `读取柏宝绘状态失败：${err?.message || String(err)}`,
        };
      }
    },
    async getCharacters(opts = {}) {
      const api = getBaiBaiApi();
      if (!api || typeof api.getCharacters !== 'function') return [];
      try {
        const res = await api.getCharacters(opts?.floor !== undefined ? { floor: opts.floor } : undefined);
        if (typeof res?.revision === 'number') baiBaiRevision = res.revision;
        return Array.isArray(res?.characters) ? res.characters : [];
      } catch (err) {
        logWarn('角色库', `读取柏宝绘角色库失败: ${err?.message || String(err)}`);
        return [];
      }
    },
    async generate(request, options = {}) {
      const api = getBaiBaiApi();
      if (!api) {
        const e = new Error('未检测到柏宝绘 API v1。');
        e.code = 'not_configured';
        throw e;
      }

      // Build exact API v1 payload (NEVER append style presets/artist tags; NEVER flatten characters)
      const payload = {
        prompt: String(request.prompt || '').trim(),
      };
      if (request.nl && String(request.nl).trim()) payload.nl = String(request.nl).trim();
      if (request.negative && String(request.negative).trim()) payload.negative = String(request.negative).trim();
      if (Array.isArray(request.characters) && request.characters.length > 0) {
        payload.characters = request.characters
          .filter((c) => c && c.name && c.tag)
          .map((c) => ({
            name: String(c.name).trim(),
            tag: String(c.tag).trim(),
            ...(c.nl && String(c.nl).trim() ? { nl: String(c.nl).trim() } : {}),
          }));
      }
      if (request.size === 'portrait' || request.size === 'landscape') payload.size = request.size;
      if (typeof request.seed === 'number' && Number.isFinite(request.seed)) payload.seed = request.seed;
      payload.save = request.save !== false;
      if (request.character && String(request.character).trim()) {
        payload.character = String(request.character).trim();
      }

      logInfo('柏宝绘', `调用 generate()`, {
        size: payload.size || 'auto',
        chars: payload.characters?.length || 0,
        hasNl: Boolean(payload.nl),
        save: payload.save,
        character: payload.character || '',
      });

      const apiOpts = {};
      if (options.signal) apiOpts.signal = options.signal;
      if (typeof options.onProgress === 'function') {
        apiOpts.onProgress = (p) => {
          const text = formatBaiBaiProgress(p);
          logDebug('柏宝绘', `进度: ${text}`, p);
          options.onProgress(text, p);
        };
      }

      try {
        const res = await api.generate(payload, apiOpts);
        logInfo('柏宝绘', `出图完成`, {
          backend: res?.backend,
          seed: res?.seed,
          charactersApplied: res?.charactersApplied,
          savedPath: res?.path || null,
        });
        return res;
      } catch (err) {
        const wrapped = wrapBaiBaiError(err);
        logError('柏宝绘', wrapped.message, { code: wrapped.code });
        throw wrapped;
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Optional Custom Slash Command Fallback (Advanced Only)                     */
/* -------------------------------------------------------------------------- */

function isLikelyImageUrl(str) {
  const s = String(str || '').trim();
  if (!s) return false;
  if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(s)) return true;
  if (/^blob:/i.test(s)) return true;
  if (/^https?:\/\/[^\s"'<>]+\.(png|jpe?g|webp|gif|avif)(\?[^\s"'<>]*)?$/i.test(s)) return true;
  if (/^\/(user\/images|img|images|thumbnail|data)\/[^\s"'<>]+$/i.test(s)) return true;
  return false;
}

export function extractImageUrlsFromAny(input) {
  const found = [];
  const seen = new Set();
  const push = (candidate) => {
    const clean = String(candidate || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    found.push(clean);
  };

  const scanString = (text) => {
    const str = String(text || '').trim();
    if (!str) return;
    if (isLikelyImageUrl(str)) {
      push(str);
      return;
    }
    if (str.startsWith('[') || str.startsWith('{')) {
      try {
        walk(JSON.parse(str));
        if (found.length) return;
      } catch {
        // Fall through
      }
    }
    for (const m of str.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
      if (isLikelyImageUrl(m[1]) || /^https?:\/\//i.test(m[1])) push(m[1]);
    }
    for (const m of str.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) {
      if (isLikelyImageUrl(m[1]) || /^https?:\/\//i.test(m[1])) push(m[1]);
    }
    for (const m of str.matchAll(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g)) {
      push(m[0]);
    }
    for (const m of str.matchAll(/(https?:\/\/[^\s"'<>)]+\.(?:png|jpe?g|webp|gif|avif)(?:\?[^\s"'<>)]*)?|\/(?:user\/images|img|images|thumbnail)\/[^\s"'<>)]+)/gi)) {
      push(m[1]);
    }
  };

  const walk = (val, depth = 0) => {
    if (!val || depth > 4) return;
    if (typeof val === 'string') {
      scanString(val);
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) walk(item, depth + 1);
      return;
    }
    if (typeof val === 'object') {
      for (const k of ['images', 'urls', 'dataUrls', 'results', 'outputs', 'media']) {
        if (Array.isArray(val[k])) walk(val[k], depth + 1);
      }
      for (const k of ['dataUrl', 'image', 'url', 'src', 'img', 'pipe']) {
        if (val[k]) walk(val[k], depth + 1);
      }
      if (val.result && typeof val.result === 'object') walk(val.result, depth + 1);
    }
  };

  walk(input);
  return found;
}

export function listAllSlashCommands(ctx = getSTContext()) {
  const parser = ctx?.SlashCommandParser || globalThis.SlashCommandParser;
  const raw = parser?.commands;
  if (!raw) return [];
  const entries = [];
  if (raw instanceof Map) {
    for (const [name, def] of raw.entries()) {
      entries.push({ name: String(name || ''), help: String(def?.helpString || def?.description || '') });
    }
  } else if (typeof raw === 'object') {
    for (const [name, def] of Object.entries(raw)) {
      entries.push({ name: String(name || ''), help: String(def?.helpString || def?.description || '') });
    }
  }
  return entries
    .filter((e) => e.name.trim().length > 0)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => ({
      name: c.name,
      help: c.help.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 80),
    }));
}

function buildSlashCommandText(template, prompt) {
  const tpl = String(template || '').trim();
  if (!tpl) {
    throw new Error('请先在「设置 → 高级」填写自定义斜杠命令模板（例如：/sd {{prompt}}）。');
  }
  const normalized = tpl.startsWith('/') ? tpl : `/${tpl}`;
  const cleanPrompt = String(prompt || '').replace(/\r?\n/g, ' ').trim();
  if (normalized.includes('{{prompt}}')) return normalized.replaceAll('{{prompt}}', cleanPrompt);
  return `${normalized} ${cleanPrompt}`.trim();
}

async function runCustomSlashCommand(template, prompt, ctx = getSTContext()) {
  if (!ctx) throw new Error('当前不在 SillyTavern 环境中，无法执行斜杠命令。');
  const cmdText = buildSlashCommandText(template, prompt);
  logInfo('斜杠兜底', `执行自定义命令: ${cmdText.split(/\s+/)[0]}`);

  let execResult = null;
  if (typeof ctx.executeSlashCommandsWithOptions === 'function') {
    execResult = await ctx.executeSlashCommandsWithOptions(cmdText, {
      handleParserErrors: true,
      handleExecutionErrors: true,
      showOutput: false,
    });
  } else if (typeof ctx.executeSlashCommands === 'function') {
    execResult = await ctx.executeSlashCommands(cmdText);
  } else {
    throw new Error('当前 SillyTavern 版本未提供 executeSlashCommands 接口。');
  }
  if (execResult?.isError) {
    throw new Error(execResult.errorMessage || `命令执行失败：${cmdText}`);
  }
  const urls = extractImageUrlsFromAny(execResult?.pipe ?? execResult);
  if (!urls.length) {
    throw new Error(`命令 ${cmdText.split(/\s+/)[0]} 已执行，但未返回有效图片地址。`);
  }
  return { images: urls, backend: 'custom-slash' };
}

function createCustomSlashAdapter(channel) {
  const isChapter = channel === 'chapter';
  const id = isChapter ? 'custom:chapter' : 'custom:single';
  return {
    id,
    name: isChapter ? '自定义整章斜杠命令（兜底）' : '自定义单图斜杠命令（兜底）',
    kind: 'custom-slash',
    version: 'custom',
    isBaiBaiV1: false,
    isAvailable: (ctx = getSTContext()) => {
      const s = ensureExtensionSettings(ctx).reader;
      const tpl = isChapter ? s.customChapterCommand : s.customSingleCommand;
      return Boolean(String(tpl || '').trim());
    },
    async getStatus(ctx = getSTContext()) {
      const s = ensureExtensionSettings(ctx).reader;
      const tpl = String((isChapter ? s.customChapterCommand : s.customSingleCommand) || '').trim();
      return tpl
        ? { available: true, ready: true, configured: true, backend: 'custom-slash', supportsCharacters: false, label: `自定义命令兜底：${tpl}` }
        : { available: false, ready: false, configured: false, backend: 'custom-slash', supportsCharacters: false, label: '未填写自定义斜杠命令模板' };
    },
    async getCharacters() {
      return [];
    },
    async generate(request, _options = {}, ctx = getSTContext()) {
      const s = ensureExtensionSettings(ctx).reader;
      const tpl = isChapter ? s.customChapterCommand : s.customSingleCommand;
      return runCustomSlashCommand(tpl, request.prompt, ctx);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Clean Provider Registry (NO fuzzy global guessing)                         */
/* -------------------------------------------------------------------------- */

function collectProviders() {
  const list = [];
  if (getBaiBaiApi()) {
    list.push(createBaiBaiAdapter());
  }
  for (const p of registeredProviders.values()) {
    list.push({ kind: 'js-api', isBaiBaiV1: false, ...p });
  }
  list.push(createCustomSlashAdapter('single'));
  list.push(createCustomSlashAdapter('chapter'));
  return list;
}

export function registerImageProvider(provider) {
  if (!provider || typeof provider !== 'object') {
    throw new Error('注册生图插件失败：必须传入对象。');
  }
  const id = String(provider.id || '').trim();
  if (!id || typeof provider.generate !== 'function') {
    throw new Error('注册生图插件失败：需要包含 id 和 generate() 方法。');
  }
  registeredProviders.set(id, provider);
  const unsub = registerAdapter(provider);
  emit('providers:changed', { id });
  return () => {
    registeredProviders.delete(id);
    unsub();
    emit('providers:changed', { id, removed: true });
  };
}

export function getAvailableImageProviders(ctx = getSTContext()) {
  return collectProviders().map((p) => ({
    id: p.id,
    name: p.name || p.id,
    kind: p.kind || 'js-api',
    version: p.version || '1.0',
    isBaiBaiV1: Boolean(p.isBaiBaiV1),
    available: typeof p.isAvailable === 'function' ? Boolean(p.isAvailable(ctx)) : true,
  }));
}

export function getProviderInventory(ctx = getSTContext()) {
  const providers = getAvailableImageProviders(ctx);
  return {
    baiBaiDetected: Boolean(getBaiBaiApi()),
    registeredCount: registeredProviders.size,
    allSlashCommands: listAllSlashCommands(ctx),
    providers,
  };
}

export function resolveActiveImageProvider(preferredId = null, ctx = getSTContext(), channel = 'single') {
  const settings = ensureExtensionSettings(ctx).reader;
  let pref = preferredId;
  if (!pref) {
    pref = channel === 'chapter' ? settings.chapterImageAdapterId || 'same' : settings.activeImageAdapterId || 'auto';
  }
  if (pref === 'same') pref = settings.activeImageAdapterId || 'auto';
  if (pref === 'none') return null;

  const all = collectProviders();
  if (pref && pref !== 'auto') {
    const picked = all.find((p) => p.id === pref);
    if (picked) {
      if (typeof picked.isAvailable === 'function' && !picked.isAvailable(ctx)) return null;
      return picked;
    }
    // Custom slash commands are explicit; if unconfigured, do not silently fall back
    if (pref === 'custom:single' || pref === 'custom:chapter') return null;
    // Stale legacy adapter ID from before exact API v1 refactor — fall back safely to 'auto'
    logWarn('生图通道', `旧的通道 ID "${pref}" 已失效，自动切回 auto（柏宝绘 API v1）`);
  }

  // 'auto': prefer exact STBaiBaiImage API v1, then explicitly registered providers; never silently fall back to slash
  const usable = all.filter((p) => p.kind !== 'custom-slash' && (typeof p.isAvailable !== 'function' || p.isAvailable(ctx)));
  return usable.find((p) => p.id === BAIBAI_PROVIDER_ID) || usable[0] || null;
}

export async function getActiveProviderStatus(preferredId = null, ctx = getSTContext(), channel = 'single') {
  const settings = ensureExtensionSettings(ctx).reader;
  let pref = preferredId;
  if (!pref) {
    pref = channel === 'chapter' ? settings.chapterImageAdapterId || 'same' : settings.activeImageAdapterId || 'auto';
  }
  if (pref === 'same') pref = settings.activeImageAdapterId || 'auto';
  if (pref === 'none') {
    return { available: false, ready: false, configured: false, providerId: 'none', providerName: '已禁用', label: '已在设置中禁用此通道' };
  }

  const provider = resolveActiveImageProvider(pref, ctx, channel);
  if (!provider) {
    const label =
      pref === 'custom:single' || pref === 'custom:chapter'
        ? '请先在「设置 → 高级」填写自定义斜杠命令模板'
        : pref === BAIBAI_PROVIDER_ID
          ? '未检测到柏宝绘 API v1（STBaiBaiImage）'
          : '未检测到柏宝绘 API v1（可在「高级」里配置自定义斜杠命令兜底）';
    return {
      available: false,
      ready: false,
      configured: false,
      supportsCharacters: false,
      backend: null,
      providerId: pref,
      providerName: '未连接',
      label,
    };
  }

  const status = typeof provider.getStatus === 'function'
    ? await provider.getStatus(ctx)
    : { available: true, ready: true, configured: true, label: '已就绪' };
  return {
    ...status,
    available: Boolean(status.available),
    ready: Boolean(status.ready),
    configured: Boolean(status.configured ?? status.ready),
    providerId: provider.id,
    providerName: provider.name || provider.id,
    kind: provider.kind || 'js-api',
    isBaiBaiV1: Boolean(provider.isBaiBaiV1),
  };
}

export async function getActiveProviderCharacters(preferredId = null, ctx = getSTContext(), channel = 'single') {
  const provider = resolveActiveImageProvider(preferredId, ctx, channel);
  if (!provider || typeof provider.getCharacters !== 'function') return [];
  try {
    const list = await provider.getCharacters(ctx);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/**
 * Only used for custom slash-command fallback (NEVER for STBaiBaiImage API v1).
 */
export function applyStylePresetToPrompt(prompt, stylePresetId, ctx = getSTContext()) {
  const base = String(prompt || '').trim();
  if (!stylePresetId || stylePresetId === 'none') return base;
  const presets = ensureExtensionSettings(ctx).reader.stylePresets || [];
  const found = presets.find((p) => p.id === stylePresetId);
  if (!found || !String(found.suffix || '').trim()) return base;
  return base ? `${base}\n\n${found.suffix.trim()}` : found.suffix.trim();
}

/* -------------------------------------------------------------------------- */
/* Generation & Persistence (Pure metadata, never modifies message.mes)       */
/* -------------------------------------------------------------------------- */

function buildBaiBaiRequestFromItem(item, { reader, bookTitle }) {
  const lockedSize = reader.promptOrientationLock;
  const size =
    lockedSize === 'portrait' || lockedSize === 'landscape'
      ? lockedSize
      : item?.size === 'landscape'
        ? 'landscape'
        : 'portrait';

  const req = {
    prompt: String(item?.tag || item?.prompt || '').trim(),
    size,
    save: reader.baiBaiSaveToGallery !== false,
    character: String(bookTitle || '').trim() || undefined,
  };
  if (reader.promptIncludeNl !== false && item?.nl && String(item.nl).trim()) {
    req.nl = String(item.nl).trim();
  }
  if (item?.negative && String(item.negative).trim()) {
    req.negative = String(item.negative).trim();
  }
  if (Array.isArray(item?.characters) && item.characters.length > 0) {
    // Do NOT flatten into `prompt` — pass structured array per API v1 contract.
    req.characters = item.characters
      .filter((c) => c && c.name && c.tag)
      .map((c) => ({
        name: String(c.name).trim(),
        tag: String(c.tag).trim(),
        ...(reader.promptIncludeNl !== false && c.nl && String(c.nl).trim() ? { nl: String(c.nl).trim() } : {}),
      }));
  }
  if (typeof item?.seed === 'number' && Number.isFinite(item.seed)) {
    req.seed = item.seed;
  }
  return req;
}

export async function generateChapterIllustration(
  {
    chapterId,
    chapterIndex,
    chapterTitle,
    paragraphIndex = null,
    rawSelection = '',
    prompt,
    nl = '',
    negativePrompt = '',
    characters = [],
    characterIds = [],
    stylePresetId = null,
    providerId = null,
    channel = 'single',
    maxImages = null,
    size = null,
    seed = undefined,
    promptItems = null,
    triggerSource = 'manual',
    extraOptions = {},
  },
  callbacks = {},
  ctx = getSTContext(),
) {
  const safeChannel = channel === 'chapter' ? 'chapter' : 'single';
  const limit = Math.max(1, Number(maxImages) || (safeChannel === 'chapter' ? 8 : 1));
  const reader = ensureExtensionSettings(ctx).reader;
  const provider = resolveActiveImageProvider(providerId, ctx, safeChannel);
  if (!provider) {
    const err = new Error('当前通道没有可用的生图接口。请确认柏宝绘 API v1 已加载，或在「高级」设置自定义斜杠命令。');
    err.code = 'not_configured';
    throw err;
  }
  if (!chapterId) throw new Error('缺少章节 ID，无法关联配图。');

  const bookMeta = ensureBookMetadata(ctx);
  const status = typeof provider.getStatus === 'function' ? await provider.getStatus(ctx) : null;
  if (provider.isBaiBaiV1 && status && !status.configured) {
    const err = new Error(status.label || '柏宝绘后端未配置完成。');
    err.code = 'not_configured';
    throw err;
  }
  if (provider.isBaiBaiV1 && status && !status.supportsCharacters) {
    const hasChars =
      (Array.isArray(characters) && characters.length > 0) ||
      (Array.isArray(promptItems) && promptItems.some((it) => it?.characters?.length > 0));
    if (hasChars) {
      logWarn('柏宝绘', `当前后端（${status.backend}）supportsCharacters=false，按 API v1 约定不把角色拍平进 prompt`);
    }
  }

  // Multi-item batch execution
  if (Array.isArray(promptItems) && promptItems.length > 1 && !extraOptions.__singleItemPass) {
    const allRecords = [];
    const items = promptItems.slice(0, limit);
    const parentBatchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let firstDataUrl = null;
    for (let i = 0; i < items.length; i++) {
      if (callbacks.signal?.aborted) {
        const ab = new Error('已取消生图');
        ab.code = 'aborted';
        throw ab;
      }
      const it = items[i];
      callbacks.onProgress?.(`正在生成第 ${i + 1} / ${items.length} 张…`, { phase: 'generating', index: i + 1, total: items.length });
      const singleRes = await generateChapterIllustration(
        {
          chapterId,
          chapterIndex,
          chapterTitle,
          paragraphIndex: typeof it.paragraphIndex === 'number' ? it.paragraphIndex : paragraphIndex,
          rawSelection: it.rawSelection || rawSelection,
          prompt: it.tag || it.prompt,
          nl: it.nl || '',
          negativePrompt: it.negative || negativePrompt,
          characters: it.characters || [],
          characterIds,
          stylePresetId,
          providerId: provider.id,
          channel: 'single',
          maxImages: 1,
          size: it.size || size,
          seed: it.seed,
          triggerSource,
          extraOptions: { ...extraOptions, __singleItemPass: true, __batchId: parentBatchId },
        },
        callbacks,
        ctx,
      );
      if (!firstDataUrl) firstDataUrl = singleRes.dataUrl;
      allRecords.push(...(singleRes.records || []));
    }
    return {
      record: allRecords[0],
      records: allRecords,
      dataUrl: firstDataUrl,
      count: allRecords.length,
      batchId: parentBatchId,
      channel: safeChannel,
    };
  }

  let requestPayload;
  let storedPromptText = '';
  if (provider.isBaiBaiV1) {
    requestPayload = buildBaiBaiRequestFromItem(
      { tag: prompt, prompt, nl, negative: negativePrompt, characters, size, seed },
      { reader, bookTitle: bookMeta.title },
    );
    if (!requestPayload.prompt) {
      const e = new Error('请先生成或输入生图提示词（tag）。');
      e.code = 'invalid_args';
      throw e;
    }
    storedPromptText = JSON.stringify(
      {
        tag: requestPayload.prompt,
        ...(requestPayload.nl ? { nl: requestPayload.nl } : {}),
        ...(requestPayload.characters ? { characters: requestPayload.characters } : {}),
        size: requestPayload.size,
      },
      null,
      2,
    );
  } else {
    const finalPrompt = applyStylePresetToPrompt(prompt, stylePresetId, ctx);
    if (!finalPrompt) throw new Error('请先生成或输入生图提示词。');
    requestPayload = {
      prompt: finalPrompt,
      nl: String(nl || '').trim(),
      negative: String(negativePrompt || '').trim(),
      characters: Array.isArray(characters) ? characters : [],
      size: size === 'landscape' ? 'landscape' : 'portrait',
      channel: safeChannel,
      maxImages: limit,
    };
    storedPromptText = finalPrompt;
  }

  const rawResult = await provider.generate(
    requestPayload,
    {
      signal: callbacks.signal,
      onProgress: (text, rawPhase) => callbacks.onProgress?.(text, rawPhase),
    },
    ctx,
  );

  let imageList = [];
  let imageSource = 'extract';
  if (provider.isBaiBaiV1) {
    if (rawResult?.dataUrl && typeof rawResult.dataUrl === 'string') {
      imageList = [rawResult.dataUrl];
      imageSource = 'dataUrl';
    } else if (rawResult?.url && typeof rawResult.url === 'string') {
      imageList = [rawResult.url];
      imageSource = 'url';
    } else if (rawResult?.path && typeof rawResult.path === 'string') {
      imageList = [rawResult.path];
      imageSource = 'path';
    }
  } else {
    imageList = extractImageUrlsFromAny(rawResult).slice(0, limit);
  }

  if (!imageList.length) {
    const keys = rawResult && typeof rawResult === 'object' ? Object.keys(rawResult).join(', ') : typeof rawResult;
    const msg = `${provider.name} 未返回有效的图片数据（返回字段：${keys || '空'}）。`;
    logError('柏宝绘', msg);
    throw new Error(msg);
  }
  logDebug('柏宝绘', `已提取 ${imageList.length} 张图片（来源：${imageSource}）`);

  const batchId = extraOptions.__batchId || `batch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const createdAt = new Date().toISOString();
  const records = [];

  for (let i = 0; i < imageList.length; i++) {
    const dataUrl = imageList[i];
    const illustrationId = `ill_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`;
    const assetId = `asset_${illustrationId}`;
    await saveMediaAsset(assetId, dataUrl, {
      chapterId,
      chapterTitle,
      provider: provider.id,
      prompt: storedPromptText,
      batchId,
      channel: safeChannel,
    });

    records.push({
      id: illustrationId,
      assetId,
      batchId,
      batchIndex: i,
      batchSize: imageList.length,
      channel: safeChannel,
      triggerSource,
      chapterId,
      chapterIndex,
      chapterTitle,
      paragraphIndex: typeof paragraphIndex === 'number' ? paragraphIndex : null,
      rawSelection: String(rawSelection || prompt).slice(0, 300),
      prompt: storedPromptText,
      stylePresetId: !provider.isBaiBaiV1 && stylePresetId && stylePresetId !== 'none' ? stylePresetId : null,
      characterIds: Array.isArray(characterIds) ? characterIds.filter(Boolean) : [],
      provider: provider.id,
      providerName: provider.name,
      backendMeta:
        typeof rawResult === 'object' && rawResult
          ? {
              seed: rawResult.seed ?? null,
              backend: rawResult.backend ?? null,
              path: rawResult.path ?? null,
              charactersApplied: Boolean(rawResult.charactersApplied),
            }
          : {},
      createdAt,
    });
  }

  const targetMeta = ensureBookMetadata(ctx);
  if (!targetMeta.illustrations || typeof targetMeta.illustrations !== 'object') targetMeta.illustrations = {};
  if (!Array.isArray(targetMeta.illustrations[chapterId])) targetMeta.illustrations[chapterId] = [];
  targetMeta.illustrations[chapterId].unshift(...records);
  targetMeta.updatedAt = createdAt;
  // Optionally sync generated image block directly into the corresponding paragraph of `message.mes`
  let syncedToChat = 0;
  if (reader.writeImagesToChatMessage !== false) {
    const mIdx = findChapterMessageIndex(ctx, chapterId, extraOptions?.messageIndex);
    const msg = mIdx >= 0 ? ctx.chat[mIdx] : null;
    if (msg && typeof msg.mes === 'string') {
      const format = reader.chatMessageImageFormat === 'bbi_image' ? 'bbi_image' : 'markdown';
      let nextMes = msg.mes;
      for (let i = 0; i < records.length; i++) {
        const rec = records[i];
        const rawUrl = imageList[i];
        const persistedUrl = rec.backendMeta?.path || (isNonBase64Url(rawUrl) ? rawUrl : '');
        if (format === 'markdown' && !persistedUrl) {
          logWarn('原文写入', `第 ${i + 1} 张仅返回 base64 无文件路径，为防止撑爆聊天记录，仅保存于阅读器图库（可在柏宝绘开启「存入图库」）`);
          continue;
        }
        const block = formatInlineIllustrationBlock(rec, persistedUrl, format);
        if (!block) continue;
        const updated = insertInlineIllustrationIntoMessage(nextMes, rec.paragraphIndex, block, { id: rec.id });
        if (updated !== nextMes) {
          nextMes = updated;
          syncedToChat += 1;
        }
      }
      if (syncedToChat > 0) {
        msg.mes = nextMes;
        refreshChatMessageDom(ctx, mIdx, msg);
      }
    } else {
      logWarn('原文写入', `未在当前聊天中找到章节 ${chapterId} 对应的消息，已仅保存在阅读器元数据中`);
    }
  }

  await saveCurrentChat(ctx);
  const anchorDesc = typeof paragraphIndex === 'number' && paragraphIndex >= 0 ? `第 ${paragraphIndex + 1} 段下方` : '章首';
  logInfo(
    '插图',
    syncedToChat > 0
      ? `已保存 ${records.length} 张配图并写入聊天原文${anchorDesc}（同步 ${syncedToChat} 张）`
      : `已保存 ${records.length} 张配图到「${chapterTitle || chapterId}」${anchorDesc}`,
    {
      chapterId,
      paragraphIndex: typeof paragraphIndex === 'number' ? paragraphIndex : null,
      source: imageSource,
      syncedToChat,
    },
  );

  emit('illustration:added', { chapterId, illustration: records[0], records, batchId, channel: safeChannel, syncedToChat });
  return {
    record: records[0],
    records,
    dataUrl: imageList[0],
    count: records.length,
    batchId,
    channel: safeChannel,
  };
}

/* -------------------------------------------------------------------------- */
/* Background Queue with Deduplication & Rate-Limit Backoff                   */
/* -------------------------------------------------------------------------- */

export function enqueueBackgroundTask(taskFn, { dedupKey = '', label = '后台任务', handlers = {} } = {}) {
  if (dedupKey && activeDedupKeys.has(dedupKey)) {
    logDebug('后台队列', `跳过重复任务: ${label} (${dedupKey})`);
    return null;
  }
  const job = {
    id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    dedupKey,
    label,
    taskFn,
    handlers,
  };
  if (dedupKey) activeDedupKeys.add(dedupKey);
  backgroundQueue.push(job);
  logInfo('后台队列', `已入队: ${label}`, { pending: backgroundQueue.length });
  emit('illustration:queued', { jobId: job.id, pendingCount: getPendingGenerationCount(), label });
  drainBackgroundQueue();
  return job.id;
}

export function enqueueBackgroundIllustration(params, handlers = {}, ctx = getSTContext()) {
  const dedupKey = params.dedupKey || '';
  return enqueueBackgroundTask(
    (onProgress) => generateChapterIllustration(params, { onProgress }, ctx),
    {
      dedupKey,
      label: params.chapterTitle ? `配图 · ${params.chapterTitle}` : '章节配图',
      handlers,
    },
  );
}

export function getPendingGenerationCount() {
  return backgroundQueue.length + (queueRunning ? 1 : 0);
}

export function isQueueRateLimitPaused() {
  return Date.now() < queuePausedUntil;
}

export function clearBackgroundQueue() {
  const dropped = backgroundQueue.splice(0, backgroundQueue.length);
  for (const job of dropped) {
    if (job.dedupKey) activeDedupKeys.delete(job.dedupKey);
  }
  if (queueResumeTimer) {
    clearTimeout(queueResumeTimer);
    queueResumeTimer = null;
  }
  queuePausedUntil = 0;
  logInfo('后台队列', `已清空 ${dropped.length} 个排队任务`);
}

async function drainBackgroundQueue() {
  if (queueRunning) return;
  if (Date.now() < queuePausedUntil) {
    const waitMs = Math.max(1000, queuePausedUntil - Date.now());
    if (!queueResumeTimer) {
      queueResumeTimer = setTimeout(() => {
        queueResumeTimer = null;
        drainBackgroundQueue();
      }, waitMs);
    }
    return;
  }

  const job = backgroundQueue.shift();
  if (!job) return;
  queueRunning = true;
  try {
    const res = await job.taskFn((info) => job.handlers.onProgress?.(info, job.id));
    if (job.dedupKey) activeDedupKeys.delete(job.dedupKey);
    job.handlers.onSuccess?.(res, job.id);
  } catch (err) {
    const code = err?.code || '';
    if (code === 'rate_limited') {
      // Back off and put the job back at the front for one deferred retry
      queuePausedUntil = Date.now() + 25000;
      logWarn('后台队列', `触发 rate_limited，队列暂停 25 秒后重试: ${job.label}`);
      if (!job._retriedAfterLimit) {
        job._retriedAfterLimit = true;
        backgroundQueue.unshift(job);
      } else if (job.dedupKey) {
        activeDedupKeys.delete(job.dedupKey);
      }
    } else if (job.dedupKey) {
      activeDedupKeys.delete(job.dedupKey);
    }
    logError('后台队列', `任务失败：${job.label} · ${err?.message || String(err)}`, { code });
    emit('illustration:failed', { jobId: job.id, code, error: err?.message || String(err) });
    job.handlers.onError?.(err, job.id);
  } finally {
    queueRunning = false;
    drainBackgroundQueue();
  }
}

/* -------------------------------------------------------------------------- */
/* Stored Illustrations Readers & Removal                                     */
/* -------------------------------------------------------------------------- */

export async function getChapterIllustrations(chapterId, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const list = bookMeta.illustrations?.[chapterId] || [];
  const resolved = [];
  for (const item of list) {
    const asset = await getMediaAsset(item.assetId);
    resolved.push({ ...item, dataUrl: asset?.dataUrl || null });
  }
  return resolved;
}

export async function getAllBookIllustrations(ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const map = bookMeta.illustrations || {};
  const all = [];
  for (const [chapterId, list] of Object.entries(map)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const asset = await getMediaAsset(item.assetId);
      all.push({
        ...item,
        chapterId: item.chapterId || chapterId,
        dataUrl: asset?.dataUrl || null,
      });
    }
  }
  all.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return all;
}

function isNonBase64Url(str) {
  const s = String(str || '').trim();
  if (!s || /^data:/i.test(s)) return false;
  return true;
}

function findChapterMessageIndex(ctx, chapterId, hintIndex = null) {
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  if (typeof hintIndex === 'number' && hintIndex >= 0 && hintIndex < chat.length) {
    const hinted = chat[hintIndex];
    if (hinted?.extra?.[EXTRA_KEY]?.chapterId === chapterId) return hintIndex;
  }
  for (let i = 0; i < chat.length; i++) {
    if (chat[i]?.extra?.[EXTRA_KEY]?.chapterId === chapterId) return i;
  }
  // Fallback: match recoveryIndex entry if message.extra was stripped
  const meta = ctx?.chatMetadata?.[EXTRA_KEY];
  const rec = Array.isArray(meta?.recoveryIndex) ? meta.recoveryIndex.find((r) => r?.chapterId === chapterId) : null;
  if (rec && typeof rec.messageIndex === 'number' && rec.messageIndex >= 0 && rec.messageIndex < chat.length) {
    return rec.messageIndex;
  }
  return -1;
}

function refreshChatMessageDom(ctx, messageIndex, msg) {
  try {
    if (typeof ctx?.updateMessageBlock === 'function') {
      ctx.updateMessageBlock(messageIndex, msg);
    }
  } catch {
    // Non-fatal: chat array is source of truth
  }
}

export async function removeChapterIllustration(chapterId, illustrationId, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const list = bookMeta.illustrations?.[chapterId];
  if (!Array.isArray(list)) return false;
  const target = list.find((item) => item.id === illustrationId);
  if (!target) return false;
  bookMeta.illustrations[chapterId] = list.filter((item) => item.id !== illustrationId);
  await deleteMediaAsset(target.assetId);

  // Also strip the matching inline illustration block from `message.mes` if present
  const mIdx = findChapterMessageIndex(ctx, chapterId);
  if (mIdx >= 0 && typeof ctx.chat[mIdx]?.mes === 'string') {
    const res = removeInlineIllustrationFromMessage(ctx.chat[mIdx].mes, illustrationId);
    if (res.removed) {
      ctx.chat[mIdx].mes = res.text;
      refreshChatMessageDom(ctx, mIdx, ctx.chat[mIdx]);
      logInfo('原文写入', `已同步移除聊天原文中的配图标记 (${illustrationId})`);
    }
  }

  bookMeta.updatedAt = new Date().toISOString();
  await saveCurrentChat(ctx);
  return true;
}
