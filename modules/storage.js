/**
 * st-novel-reader: SillyTavern Context Storage & IndexedDB Media Store
 *
 * Isolation guarantees:
 * 1. Original chapter text lives verbatim in `message.mes`.
 * 2. Chapter metadata lives in `message.extra.st_novel_reader`.
 * 3. Book metadata, recovery index, progress, bookmarks, and illustration refs
 *    live in `chat_metadata.st_novel_reader` and `extensionSettings['st-novel-reader']`.
 * 4. Large binary assets (covers / generated illustrations) are stored in IndexedDB
 *    to avoid bloating SillyTavern JSON chat files or settings.json on mobile Termux.
 */

import { CHAPTER_MARKER, computeContentHash } from './chapter-parser.js';

export const MODULE_NAME = 'st-novel-reader';
export const EXTRA_KEY = 'st_novel_reader';
export const SCHEMA_VERSION = 1;

const IDB_NAME = 'st-novel-reader-media';
const IDB_VERSION = 2;
const IDB_STORE = 'assets';
const IDB_BOOKS_STORE = 'books';
const PROGRESS_MIRROR_KEY = 'stnr_progress_mirror_v1';

export const DEFAULT_STYLE_PRESETS = [
  { id: 'light-novel', name: '轻小说插画', suffix: 'light novel illustration, delicate lineart, soft lighting, expressive characters, clean composition' },
  { id: 'cinematic', name: '电影光影', suffix: 'cinematic film still, atmospheric lighting, shallow depth of field, rich color grading, natural texture' },
  { id: 'ink-chinese', name: '水墨古风', suffix: 'traditional Chinese ink wash aesthetic, muted mineral pigments, poetic atmosphere, painterly brushwork' },
  { id: 'painterly', name: '日系厚涂', suffix: 'anime painterly illustration, luminous highlights, detailed background, dynamic composition, rich mood' },
];

export const DEFAULT_READER_SETTINGS = {
  entryTarget: 'bookshelf', // 'bookshelf' | 'reader'
  theme: 'parchment', // 'paper' | 'parchment' | 'linen' | 'sage' | 'sky' | 'blush' | 'charcoal' | 'night' | 'oled'
  pageTurnMode: 'scroll', // 'scroll' | 'slide'
  fontFamily: 'serif-cn', // 'serif-cn' | 'kai-cn' | 'sans-cn' | 'system' | 'mono'
  fontSize: 18,
  lineHeight: 1.9,
  paragraphSpacing: 16,
  contentWidth: 740,
  horizontalPadding: 24,
  textIndent: true,
  customBg: '#f3ecdc',
  customText: '#2c2419',
  useCustomColors: false,
  autoRestoreProgress: true,
  showIllustrations: true,
  collapseImages: false,
  showEntryButton: true,
  activeImageAdapterId: 'auto', // Single-image channel: 'auto' | 'st-chatu8' | 'custom:single' | 'none'
  chapterImageAdapterId: 'same', // Chapter/multi-image channel: 'same' | 'auto' | 'st-chatu8' | 'custom:chapter' | 'none'
  customSingleCommand: '', // Optional fallback slash command template, e.g. '/sd {{prompt}}'
  customChapterCommand: '', // Optional fallback slash command template, e.g. '/sd {{prompt}}'
  promptMode: 'simple', // 'simple' (fast direct English tags) | 'chatu8' (st-chatu8 preset/jailbreak/triggers + own LLM channel)
  promptSimpleText: '', // Empty falls back to DEFAULT_SIMPLE_PROMPT_TEMPLATE
  chatu8UseOwnLLM: true, // When st-chatu8 is enabled, route simple mode tag generation through st-chatu8 LLM channel too
  chatu8StartTag: '', // Empty reads live startTag from extension_settings['st-chatu8'] (fallback 'image###')
  chatu8EndTag: '', // Empty reads live endTag from extension_settings['st-chatu8'] (fallback '###')
  promptOrientationLock: 'auto', // 'auto' | 'portrait' | 'landscape'
  promptOutputFormat: 'tags', // 'tags' | 'json'
  promptWrapperMode: 'none', // 'none' | 'chatu8_tag' | 'image_tag' | 'slash_image' | 'custom'
  customPromptWrapper: '', // e.g. 'image###\n{{content}}\n###'
  promptMaxImagesSingle: 1,
  promptMaxImagesChapter: 4,
  promptRetryCount: 1,
  promptContextMessages: 2,
  autoGeneratePromptOnClick: true, // Auto-run prose->tag step when clicking generate on empty textarea
  writeImagesToChatMessage: true, // Insert generated images right below the corresponding paragraph in message.mes
  chatMessageImageFormat: 'markdown', // 'markdown' | 'chatu8_tag'
  autoPrefetchNextChapter: false, // Background silent prefetch for chapter N+1
  autoPrefetchNextChapterCount: 2, // Images per prefetched next chapter
  autoPrefetchOnPageFlip: false, // Background silent prefetch every N page flips
  autoPrefetchPageInterval: 5, // Flip interval
  autoPrefetchPageCount: 1, // Images per page-flip prefetch
  backgroundGenerate: true,
  selectedStylePresetId: 'none',
  defaultCharacterIds: [],
  stylePresets: DEFAULT_STYLE_PRESETS.map((p) => ({ ...p })),
  writeLegacyMarker: false, // OFF by default (only affects chapter import marker)
  suppressChatDomDuringImport: true,
};

