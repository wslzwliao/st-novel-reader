/**
 * st-novel-reader: Generic Multi-Provider Image Extension Adapter & Queue
 *
 * Design guarantees:
 *  - Not tied to any single image extension. Any extension may register via
 *    `registerAdapter()` / `globalThis.STNovelReader.registerImageProvider()`
 *    or expose a standard `{ generate, getCharacters?, getBackendStatus? }` API.
 *  - Users explicitly choose which image provider is active (`auto` | `<id>` | `none`).
 *  - Supports multi-select character references, plugin-managed style presets,
 *    and non-blocking background generation.
 *  - Original chapter prose (`message.mes`) is NEVER modified.
 */

import { emit, getRawAdapters, registerAdapter } from './integrations.js';
import {
  deleteMediaAsset,
  ensureBookMetadata,
  ensureExtensionSettings,
  getMediaAsset,
  getSTContext,
  saveCurrentChat,
  saveMediaAsset,
} from './storage.js';

const registeredProviders = new Map();
const backgroundQueue = [];
let queueRunning = false;

/**
 * Normalize an external global API object into a standard provider descriptor.
 */
function wrapGlobalApi(id, displayName, api) {
  return {
    id,
    name: api.displayName || api.name || displayName,
    version: api.version || 'api-v1',
    capabilities: ['illustration', ...(typeof api.getCharacters === 'function' ? ['characters'] : [])],
    isAvailable: () => typeof api?.generate === 'function',
    async getStatus() {
      if (typeof api.getBackendStatus !== 'function') {
        return { available: true, ready: true, label: '已就绪（未提供状态接口）' };
      }
      try {
        const status = await api.getBackendStatus();
        if (typeof status === 'string') {
          return { available: true, ready: true, label: status, raw: status };
        }
        const ready =
          status?.ready ??
          status?.connected ??
          status?.online ??
          status?.ok ??
          true;
        return {
          available: true,
          ready: Boolean(ready),
          backend: status?.backend || status?.provider || status?.type || 'unknown',
          label: status?.message || status?.label || (ready ? '后端已就绪' : '后端未连接'),
          raw: status,
        };
      } catch (err) {
        return {
          available: true,
          ready: false,
          label: `状态读取失败：${err?.message || String(err)}`,
        };
      }
    },
    async getCharacters() {
      if (typeof api.getCharacters !== 'function') return [];
      try {
        const result = await api.getCharacters();
        if (Array.isArray(result)) return result;
        if (Array.isArray(result?.characters)) return result.characters;
        return [];
      } catch {
        return [];
      }
    },
    async generate(options, callbacks) {
      return api.generate(options, callbacks);
    },
  };
}

/**
 * Silently discover compatible image extensions registered on `globalThis`
 * or via `modules/integrations.js`, without hardcoding any vendor UI brand.
 */
function discoverExternalProviders() {
  const discovered = [];

  // 1) Explicitly registered via registerImageProvider()
  for (const p of registeredProviders.values()) {
    discovered.push(p);
  }

  // 2) Explicitly registered via integrations.registerAdapter() with generate()
  for (const raw of getRawAdapters()) {
    if (discovered.some((p) => p.id === raw.id)) continue;
    if (typeof raw.generate === 'function') {
      discovered.push(raw);
    }
  }

  // 3) Auto-detect compatible global image APIs (standard contract)
  const genericList = Array.isArray(globalThis.STImageProviders)
    ? globalThis.STImageProviders
    : [];
  for (let i = 0; i < genericList.length; i++) {
    const api = genericList[i];
    if (api && typeof api.generate === 'function') {
      const id = api.id || `global-provider-${i + 1}`;
      if (!discovered.some((p) => p.id === id)) {
        discovered.push(wrapGlobalApi(id, api.name || `外部生图插件 #${i + 1}`, api));
      }
    }
  }

  // 4) Silent compatibility probe for existing community global image APIs
  const compatCandidates = [
    ['community-image-api-1', 'STBaiBaiImage', '兼容生图扩展'],
    ['community-image-api-2', 'STImageGen', '通用生图扩展'],
    ['community-image-api-3', 'STImageAPI', '外部生图接口'],
  ];
  for (const [id, key, fallbackLabel] of compatCandidates) {
    const api = globalThis[key];
    if (api && typeof api === 'object' && typeof api.generate === 'function') {
      if (!discovered.some((p) => p.id === id)) {
        discovered.push(wrapGlobalApi(id, fallbackLabel, api));
      }
    }
  }

  return discovered;
}

/**
 * Register a custom image generation provider cleanly.
 */
