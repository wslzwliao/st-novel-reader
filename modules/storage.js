/**
 * st-novel-reader: SillyTavern Context Storage & IndexedDB Media Store
 *
 * Isolation guarantees:
 * 1. Original chapter text lives verbatim in `message.mes`.
 * 2. Chapter metadata lives in `message.extra.st_novel_reader`.
 * 3. Book metadata, recovery index, progress, bookmarks, and illustration refs
 *    live in `chat_metadata.st_novel_reader` and `extensionSettings['st-novel-reader']`.
 * 4. Large binary assets (covers / BaiBai-Image dataUrls) are stored in IndexedDB
 *    to avoid bloating SillyTavern JSON chat files or settings.json on mobile Termux.
 */

import { CHAPTER_MARKER, computeContentHash } from './chapter-parser.js';

export const MODULE_NAME = 'st-novel-reader';
export const EXTRA_KEY = 'st_novel_reader';
export const SCHEMA_VERSION = 1;

const IDB_NAME = 'st-novel-reader-media';
const IDB_VERSION = 1;
const IDB_STORE = 'assets';

export const DEFAULT_READER_SETTINGS = {
  theme: 'paper', // 'paper' | 'light' | 'sepia' | 'sage' | 'night'
  fontFamily: 'serif-cn', // 'serif-cn' | 'sans-cn' | 'system' | 'mono'
  fontSize: 18,
  lineHeight: 1.9,
  paragraphSpacing: 16,
  contentWidth: 740,
  textIndent: true,
  customBg: '#f6f2ea',
  customText: '#23201c',
  useCustomColors: false,
  autoRestoreProgress: true,
  showIllustrations: true,
  showEntryButton: true,
  writeLegacyMarker: false, // OFF by default so message.mes stays 100% pure
  suppressChatDomDuringImport: true,
};

export const THEME_PRESETS = {
  paper: { label: '暖纸', bg: '#f6f2ea', surface: '#efe9dd', text: '#24201b', muted: '#6b6358', border: '#dfd6c5', accent: '#7c3f2c', dark: false },
  light: { label: '纯白', bg: '#ffffff', surface: '#f5f5f4', text: '#1c1917', muted: '#64748b', border: '#e5e5e4', accent: '#1e3a8a', dark: false },
  sepia: { label: '羊皮', bg: '#efe4cc', surface: '#e6d8b9', text: '#3b2f21', muted: '#705c45', border: '#d5c4a1', accent: '#854d0e', dark: false },
  sage:  { label: '护眼', bg: '#e6efe5', surface: '#dae6d9', text: '#1f2d21', muted: '#526554', border: '#c7d8c5', accent: '#1f5e3b', dark: false },
  night: { label: '夜间', bg: '#151619', surface: '#1e2025', text: '#d8d5cf', muted: '#8f8b82', border: '#2e3138', accent: '#c99366', dark: true },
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
 * Derive a stable storage key for the currently open book/chat.
 */
export function getCurrentChatKey(ctx = getSTContext()) {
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
  if (!settings.books || typeof settings.books !== 'object') {
    settings.books = {};
  }
  return settings;
}

/**
 * Persist global extension settings using SillyTavern's debounced saver.
 */
export function saveExtensionSettings(ctx = getSTContext()) {
  if (!ctx) return;
  if (typeof ctx.saveSettingsDebounced === 'function') {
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
    if (!Array.isArray(existing.recoveryIndex)) existing.recoveryIndex = [];
  }

  return metaRoot[EXTRA_KEY];
}

/**
 * Mirror lightweight book summary & progress into global extensionSettings
 * so progress survives even across chat switches and library listing.
 */
export function syncBookRegistry(bookMeta, chapterCount, ctx = getSTContext()) {
  const settings = ensureExtensionSettings(ctx);
  const chatKey = getCurrentChatKey(ctx);
  if (!chatKey || !bookMeta) return;

  settings.books[chatKey] = {
    bookId: bookMeta.bookId,
    chatKey,
    title: bookMeta.title,
    author: bookMeta.author || '',
    chapterCount: Number(chapterCount || 0),
    coverAssetId: bookMeta.coverAssetId || null,
    progress: { ...(bookMeta.progress || {}) },
    updatedAt: new Date().toISOString(),
  };
  saveExtensionSettings(ctx);
}

/**
 * Save active SillyTavern chat safely.
 */
export async function saveCurrentChat(ctx = getSTContext()) {
  if (!ctx) throw new Error('SillyTavern 上下文不可用，无法保存聊天记录。');
  if (typeof ctx.saveChat === 'function') {
    await ctx.saveChat();
    return;
  }
  if (typeof ctx.saveChatConditional === 'function') {
    await ctx.saveChatConditional();
    return;
  }
  throw new Error('当前 SillyTavern 版本未暴露 saveChat() 接口，请升级至 1.12.0 或更高版本。');
}

/**
 * Read/update reading progress without touching any message.mes text.
 */
export function saveReadingProgress(progressPatch, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  bookMeta.progress = {
    ...(bookMeta.progress || {}),
    ...progressPatch,
    updatedAt: new Date().toISOString(),
  };
  bookMeta.updatedAt = bookMeta.progress.updatedAt;

  // Mirror immediately to extensionSettings (debounced write to disk)
  syncBookRegistry(bookMeta, bookMeta.recoveryIndex?.length || 0, ctx);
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
/* IndexedDB Media Store (for covers & BaiBai-Image generated illustrations)  */
/* -------------------------------------------------------------------------- */

const memoryAssetFallback = new Map();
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