export const THEME_PRESETS = {
  paper:     { label: '纸白', bg: '#faf9f6', surface: '#ffffff', text: '#22201d', muted: '#7a756c', border: 'rgba(28,27,25,0.1)', accent: '#2f4b7c', dark: false },
  parchment: { label: '羊皮', bg: '#f3ecdc', surface: '#faf6ec', text: '#2c2419', muted: '#736149', border: 'rgba(44,36,25,0.12)', accent: '#843a24', dark: false },
  linen:     { label: '亚麻', bg: '#f5ebe0', surface: '#fbf5ef', text: '#332720', muted: '#7c6558', border: 'rgba(51,39,32,0.11)', accent: '#7c3f2c', dark: false },
  sage:      { label: '护眼', bg: '#eaf0e8', surface: '#f4f7f2', text: '#1f2a22', muted: '#55685a', border: 'rgba(31,42,34,0.11)', accent: '#24583c', dark: false },
  sky:       { label: '淡蓝', bg: '#e7f0f7', surface: '#f3f8fc', text: '#1d2833', muted: '#55687a', border: 'rgba(29,40,51,0.11)', accent: '#2f4b7c', dark: false },
  blush:     { label: '浅粉', bg: '#f6eaee', surface: '#fcf4f6', text: '#332026', muted: '#7a5964', border: 'rgba(51,32,38,0.11)', accent: '#8f3a55', dark: false },
  charcoal:  { label: '石墨', bg: '#26282c', surface: '#303338', text: '#d4d1c9', muted: '#98948b', border: 'rgba(212,209,201,0.12)', accent: '#7da2df', dark: true },
  night:     { label: '夜间', bg: '#16181c', surface: '#1e2025', text: '#d7d4cd', muted: '#8f8b82', border: 'rgba(215,212,205,0.11)', accent: '#c99366', dark: true },
  oled:      { label: '纯黑', bg: '#000000', surface: '#111214', text: '#cfccc5', muted: '#85827a', border: 'rgba(207,204,197,0.14)', accent: '#c99366', dark: true },
};

/**
 * Retrieve the active SillyTavern context safely.
 * Returns null if SillyTavern has not finished bootstrapping.
 */
export function getSTContext() {
  const st = globalThis.SillyTavern;
  if (!st || typeof st.getContext !== 'function') {
    return null;
  }
  return st.getContext();
}

/**
 * Compatibility helper for eventTypes vs event_types across ST versions.
 */
export function getEventTypes(ctx) {
  return ctx?.eventTypes || ctx?.event_types || {};
}

/**
 * Compatibility helper for extensionSettings vs extension_settings.
 */
export function getExtensionSettingsRoot(ctx) {
  if (!ctx) return null;
  if (!ctx.extensionSettings && ctx.extension_settings) {
    return ctx.extension_settings;
  }
  return ctx.extensionSettings || null;
}

/**
 * Compatibility helper for chatMetadata vs chat_metadata.
 */
export function getChatMetadataRoot(ctx) {
  if (!ctx) return null;
  if (ctx.chatMetadata && typeof ctx.chatMetadata === 'object') return ctx.chatMetadata;
  if (ctx.chat_metadata && typeof ctx.chat_metadata === 'object') return ctx.chat_metadata;
  return null;
}

/**
 * Return the active character's avatar filename when available (stable across list reorders).
 */
export function getCharacterAvatar(ctx = getSTContext()) {
  if (!ctx) return '';
  const ch = ctx.characters?.[ctx.characterId];
  return ch?.avatar || '';
}

/**
 * Derive a stable storage key for the currently open book/chat.
 * Uses character avatar filename when available so reloads/reorders do not break lookup.
 */
export function getCurrentChatKey(ctx = getSTContext()) {
  if (!ctx) return null;
  const chatId =
    (typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : null) ||
    ctx.chatId ||
    ctx.chat_file ||
    null;
  const avatar = getCharacterAvatar(ctx);
  const charId = avatar || ctx.characterId || ctx.this_chid || ctx.name2 || 'unknown';
  if (!chatId) return `char:${charId}:default`;
  return `char:${charId}:chat:${chatId}`;
}