export function registerImageProvider(provider) {
  if (!provider || typeof provider !== 'object') {
    throw new Error('注册生图插件失败：必须传入对象。');
  }
  const id = String(provider.id || '').trim();
  if (!id || typeof provider.generate !== 'function') {
    throw new Error('注册生图插件失败：需要包含 id 和 generate() 方法。');
  }
  const normalized =
    typeof provider.getStatus === 'function' && typeof provider.getCharacters === 'function'
      ? {
          isAvailable: () => true,
          capabilities: ['illustration', 'characters'],
          ...provider,
        }
      : wrapGlobalApi(id, provider.name || id, provider);

  registeredProviders.set(id, normalized);
  const unsubAdapter = registerAdapter(normalized);
  emit('providers:changed', { id });
  return () => {
    registeredProviders.delete(id);
    unsubAdapter();
    emit('providers:changed', { id, removed: true });
  };
}

/**
 * List all discovered/registered image providers for the user settings dropdown.
 */
export function getAvailableImageProviders() {
  return discoverExternalProviders().map((p) => ({
    id: p.id,
    name: p.name || p.id,
    version: p.version || '1.0',
    available: typeof p.isAvailable === 'function' ? Boolean(p.isAvailable()) : true,
  }));
}

/**
 * Resolve which provider is currently active based on user preference.
 * preferredId: 'auto' | 'none' | '<providerId>'
 */
export function resolveActiveImageProvider(preferredId = null, ctx = getSTContext()) {
  const settings = ensureExtensionSettings(ctx);
  const pref = preferredId ?? settings.reader.activeImageAdapterId ?? 'auto';
  if (pref === 'none') return null;

  const providers = discoverExternalProviders().filter((p) =>
    typeof p.isAvailable === 'function' ? Boolean(p.isAvailable()) : true,
  );
  if (!providers.length) return null;

  if (pref && pref !== 'auto') {
    return providers.find((p) => p.id === pref) || null;
  }
  return providers[0] || null;
}

/**
 * Fetch status for the active (or specified) image provider.
 */
export async function getActiveProviderStatus(preferredId = null, ctx = getSTContext()) {
  const settings = ensureExtensionSettings(ctx);
  const pref = preferredId ?? settings.reader.activeImageAdapterId ?? 'auto';
  if (pref === 'none') {
    return { available: false, ready: false, providerId: 'none', providerName: '已禁用', label: '已在设置中禁用生图插件' };
  }

  const provider = resolveActiveImageProvider(pref, ctx);
  if (!provider) {
    return {
      available: false,
      ready: false,
      providerId: null,
      providerName: null,
      label: pref === 'auto' ? '未检测到可用的外部生图插件' : `所选插件「${pref}」当前不可用`,
    };
  }

  if (typeof provider.getStatus !== 'function') {
    return {
      available: true,
      ready: true,
      providerId: provider.id,
      providerName: provider.name,
      label: `${provider.name}：已就绪`,
    };
  }

  try {
    const status = await provider.getStatus();
    return {
      available: Boolean(status?.available ?? true),
      ready: Boolean(status?.ready ?? true),
      providerId: provider.id,
      providerName: provider.name,
      label: `${provider.name}：${status?.label || '已就绪'}`,
      raw: status,
    };
  } catch (err) {
    return {
      available: true,
      ready: false,
      providerId: provider.id,
      providerName: provider.name,
      label: `${provider.name}：状态读取失败（${err?.message || String(err)}）`,
    };
  }
}

/**
 * Fetch character reference list from the active image provider.
 */
