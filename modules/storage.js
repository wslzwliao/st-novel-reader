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
const IDB_VERSION = 1;
const IDB_STORE = 'assets';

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
  activeImageAdapterId: 'auto', // 'auto' | '<providerId>' | 'none'
  backgroundGenerate: true,
  selectedStylePresetId: 'none',
  defaultCharacterIds: [],
  stylePresets: DEFAULT_STYLE_PRESETS.map((p) => ({ ...p })),
  writeLegacyMarker: false, // OFF by default so message.mes stays 100% pure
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

  const charId = ctx?.characterId ?? ctx?.this_chid ?? null;
  const chatId =
    (typeof ctx?.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : null) ||
    ctx?.chatId ||
    ctx?.chat_file ||
    null;
  const charName =
    ctx?.characters?.[charId]?.name ||
    ctx?.name2 ||
    '';

  settings.books[chatKey] = {
    bookId: bookMeta.bookId,
    chatKey,
    characterId: charId,
    characterName: charName,
    chatId,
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
 * Remove a book entry from the bookshelf registry without deleting any SillyTavern chat messages.
 */
export function removeBookFromRegistry(chatKey, ctx = getSTContext()) {
  if (!chatKey) return false;
  const settings = ensureExtensionSettings(ctx);
  if (!settings.books || !(chatKey in settings.books)) return false;
  delete settings.books[chatKey];
  saveExtensionSettings(ctx);
  return true;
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
/* IndexedDB Media Store (for covers & generated illustrations)               */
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