/**
 * Return the legacy numeric-index chatKey so books saved in earlier versions still match.
 */
export function getLegacyChatKey(ctx = getSTContext()) {
  if (!ctx) return null;
  const chatId =
    (typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : null) ||
    ctx.chatId ||
    ctx.chat_file ||
    null;
  const charId = ctx.characterId ?? ctx.this_chid ?? ctx.name2 ?? 'unknown';
  if (!chatId) return `char:${charId}:default`;
  return `char:${charId}:chat:${chatId}`;
}

/**
 * Ensure extension global settings object exists and is migrated to latest schema.
 */
export function ensureExtensionSettings(ctx = getSTContext()) {
  const root = getExtensionSettingsRoot(ctx);
  if (!root) {
    return {
      schemaVersion: SCHEMA_VERSION,
      reader: { ...DEFAULT_READER_SETTINGS },
      books: {},
      customPatterns: null,
    };
  }

  if (!root[MODULE_NAME] || typeof root[MODULE_NAME] !== 'object') {
    root[MODULE_NAME] = {
      schemaVersion: SCHEMA_VERSION,
      reader: { ...DEFAULT_READER_SETTINGS },
      books: {},
      customPatterns: null,
    };
  }

  const settings = root[MODULE_NAME];
  settings.schemaVersion = SCHEMA_VERSION;
  settings.reader = { ...DEFAULT_READER_SETTINGS, ...(settings.reader || {}) };
  // Migrate legacy removed plugin identifiers cleanly to st-chatu8 / auto
  if (settings.reader.activeImageAdapterId === 'baibai-v1') settings.reader.activeImageAdapterId = 'auto';
  if (settings.reader.chapterImageAdapterId === 'baibai-v1') settings.reader.chapterImageAdapterId = 'same';
  if (settings.reader.promptMode === 'v5') settings.reader.promptMode = 'chatu8';
  if (settings.reader.promptWrapperMode === 'bbi_image') settings.reader.promptWrapperMode = 'chatu8_tag';
  if (settings.reader.chatMessageImageFormat === 'bbi_image') settings.reader.chatMessageImageFormat = 'chatu8_tag';
  if (!Array.isArray(settings.reader.stylePresets)) {
    settings.reader.stylePresets = DEFAULT_STYLE_PRESETS.map((p) => ({ ...p }));
  }
  if (!Array.isArray(settings.reader.defaultCharacterIds)) {
    settings.reader.defaultCharacterIds = [];
  }
  if (!settings.books || typeof settings.books !== 'object') {
    settings.books = {};
  }
  return settings;
}

/**
 * Persist global extension settings using SillyTavern's saver.
 */
export function saveExtensionSettings(ctx = getSTContext(), immediate = false) {
  if (!ctx) return;
  if (immediate && typeof ctx.saveSettings === 'function') {
    ctx.saveSettings();
  } else if (typeof ctx.saveSettingsDebounced === 'function') {
    ctx.saveSettingsDebounced();
  } else if (typeof ctx.saveSettings === 'function') {
    ctx.saveSettings();
  }
}

/**
 * Ensure chat-level metadata bucket exists for this book/chat.
 */
export function ensureBookMetadata(ctx = getSTContext()) {
  const metaRoot = getChatMetadataRoot(ctx);
  const chatKey = getCurrentChatKey(ctx);
  const charName =
    ctx?.characters?.[ctx?.characterId]?.name ||
    ctx?.name2 ||
    '未命名书籍';

  const fallback = {
    schemaVersion: SCHEMA_VERSION,
    marker: CHAPTER_MARKER,
    bookId: `book_${computeContentHash(chatKey || charName)}`,
    title: charName,
    author: '',
    sourceFileName: '',
    sourceEncoding: 'utf-8',
    coverAssetId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    progress: {
      chapterIndex: 0,
      chapterId: null,
      scrollTop: 0,
      scrollRatio: 0,
      updatedAt: null,
    },
    bookmarks: [],
    illustrations: {}, // { [chapterId]: Array<{ id, assetId, prompt, createdAt, provider, characterIds }> }
    charLibrary: { entries: [], deltas: {}, updatedAt: null }, // Per-book character appearance memory (deltas keyed by chapterId)
    recoveryIndex: [], // Lightweight metadata backup if message.extra is stripped
  };

  if (!metaRoot) return fallback;

  if (!metaRoot[EXTRA_KEY] || typeof metaRoot[EXTRA_KEY] !== 'object') {
    metaRoot[EXTRA_KEY] = fallback;
  } else {
    const existing = metaRoot[EXTRA_KEY];
    existing.schemaVersion = SCHEMA_VERSION;
    existing.marker = CHAPTER_MARKER;
    if (!existing.bookId) existing.bookId = fallback.bookId;
    if (!existing.title) existing.title = charName;
    if (!existing.progress || typeof existing.progress !== 'object') {
      existing.progress = { ...fallback.progress };
    }
    if (!Array.isArray(existing.bookmarks)) existing.bookmarks = [];
    if (!existing.illustrations || typeof existing.illustrations !== 'object') {
      existing.illustrations = {};
    }
    if (!existing.charLibrary || typeof existing.charLibrary !== 'object') {
      existing.charLibrary = { entries: [], deltas: {}, updatedAt: null };
    } else {
      if (!Array.isArray(existing.charLibrary.entries)) existing.charLibrary.entries = [];
      if (!existing.charLibrary.deltas || typeof existing.charLibrary.deltas !== 'object') {
        existing.charLibrary.deltas = {};
      }
    }
    if (!Array.isArray(existing.recoveryIndex)) existing.recoveryIndex = [];
  }

  return metaRoot[EXTRA_KEY];
}

