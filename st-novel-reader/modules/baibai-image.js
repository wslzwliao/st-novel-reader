/**
 * st-novel-reader: ST-BaiBai-Image (柏宝绘) Optional Adapter
 *
 * Repository: https://github.com/baibai-git/ST-BaiBai-Image
 * Public API: globalThis.STBaiBaiImage
 * Expected methods:
 *  - getCharacters()
 *  - getBackendStatus()
 *  - generate(options, callbacks) -> resolves with { dataUrl, ... } or dataUrl string
 *  - subscribe(listener) -> returns unsubscribe function
 *
 * Design guarantees:
 *  - Strictly optional. Reader works completely without ST-BaiBai-Image installed.
 *  - Generated images are stored in IndexedDB and referenced in
 *    `chat_metadata.st_novel_reader.illustrations[chapterId]`.
 *  - Original chapter prose (`message.mes`) is NEVER modified.
 *  - Failures never interrupt or crash novel reading.
 */

import { emit } from './integrations.js';
import {
  ensureBookMetadata,
  getMediaAsset,
  getSTContext,
  saveCurrentChat,
  saveMediaAsset,
  deleteMediaAsset,
} from './storage.js';

export const BAIBAI_ADAPTER_ID = 'st-baibai-image';

let apiUnsubscribe = null;

/**
 * Resolve `globalThis.STBaiBaiImage` safely without assuming it exists.
 */
export function getBaiBaiApi() {
  const api = globalThis.STBaiBaiImage;
  if (!api || typeof api !== 'object') return null;
  if (typeof api.generate !== 'function') return null;
  return api;
}

export function isBaiBaiAvailable() {
  return getBaiBaiApi() !== null;
}

/**
 * Fetch backend status defensively.
 */
export async function getBaiBaiBackendStatus() {
  const api = getBaiBaiApi();
  if (!api) {
    return { available: false, ready: false, label: '未检测到柏宝绘 (ST-BaiBai-Image)' };
  }
  if (typeof api.getBackendStatus !== 'function') {
    return { available: true, ready: true, label: '已检测到柏宝绘（未暴露状态接口）' };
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
      error: err,
    };
  }
}

/**
 * Fetch character appearance library from ST-BaiBai-Image.
 */
export async function getBaiBaiCharacters() {
  const api = getBaiBaiApi();
  if (!api || typeof api.getCharacters !== 'function') {
    return [];
  }
  try {
    const result = await api.getCharacters();
    if (Array.isArray(result)) return result;
    if (Array.isArray(result?.characters)) return result.characters;
    return [];
  } catch (err) {
    console.warn('[st-novel-reader] getCharacters() failed:', err);
    return [];
  }
}

/**
 * Subscribe to ST-BaiBai-Image runtime updates if supported.
 */
export function subscribeBaiBaiEvents(onEvent) {
  unsubscribeBaiBaiEvents();
  const api = getBaiBaiApi();
  if (!api || typeof api.subscribe !== 'function') return () => {};
  try {
    const unsub = api.subscribe((event) => {
      if (typeof onEvent === 'function') onEvent(event);
    });
    apiUnsubscribe = typeof unsub === 'function' ? unsub : null;
    return unsubscribeBaiBaiEvents;
  } catch (err) {
    console.warn('[st-novel-reader] subscribe() failed:', err);
    return () => {};
  }
}

export function unsubscribeBaiBaiEvents() {
  if (typeof apiUnsubscribe === 'function') {
    try {
      apiUnsubscribe();
    } catch {
      // ignore unsubscribe failures
    }
  }
  apiUnsubscribe = null;
}

/**
 * Build a clean default scene prompt suggestion from a chapter excerpt.
 * Does NOT send anything automatically—user explicitly confirms generation.
 */
export function buildPromptSuggestion(chapter) {
  const title = String(chapter?.title || '').trim();
  const content = String(chapter?.content || '').trim();
  const excerpt = content.replace(/\s+/g, ' ').slice(0, 220);
  return {
    title,
    excerpt,
    prompt: excerpt ? `${title ? `${title}，` : ''}${excerpt}` : title,
  };
}

/**
 * Trigger image generation through ST-BaiBai-Image public API and associate
 * the resulting `dataUrl` with the selected chapter in isolated metadata + IndexedDB.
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
    aspectRatio = '4:3',
    extraOptions = {},
  },
  callbacks = {},
  ctx = getSTContext(),
) {
  const api = getBaiBaiApi();
  if (!api) {
    throw new Error('未检测到柏宝绘扩展 (globalThis.STBaiBaiImage)。请确认已安装并启用 ST-BaiBai-Image。');
  }
  if (!chapterId) {
    throw new Error('缺少章节 ID，无法关联配图。');
  }

  const options = {
    prompt: String(prompt || '').trim(),
    negativePrompt: String(negativePrompt || '').trim(),
    characterIds: Array.isArray(characterIds) ? characterIds : [],
    aspectRatio,
    source: 'st-novel-reader',
    meta: { chapterId, chapterIndex, chapterTitle },
    ...extraOptions,
  };

  if (!options.prompt) {
    throw new Error('请先输入配图提示词或场景描述。');
  }

  const forwardedCallbacks = {
    onProgress: (info) => callbacks.onProgress?.(info),
    onStatus: (info) => callbacks.onStatus?.(info),
    onError: (err) => callbacks.onError?.(err),
  };

  const result = await api.generate(options, forwardedCallbacks);
  const dataUrl =
    typeof result === 'string'
      ? result
      : result?.dataUrl || result?.image || result?.url || result?.result?.dataUrl || null;

  if (!dataUrl || typeof dataUrl !== 'string') {
    throw new Error('柏宝绘未返回有效的图片 dataUrl。');
  }

  const illustrationId = `ill_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const assetId = `asset_${illustrationId}`;
  await saveMediaAsset(assetId, dataUrl, {
    chapterId,
    chapterTitle,
    provider: BAIBAI_ADAPTER_ID,
    prompt: options.prompt,
  });

  const record = {
    id: illustrationId,
    assetId,
    chapterId,
    chapterIndex,
    chapterTitle,
    paragraphIndex: typeof paragraphIndex === 'number' ? paragraphIndex : null,
    rawSelection: String(rawSelection || options.prompt).slice(0, 300),
    prompt: options.prompt,
    characterIds: options.characterIds,
    provider: BAIBAI_ADAPTER_ID,
    backendMeta: typeof result === 'object' && result ? {
      seed: result.seed ?? null,
      model: result.model ?? null,
      backend: result.backend ?? null,
    } : {},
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

/**
 * Descriptor object registered with `modules/integrations.js`.
 */
export function createBaiBaiAdapter() {
  return {
    id: BAIBAI_ADAPTER_ID,
    name: '柏宝绘 (ST-BaiBai-Image)',
    version: 'api-v1',
    capabilities: ['illustration', 'characters'],
    isAvailable: isBaiBaiAvailable,
    getStatus: getBaiBaiBackendStatus,
    getCharacters: getBaiBaiCharacters,
    generate: generateChapterIllustration,
    subscribe: subscribeBaiBaiEvents,
  };
}