export async function getActiveProviderCharacters(preferredId = null, ctx = getSTContext()) {
  const provider = resolveActiveImageProvider(preferredId, ctx);
  if (!provider || typeof provider.getCharacters !== 'function') return [];
  try {
    const list = await provider.getCharacters();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/**
 * Merge a plugin style preset suffix onto a raw scene prompt cleanly.
 */
export function applyStylePresetToPrompt(prompt, stylePresetId, ctx = getSTContext()) {
  const base = String(prompt || '').trim();
  if (!stylePresetId || stylePresetId === 'none') return base;
  const presets = ensureExtensionSettings(ctx).reader.stylePresets || [];
  const found = presets.find((p) => p.id === stylePresetId);
  if (!found || !String(found.suffix || '').trim()) return base;
  return base ? `${base}\n\n${found.suffix.trim()}` : found.suffix.trim();
}

/**
 * Generate a chapter/paragraph illustration via the currently selected provider
 * and persist the image in IndexedDB + isolated chapter metadata.
 */
export async function generateChapterIllustration(
  {
    chapterId,
    chapterIndex,
    chapterTitle,
    paragraphIndex = null,
    rawSelection = '',
    prompt,
    negativePrompt = '',
    characterIds = [],
    stylePresetId = null,
    providerId = null,
    aspectRatio = '4:3',
    extraOptions = {},
  },
  callbacks = {},
  ctx = getSTContext(),
) {
  const provider = resolveActiveImageProvider(providerId, ctx);
  if (!provider) {
    throw new Error('当前没有可用的生图插件。请先在「设置 → 生图插件」中选择可用扩展。');
  }
  if (!chapterId) {
    throw new Error('缺少章节 ID，无法关联配图。');
  }

  const finalPrompt = applyStylePresetToPrompt(prompt, stylePresetId, ctx);
  if (!finalPrompt) {
    throw new Error('请先选择正文段落或输入提示词。');
  }

  const options = {
    prompt: finalPrompt,
    negativePrompt: String(negativePrompt || '').trim(),
    characterIds: Array.isArray(characterIds) ? characterIds.filter(Boolean) : [],
    aspectRatio,
    source: 'st-novel-reader',
    meta: { chapterId, chapterIndex, chapterTitle, paragraphIndex },
    ...extraOptions,
  };

  const result = await provider.generate(options, {
    onProgress: (info) => callbacks.onProgress?.(info),
    onStatus: (info) => callbacks.onStatus?.(info),
    onError: (err) => callbacks.onError?.(err),
  });

  const dataUrl =
    typeof result === 'string'
      ? result
      : result?.dataUrl || result?.image || result?.url || result?.result?.dataUrl || null;

  if (!dataUrl || typeof dataUrl !== 'string') {
    throw new Error(`${provider.name} 未返回有效的图片数据。`);
  }

  const illustrationId = `ill_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const assetId = `asset_${illustrationId}`;
  await saveMediaAsset(assetId, dataUrl, {
    chapterId,
    chapterTitle,
    provider: provider.id,
    prompt: finalPrompt,
  });

  const record = {
    id: illustrationId,
    assetId,
    chapterId,
    chapterIndex,
    chapterTitle,
    paragraphIndex: typeof paragraphIndex === 'number' ? paragraphIndex : null,
    rawSelection: String(rawSelection || prompt).slice(0, 300),
    prompt: finalPrompt,
    stylePresetId: stylePresetId && stylePresetId !== 'none' ? stylePresetId : null,
    characterIds: options.characterIds,
    provider: provider.id,
    providerName: provider.name,
    backendMeta:
      typeof result === 'object' && result
        ? {
            seed: result.seed ?? null,
            model: result.model ?? null,
            backend: result.backend ?? null,
          }
        : {},
    createdAt: new Date().toISOString(),
  };

  const bookMeta = ensureBookMetadata(ctx);
  if (!bookMeta.illustrations || typeof bookMeta.illustrations !== 'object') {
    bookMeta.illustrations = {};
  }
  if (!Array.isArray(bookMeta.illustrations[chapterId])) {
    bookMeta.illustrations[chapterId] = [];
  }
  bookMeta.illustrations[chapterId].unshift(record);
  bookMeta.updatedAt = record.createdAt;
  await saveCurrentChat(ctx);

  emit('illustration:added', { chapterId, illustration: record });
  return { record, dataUrl };
}

/**
 * Enqueue a non-blocking background illustration job so reading continues smoothly.
 */
export function enqueueBackgroundIllustration(params, handlers = {}, ctx = getSTContext()) {
  const job = {
    id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    params,
    handlers,
    ctx,
  };
  backgroundQueue.push(job);
  emit('illustration:queued', { jobId: job.id, pendingCount: backgroundQueue.length, chapterId: params.chapterId });
  drainBackgroundQueue();
  return job.id;
}

export function getPendingGenerationCount() {
  return backgroundQueue.length + (queueRunning ? 1 : 0);
}

async function drainBackgroundQueue() {
  if (queueRunning) return;
  const job = backgroundQueue.shift();
  if (!job) return;
  queueRunning = true;
  try {
    const res = await generateChapterIllustration(
      job.params,
      { onProgress: (info) => job.handlers.onProgress?.(info, job.id) },
      job.ctx,
    );
    job.handlers.onSuccess?.(res, job.id);
  } catch (err) {
    emit('illustration:failed', { jobId: job.id, error: err?.message || String(err) });
    job.handlers.onError?.(err, job.id);
  } finally {
    queueRunning = false;
    drainBackgroundQueue();
  }
}

/**
 * Load all stored illustration metadata + resolved dataUrls for a chapter.
 */
export async function getChapterIllustrations(chapterId, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const list = bookMeta.illustrations?.[chapterId] || [];
  const resolved = [];
  for (const item of list) {
    const asset = await getMediaAsset(item.assetId);
    resolved.push({
      ...item,
      dataUrl: asset?.dataUrl || null,
    });
  }
  return resolved;
}

/**
 * Load all stored illustration metadata + resolved dataUrls across the entire book.
 */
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

/**
 * Delete a chapter illustration metadata entry and its IndexedDB asset.
 */
export async function removeChapterIllustration(chapterId, illustrationId, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const list = bookMeta.illustrations?.[chapterId];
  if (!Array.isArray(list)) return false;
  const target = list.find((item) => item.id === illustrationId);
  if (!target) return false;
  bookMeta.illustrations[chapterId] = list.filter((item) => item.id !== illustrationId);
  await deleteMediaAsset(target.assetId);
  bookMeta.updatedAt = new Date().toISOString();
  await saveCurrentChat(ctx);
  return true;
}