function readProgressMirrorMap() {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(PROGRESS_MIRROR_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function setSavedProgressFallback(key, progress) {
  if (!key || !progress) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const map = readProgressMirrorMap();
    map[key] = { ...progress };
    localStorage.setItem(PROGRESS_MIRROR_KEY, JSON.stringify(map));
  } catch {
    // Ignore quota / privacy mode errors
  }
}

export function getSavedProgressFallback(key) {
  if (!key) return null;
  const map = readProgressMirrorMap();
  return map[key] || null;
}

export function deleteSavedProgressFallback(key) {
  if (!key) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const map = readProgressMirrorMap();
    if (key in map) {
      delete map[key];
      localStorage.setItem(PROGRESS_MIRROR_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore
  }
}

/**
 * Pick whichever progress snapshot has the most recent updatedAt timestamp.
 */
export function pickLatestProgress(...candidates) {
  let best = null;
  let bestTs = -1;
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue;
    const hasMeaningful =
      typeof cand.chapterIndex === 'number' ||
      typeof cand.pageIndex === 'number' ||
      typeof cand.scrollRatio === 'number' ||
      typeof cand.pageRatio === 'number' ||
      Boolean(cand.chapterId);
    if (!hasMeaningful) continue;
    const ts = cand.updatedAt ? Date.parse(cand.updatedAt) : 0;
    const safeTs = Number.isFinite(ts) ? ts : 0;
    if (!best || safeTs >= bestTs) {
      best = cand;
      bestTs = safeTs;
    }
  }
  return best;
}

/**
 * Mirror lightweight book summary & progress into global extensionSettings
 * so progress survives even across chat switches and library listing.
 */
export function syncBookRegistry(bookMeta, chapterCount, ctx = getSTContext(), immediate = false, explicitKey = null) {
  const settings = ensureExtensionSettings(ctx);
  const chatKey = explicitKey || getCurrentChatKey(ctx);
  if (!chatKey || !bookMeta) return;

  const charId = ctx?.characterId ?? ctx?.this_chid ?? null;
  const characterAvatar = getCharacterAvatar(ctx);
  const chatId =
    (typeof ctx?.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : null) ||
    ctx?.chatId ||
    ctx?.chat_file ||
    null;
  const charName =
    ctx?.characters?.[charId]?.name ||
    ctx?.name2 ||
    '';

  const existing = settings.books[chatKey] || {};
  const mergedProgress = pickLatestProgress(existing.progress, bookMeta.progress) || { ...(bookMeta.progress || {}) };

  settings.books[chatKey] = {
    ...existing,
    bookId: bookMeta.bookId,
    chatKey,
    characterId: charId ?? existing.characterId ?? null,
    characterAvatar: characterAvatar || existing.characterAvatar || '',
    characterName: charName || existing.characterName || '',
    chatId: chatId || existing.chatId || null,
    title: bookMeta.title || existing.title || '未命名书籍',
    author: bookMeta.author || existing.author || '',
    chapterCount: Math.max(0, Number(chapterCount ?? existing.chapterCount ?? 0)),
    coverAssetId: bookMeta.coverAssetId || existing.coverAssetId || null,
    isLocalOnly: Boolean(bookMeta.isLocalOnly || existing.isLocalOnly),
    progress: { ...mergedProgress },
    updatedAt: new Date().toISOString(),
  };
  saveExtensionSettings(ctx, immediate);
}

/**
 * Remove a book entry from the bookshelf registry without deleting any SillyTavern chat messages.
 */
export function removeBookFromRegistry(chatKey, ctx = getSTContext()) {
  if (!chatKey) return false;
  deleteSavedProgressFallback(chatKey);
  const settings = ensureExtensionSettings(ctx);
  if (!settings.books || !(chatKey in settings.books)) return false;
  delete settings.books[chatKey];
  saveExtensionSettings(ctx, true);
  return true;
}

/**
 * Save active SillyTavern chat AND chat_metadata safely.
 */
export async function saveCurrentChat(ctx = getSTContext()) {
  if (!ctx) throw new Error('SillyTavern 上下文不可用，无法保存聊天记录。');
  if (typeof ctx.saveChat === 'function') {
    await ctx.saveChat();
  } else if (typeof ctx.saveChatConditional === 'function') {
    await ctx.saveChatConditional();
  } else {
    throw new Error('当前 SillyTavern 版本未暴露 saveChat() 接口，请升级至 1.12.0 或更高版本。');
  }
  try {
    if (typeof ctx.saveMetadata === 'function') {
      await ctx.saveMetadata();
    } else if (typeof ctx.saveMetadataDebounced === 'function') {
      ctx.saveMetadataDebounced();
    }
  } catch {
    // Non-fatal: saveChat may already bundle metadata on some ST versions
  }
}

/**
 * Read/update reading progress without touching any message.mes text.
 */
export function saveReadingProgress(progressPatch, ctx = getSTContext(), immediate = false, explicitKey = null, fallbackChapterCount = null) {
  const chatKey = explicitKey || getCurrentChatKey(ctx);
  const settings = ensureExtensionSettings(ctx);
  const isLocalKey = Boolean(explicitKey && String(explicitKey).startsWith('local:'));

  const nowIso = new Date().toISOString();
  if (isLocalKey) {
    const existingEntry = settings.books?.[explicitKey] || {};
    const nextProgress = {
      ...(existingEntry.progress || {}),
      ...progressPatch,
      updatedAt: nowIso,
    };
    settings.books[explicitKey] = {
      ...existingEntry,
      chatKey: explicitKey,
      isLocalOnly: true,
      chapterCount: fallbackChapterCount ?? existingEntry.chapterCount ?? 0,
      progress: nextProgress,
      updatedAt: nowIso,
    };
    setSavedProgressFallback(explicitKey, nextProgress);
    if (existingEntry.bookId) setSavedProgressFallback(existingEntry.bookId, nextProgress);
    saveExtensionSettings(ctx, immediate);
    return nextProgress;
  }

  const bookMeta = ensureBookMetadata(ctx);
  bookMeta.progress = {
    ...(bookMeta.progress || {}),
    ...progressPatch,
    updatedAt: nowIso,
  };
  bookMeta.updatedAt = nowIso;

  if (chatKey) setSavedProgressFallback(chatKey, bookMeta.progress);
  if (bookMeta.bookId) setSavedProgressFallback(bookMeta.bookId, bookMeta.progress);

  // Mirror immediately to extensionSettings
  const count = fallbackChapterCount ?? bookMeta.recoveryIndex?.length ?? 0;
  syncBookRegistry(bookMeta, count, ctx, immediate, chatKey);
  return bookMeta.progress;
}

/**
 * Update reader typography/theme settings.
 */
export function updateReaderSettings(patch, ctx = getSTContext()) {
  const settings = ensureExtensionSettings(ctx);
  settings.reader = { ...settings.reader, ...patch };
  saveExtensionSettings(ctx);
  return settings.reader;
}

/* -------------------------------------------------------------------------- */
/* IndexedDB Media Store (for covers & generated illustrations)               */
/* -------------------------------------------------------------------------- */

const memoryAssetFallback = new Map();
const memoryBookFallback = new Map();
let dbPromise = null;

function openMediaDB() {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(IDB_BOOKS_STORE)) {
          db.createObjectStore(IDB_BOOKS_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function saveMediaAsset(id, dataUrl, meta = {}) {
  const record = {
    id,
    dataUrl,
    meta,
    createdAt: new Date().toISOString(),
  };
  memoryAssetFallback.set(id, record);

  const db = await openMediaDB();
  if (!db) return { id, persisted: false };

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(record);
      tx.oncomplete = () => resolve({ id, persisted: true });
      tx.onerror = () => resolve({ id, persisted: false });
    } catch {
      resolve({ id, persisted: false });
    }
  });
}

export async function getMediaAsset(id) {
  if (!id) return null;
  if (memoryAssetFallback.has(id)) {
    return memoryAssetFallback.get(id);
  }
  const db = await openMediaDB();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function deleteMediaAsset(id) {
  if (!id) return;
  memoryAssetFallback.delete(id);
  const db = await openMediaDB();
  if (!db) return;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/* -------------------------------------------------------------------------- */
/* IndexedDB Bookshelf Backup Store (guarantees imported novels never vanish) */
/* -------------------------------------------------------------------------- */

export async function saveBookBackup(chatKey, payload) {
  if (!chatKey || !payload) return { id: chatKey, persisted: false };
  const record = {
    id: chatKey,
    ...payload,
    updatedAt: payload.updatedAt || new Date().toISOString(),
  };
  memoryBookFallback.set(chatKey, record);

  const db = await openMediaDB();
  if (!db || !db.objectStoreNames.contains(IDB_BOOKS_STORE)) {
    return { id: chatKey, persisted: false };
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_BOOKS_STORE, 'readwrite');
      tx.objectStore(IDB_BOOKS_STORE).put(record);
      tx.oncomplete = () => resolve({ id: chatKey, persisted: true });
      tx.onerror = () => resolve({ id: chatKey, persisted: false });
    } catch {
      resolve({ id: chatKey, persisted: false });
    }
  });
}

export async function getBookBackup(chatKey) {
  if (!chatKey) return null;
  if (memoryBookFallback.has(chatKey)) return memoryBookFallback.get(chatKey);
  const db = await openMediaDB();
  if (!db || !db.objectStoreNames.contains(IDB_BOOKS_STORE)) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_BOOKS_STORE, 'readonly');
      const req = tx.objectStore(IDB_BOOKS_STORE).get(chatKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function listBookBackups() {
  const byId = new Map(memoryBookFallback);
  const db = await openMediaDB();
  if (!db || !db.objectStoreNames.contains(IDB_BOOKS_STORE)) {
    return Array.from(byId.values());
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_BOOKS_STORE, 'readonly');
      const store = tx.objectStore(IDB_BOOKS_STORE);
      if (typeof store.getAll !== 'function') {
        resolve(Array.from(byId.values()));
        return;
      }
      const req = store.getAll();
      req.onsuccess = () => {
        for (const item of req.result || []) {
          if (item?.id) byId.set(item.id, item);
        }
        resolve(Array.from(byId.values()));
      };
      req.onerror = () => resolve(Array.from(byId.values()));
    } catch {
      resolve(Array.from(byId.values()));
    }
  });
}

export async function deleteBookBackup(chatKey) {
  if (!chatKey) return;
  memoryBookFallback.delete(chatKey);
  const db = await openMediaDB();
  if (!db || !db.objectStoreNames.contains(IDB_BOOKS_STORE)) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_BOOKS_STORE, 'readwrite');
      tx.objectStore(IDB_BOOKS_STORE).delete(chatKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/* -------------------------------------------------------------------------- */
/* Per-Book Character Appearance Memory (Delta Replay by Chapter Order)       */
/* -------------------------------------------------------------------------- */

export const CHAR_TAG_FIELDS = ['fandom', 'sex', 'hair', 'eyes', 'skin', 'body', 'extra', 'outfit'];

export function emptyCharFields() {
  return {
    fandom: '',
    sex: '',
    hair: '',
    eyes: '',
    skin: '',
    body: '',
    extra: '',
    outfit: '',
  };
}

export function formatCharEntryTag(entry) {
  if (!entry) return '';
  if (typeof entry.tag === 'string' && entry.tag.trim()) return entry.tag.trim();
  if (typeof entry.raw === 'string' && entry.raw.trim()) return entry.raw.trim();
  const fields = entry.fields || {};
  const parts = [];
  for (const key of CHAR_TAG_FIELDS) {
    const v = String(fields[key] || '').trim();
    if (v) parts.push(v);
  }
  return parts.join(', ');
}

function cloneCharEntry(raw, fallbackSource = 'ai', fallbackScope = 'book') {
  const fields = { ...emptyCharFields() };
  if (raw?.fields && typeof raw.fields === 'object') {
    for (const k of CHAR_TAG_FIELDS) {
      if (typeof raw.fields[k] === 'string' && raw.fields[k].trim()) {
        fields[k] = raw.fields[k].trim();
      }
    }
  }
  const entry = {
    name: String(raw?.name || '').trim(),
    fields,
    raw: typeof raw?.raw === 'string' ? raw.raw.trim() : '',
    tag: typeof raw?.tag === 'string' ? raw.tag.trim() : '',
    nl: typeof raw?.nl === 'string' ? raw.nl.trim() : '',
    source: raw?.source || fallbackSource,
    scope: raw?.scope || fallbackScope,
    locked: Boolean(raw?.locked || raw?.scope === 'global'),
    desc: typeof raw?.desc === 'string' ? raw.desc.trim() : '',
    updatedAt: raw?.updatedAt || null,
  };
  if (!entry.tag) entry.tag = formatCharEntryTag(entry);
  return entry;
}

export function ensureCharLibrary(bookMeta) {
  if (!bookMeta || typeof bookMeta !== 'object') {
    return { entries: [], deltas: {}, updatedAt: null };
  }
  if (!bookMeta.charLibrary || typeof bookMeta.charLibrary !== 'object') {
    bookMeta.charLibrary = { entries: [], deltas: {}, updatedAt: null };
  }
  if (!Array.isArray(bookMeta.charLibrary.entries)) bookMeta.charLibrary.entries = [];
  if (!bookMeta.charLibrary.deltas || typeof bookMeta.charLibrary.deltas !== 'object') {
    bookMeta.charLibrary.deltas = {};
  }
  return bookMeta.charLibrary;
}

/**
 * Apply an ordered list of character ops to a Map<name, entry>, skipping locked names.
 */
function applyOpsToCharMap(charMap, ops, lockedNames) {
  if (!Array.isArray(ops)) return;
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    const name = String(op.name || '').trim();
    if (!name || (lockedNames && lockedNames.has(name))) continue;
    const field = String(op.field || '').trim();

    if (field === 'new') {
      if (charMap.has(name)) continue;
      let parsedFields = { ...emptyCharFields() };
      let rawStr = '';
      if (op.fields && typeof op.fields === 'object') {
        for (const k of CHAR_TAG_FIELDS) {
          if (typeof op.fields[k] === 'string' && op.fields[k].trim()) {
            parsedFields[k] = op.fields[k].trim();
          }
        }
      } else if (typeof op.value === 'string' && op.value.trim().startsWith('{')) {
        try {
          const obj = JSON.parse(op.value);
          for (const k of CHAR_TAG_FIELDS) {
            if (typeof obj[k] === 'string' && obj[k].trim()) parsedFields[k] = obj[k].trim();
          }
        } catch {
          rawStr = op.value.trim();
        }
      } else if (typeof op.value === 'string') {
        rawStr = op.value.trim();
      }
      const next = cloneCharEntry(
        {
          name,
          fields: parsedFields,
          raw: rawStr,
          nl: typeof op.nl === 'string' ? op.nl.trim() : '',
          source: 'ai',
          scope: 'book',
          locked: false,
          desc: typeof op.reason === 'string' ? op.reason.trim() : '',
        },
        'ai',
        'book',
      );
      charMap.set(name, next);
      continue;
    }

    const existing = charMap.get(name);
    if (!existing) continue;

    if (field === 'nl') {
      const val = String(op.value || op.nl || '').trim();
      if (val) existing.nl = val;
    } else if (field === 'raw') {
      const val = String(op.value || '').trim();
      if (val) {
        existing.raw = val;
        existing.tag = val;
      }
    } else if (CHAR_TAG_FIELDS.includes(field)) {
      const val = String(op.value || '').trim();
      if (val) {
        existing.fields = { ...(existing.fields || emptyCharFields()), [field]: val };
        existing.raw = '';
        existing.tag = formatCharEntryTag(existing);
      }
    }
    if (typeof op.reason === 'string' && op.reason.trim()) {
      existing.desc = op.reason.trim();
    }
  }
}

/**
 * Compute the merged character library snapshot as seen BEFORE `targetChapterIndex`.
 * Combines manual book entries + chapter deltas strictly from chapterIndex < targetChapterIndex.
 */
export function computeBookCharSnapshotBeforeChapter(
  bookMeta,
  targetChapterIndex = Infinity,
  globalEntries = [],
  { currentChapterId = null, beforeSourceLine = null } = {},
) {
  const lib = ensureCharLibrary(bookMeta);
  const charMap = new Map();
  const lockedNames = new Set();

  // 1) Optional read-only external entries passed by caller
  for (const g of Array.isArray(globalEntries) ? globalEntries : []) {
    if (!g || !g.name) continue;
    const entry = cloneCharEntry(g, g.source || 'manual', g.scope || 'chat');
    if (entry.scope === 'global') {
      entry.locked = true;
      lockedNames.add(entry.name);
    }
    charMap.set(entry.name, entry);
  }

  // 2) Manual book-level entries (can lock against AI changes)
  for (const m of lib.entries) {
    if (!m || !m.name) continue;
    const existing = charMap.get(m.name);
    if (existing?.locked && existing.scope === 'global') continue;
    const entry = cloneCharEntry(m, m.source || 'manual', 'book');
    if (entry.locked) lockedNames.add(entry.name);
    charMap.set(entry.name, entry);
  }

  // 3) Replay AI deltas from strictly earlier chapters + earlier lines/new profiles in the same chapter
  const rawDeltas = Object.entries(lib.deltas || {}).map(([chapterId, d]) => ({
    chapterId,
    chapterIndex: Number.isFinite(Number(d?.chapterIndex)) ? Number(d.chapterIndex) : 0,
    ops: Array.isArray(d?.ops) ? d.ops : [],
  }));

  const priorChapters = rawDeltas
    .filter((d) => d.chapterIndex < targetChapterIndex)
    .sort((a, b) => a.chapterIndex - b.chapterIndex);

  for (const d of priorChapters) {
    applyOpsToCharMap(charMap, d.ops, lockedNames);
  }

  let sameChapterApplied = 0;
  if (currentChapterId && lib.deltas?.[currentChapterId]?.ops?.length) {
    const sameOps = lib.deltas[currentChapterId].ops.filter((op) => {
      if (op.field === 'new') return true;
      if (typeof beforeSourceLine === 'number' && Number.isFinite(beforeSourceLine)) {
        const line = Number.isFinite(Number(op.sourceLine)) ? Number(op.sourceLine) : Infinity;
        return line < beforeSourceLine;
      }
      return false;
    });
    if (sameOps.length) {
      applyOpsToCharMap(charMap, sameOps, lockedNames);
      sameChapterApplied = sameOps.length;
    }
  }

  return {
    entries: Array.from(charMap.values()),
    lockedNames,
    deltaCount: priorChapters.length + (sameChapterApplied > 0 ? 1 : 0),
    sameChapterApplied,
  };
}

/**
 * Record AI-reported character changes for a chapter (skipping locked names).
 */
export function recordBookCharChanges(bookMeta, chapterId, chapterIndex, changes, lockedNames = new Set()) {
  if (!bookMeta || !chapterId || !Array.isArray(changes) || !changes.length) return 0;
  const lib = ensureCharLibrary(bookMeta);
  const effective = changes.filter((ch) => {
    const name = String(ch?.name || '').trim();
    return name && !lockedNames.has(name);
  });
  if (!effective.length) return 0;

  const existing = lib.deltas[chapterId];
  const prevOps = Array.isArray(existing?.ops) ? existing.ops : [];
  // Merge by (name + field + position) to avoid duplicate bloat on re-generation
  const keyOf = (op) => `${op.name}\u0000${op.field}\u0000${op.position || ''}`;
  const seen = new Map();
  for (const op of prevOps) seen.set(keyOf(op), op);
  for (const op of effective) {
    seen.set(keyOf(op), {
      name: String(op.name || '').trim(),
      field: String(op.field || '').trim(),
      value: typeof op.value === 'string' ? op.value : '',
      fields: op.fields && typeof op.fields === 'object' ? op.fields : undefined,
      nl: typeof op.nl === 'string' && op.nl.trim() ? op.nl.trim() : undefined,
      reason: typeof op.reason === 'string' ? op.reason.trim() : '',
      position: typeof op.position === 'string' ? op.position : '',
      sourceLine: Number.isFinite(Number(op.sourceLine)) ? Number(op.sourceLine) : 0,
    });
  }
  const nowIso = new Date().toISOString();
  lib.deltas[chapterId] = {
    chapterIndex: Number.isFinite(Number(chapterIndex)) ? Number(chapterIndex) : 0,
    ops: Array.from(seen.values()),
    updatedAt: nowIso,
  };
  lib.updatedAt = nowIso;
  bookMeta.updatedAt = nowIso;
  return effective.length;
}

/**
 * Manually add or update a book-level character profile.
 */
export function upsertManualBookCharacter(bookMeta, entryInput) {
  const lib = ensureCharLibrary(bookMeta);
  const name = String(entryInput?.name || '').trim();
  if (!name) throw new Error('角色名称不能为空。');
  const next = cloneCharEntry(
    {
      ...entryInput,
      name,
      source: 'manual',
      scope: 'book',
      updatedAt: new Date().toISOString(),
    },
    'manual',
    'book',
  );
  const idx = lib.entries.findIndex((e) => e.name === name);
  if (idx >= 0) lib.entries[idx] = next;
  else lib.entries.push(next);
  lib.updatedAt = next.updatedAt;
  bookMeta.updatedAt = next.updatedAt;
  return next;
}

/**
 * Remove a book-level manual character entry (and optionally its AI deltas).
 */
export function removeManualBookCharacter(bookMeta, name, { removeDeltas = true } = {}) {
  const lib = ensureCharLibrary(bookMeta);
  const target = String(name || '').trim();
  if (!target) return false;
  const beforeLen = lib.entries.length;
  lib.entries = lib.entries.filter((e) => e.name !== target);
  let removed = lib.entries.length !== beforeLen;
  if (removeDeltas && lib.deltas) {
    for (const [cid, delta] of Object.entries(lib.deltas)) {
      if (!Array.isArray(delta?.ops)) continue;
      const filtered = delta.ops.filter((op) => op.name !== target);
      if (filtered.length !== delta.ops.length) {
        removed = true;
        if (filtered.length) delta.ops = filtered;
        else delete lib.deltas[cid];
      }
    }
  }
  if (removed) {
    const nowIso = new Date().toISOString();
    lib.updatedAt = nowIso;
    bookMeta.updatedAt = nowIso;
  }
  return removed;
}

