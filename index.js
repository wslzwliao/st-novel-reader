/**
 * st-novel-reader v1.2.0 — Standalone SillyTavern Novel Reader Extension
 *
 * Features:
 *  - Bookshelf & unified full Settings Hub (default entry)
 *  - Seamless 3-chapter continuous scroll window (zero jump on append/trim)
 *  - Flicker-free CSS multi-column slide pagination (is-measuring + stride + fragment count)
 *  - Current-screen / current-page auto-capture, native text selection mini-bubble,
 *    and double-click / double-tap paragraph selection modal
 *  - Native event-driven st-chatu8 (damoshen123/st-chatu8) integration with
 *    simple mode / plugin preset mode switching, inline paragraph anchoring,
 *    redraw, tag modify, and ‹ / › version history switching
 *  - TXT (auto encoding) & zero-dependency EPUB import
 *  - Manual update checker & updater targeting `main` branch
 */

import {
  DEFAULT_CHAPTER_PATTERNS,
  mergeChapterWithNext,
  removePreviewChapter,
  renameChapter,
  splitChapterAtOffset,
} from './modules/chapter-parser.js';
import { addBookmark, listBookmarks, removeBookmark } from './modules/bookmarks.js';
import {
  CHATU8_PROVIDER_ID,
  enqueueBackgroundTask,
  generateChapterIllustration,
  getActiveProviderStatus,
  getAllBookIllustrations,
  getAvailableImageProviders,
  getChapterIllustrations,
  getPendingGenerationCount,
  getProviderInventory,
  initChatu8Listener,
  isQueueRateLimitPaused,
  redrawChapterIllustration,
  registerImageProvider,
  removeChapterIllustration,
  resolveActiveImageProvider,
  switchIllustrationVersion,
} from './modules/image-provider.js';
import {
  clearLogs,
  formatLogsAsText,
  getLogs,
  logDebug,
  logError,
  logInfo,
  logWarn,
} from './modules/logger.js';
import {
  DEFAULT_SIMPLE_PROMPT_TEMPLATE,
  buildEditablePromptOutput,
  formatPromptForSlashFallback,
  generateTagPlanFromProse,
  looksLikeRawProse,
  modifyTagWithChatu8,
  parseEditablePromptText,
} from './modules/prompt-builder.js';
import {
  buildImportPreview,
  commitImportToChat,
  detectDuplicateImport,
  loadNovelSource,
} from './modules/importer.js';
import {
  emit,
  listAdapters,
  listToolbarActions,
  off,
  on,
  registerAdapter,
  registerToolbarAction,
} from './modules/integrations.js';
import {
  applyReaderThemeVariables,
  extractChaptersFromChat,
  flushPendingProgressSave,
  renderChapterTextSafely,
  scheduleProgressSave,
} from './modules/reader.js';
import {
  DEFAULT_STYLE_PRESETS,
  computeBookCharSnapshotBeforeChapter,
  deleteBookBackup,
  ensureBookMetadata,
  ensureExtensionSettings,
  formatCharEntryTag,
  getBookBackup,
  getCurrentChatKey,
  getEventTypes,
  getLegacyChatKey,
  getSTContext,
  getSavedProgressFallback,
  listBookBackups,
  pickLatestProgress,
  removeBookFromRegistry,
  removeManualBookCharacter,
  saveCurrentChat,
  syncBookRegistry,
  updateReaderSettings,
  upsertManualBookCharacter,
} from './modules/storage.js';
import {
  checkRemoteUpdate,
  getLocalVersion,
  triggerExtensionUpdate,
} from './modules/updater.js';
import { mountSettingsPanel } from './ui/settings.js';

const EXTENSION_BASE_URL = new URL('.', import.meta.url).href;
const SLIDE_GAP = 32; // Must stay synced with column-gap in style.css

const state = {
  isOpen: false,
  view: 'hub', // 'hub' | 'reader'
  hubTab: 'bookshelf', // 'bookshelf' | 'settings'
  menuVisible: false,

  chapters: [],
  currentIndex: 0,
  activeBookKey: null,
  activeBookMeta: null,
  usingLocalBackup: false,
  tocFilter: '',
  activeDrawer: null, // 'toc' | 'settings' | 'gallery' | 'bookmarks' | null

  // Seamless scroll window state
  scrollWindowStart: 0,
  scrollWindowEnd: 0,
  scrollChapterMap: new Map(), // chapterIndex -> { chapter, lines, illustrations }
  scrollBusy: false,
  lastScrollProgressSaveAt: 0,

  // Slide pagination state
  slideIllustrations: [],
  slideLines: [],
  pageIndex: 0,
  totalPages: 1,
  pageWidth: 0,
  pendingLastPage: false,

  // Media / gallery
  bookIllustrations: [],
  collapsedParas: new Set(),
  lightboxItem: null,

  // Selection modal ("选取正文")
  selChapterIndex: 0,
  selAnchorIdx: 0,
  selPageIndices: [], // visible paragraph indices captured from current screen/page
  selUnits: [],
  selStart: 0,
  selEnd: 0,
  selPreset: 'page', // 'page' | 'context' | 'current' | 'chapter'
  selCharIds: new Set(),
  selAvailableChars: [],
  selOverridePrompt: '',
  selRawProse: '',
  selGeneratedResult: null,
  activeGenAbort: null,
  activeGenBusy: false,

  // Auto-prefetch state (deduped per session)
  prefetchedChapterIds: new Set(),
  prefetchedPageBuckets: new Set(),
  pageFlipCounter: 0,

  // Native selection bubble
  bubbleInfo: null, // { chapterIndex, paraIdx, text }

  // Import session
  importSession: null,
  splitTargetIndex: null,

  // Drag / double-tap tracking
  tapTimer: null,
  lastTap: { time: 0, x: 0, y: 0 },
  touchStart: null,
  toastTimer: null,
  scrollAdjustIgnore: false,
};

let rootEl = null;
let templateLoaded = false;

/* -------------------------------------------------------------------------- */
/* Bootstrap & DOM mounting                                                   */
/* -------------------------------------------------------------------------- */

async function ensureMounted() {
  if (templateLoaded && rootEl) return rootEl;
  const htmlUrl = new URL('./ui/reader.html', EXTENSION_BASE_URL).href;
  const res = await fetch(htmlUrl, { cache: 'no-store' });
  if (!res.ok) throw new Error(`加载阅读器模板失败（HTTP ${res.status}）`);
  const html = await res.text();
  const holder = document.createElement('div');
  holder.innerHTML = html.trim();
  rootEl = holder.querySelector('#stnr-root');
  if (!rootEl) throw new Error('阅读器模板缺少 #stnr-root 节点。');
  document.body.appendChild(rootEl);
  templateLoaded = true;
  bindEvents();
  refreshExternalToolbarActions();
  syncVersionLabels();
  return rootEl;
}

function mountFloatingEntry() {
  if (document.getElementById('stnr-floating-entry')) return;
  const btn = document.createElement('button');
  btn.id = 'stnr-floating-entry';
  btn.type = 'button';
  btn.className = 'stnr-floating-entry';
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg><span>阅读器</span>';
  btn.addEventListener('click', () => {
    const pref = ensureExtensionSettings().reader.entryTarget;
    if (pref === 'reader') openReader();
    else openHub('bookshelf');
  });
  const settings = ensureExtensionSettings();
  btn.hidden = settings.reader.showEntryButton === false;
  document.body.appendChild(btn);
}

/* -------------------------------------------------------------------------- */
/* Hub (Bookshelf + Unified Full Settings)                                    */
/* -------------------------------------------------------------------------- */

export async function openHub(tab = 'bookshelf') {
  if (state.isOpen && state.view === 'reader' && state.chapters.length > 0) {
    saveCurrentProgressNow(true);
  }
  await ensureMounted();
  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);
  applyReaderThemeVariables(rootEl, settings.reader);

  state.isOpen = true;
  state.view = 'hub';
  state.hubTab = tab === 'settings' ? 'settings' : 'bookshelf';
  rootEl.hidden = false;
  document.documentElement.classList.add('stnr-lock-scroll');

  hideSelectionBubble();
  setMenuVisible(false);
  closeDrawer();

  rootEl.querySelector('#stnr-hub').hidden = false;
  rootEl.querySelector('#stnr-canvas').hidden = true;

  switchHubTab(state.hubTab);
}

export async function openReader(explicitLocalKey = null) {
  await ensureMounted();
  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);
  applyReaderThemeVariables(rootEl, settings.reader);
  syncAllSettingsControls(settings.reader);

  state.isOpen = true;
  state.view = 'reader';
  rootEl.hidden = false;
  document.documentElement.classList.add('stnr-lock-scroll');

  rootEl.querySelector('#stnr-hub').hidden = true;
  rootEl.querySelector('#stnr-canvas').hidden = false;
  setMenuVisible(false);
  closeDrawer();

  await reloadBookAndRestore(explicitLocalKey);
  emit('reader:opened', { bookMeta: state.activeBookMeta || ensureBookMetadata(ctx), chapterCount: state.chapters.length });
}

export function closeAll() {
  if (!rootEl) return;
  if (state.isOpen && state.view === 'reader' && state.chapters.length > 0) {
    saveCurrentProgressNow(true);
  }
  hideSelectionBubble();
  setMenuVisible(false);
  closeDrawer();
  closeSelectionModal();
  closeImportModal();
  closeLightbox();
  rootEl.hidden = true;
  state.isOpen = false;
  document.documentElement.classList.remove('stnr-lock-scroll');
  emit('reader:closed', {});
}

function switchHubTab(tab) {
  state.hubTab = tab === 'settings' ? 'settings' : 'bookshelf';
  rootEl.querySelector('#stnr-hub-tab-bookshelf').classList.toggle('is-active', state.hubTab === 'bookshelf');
  rootEl.querySelector('#stnr-hub-tab-settings').classList.toggle('is-active', state.hubTab === 'settings');
  rootEl.querySelector('#stnr-hub-pane-bookshelf').hidden = state.hubTab !== 'bookshelf';
  rootEl.querySelector('#stnr-hub-pane-settings').hidden = state.hubTab !== 'settings';

  if (state.hubTab === 'bookshelf') {
    renderBookshelf();
  } else {
    syncAllSettingsControls(ensureExtensionSettings().reader);
    renderStylePresetsList();
    refreshHubProvidersUI();
  }
}

async function renderBookshelf() {
  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);
  const currentKey = getCurrentChatKey(ctx);
  const legacyKey = getLegacyChatKey(ctx);

  // Ensure current chat appears if it contains chapters even if registry hasn't been written yet
  const currentChapters = extractChaptersFromChat(ctx);
  if (currentChapters.length > 0 && currentKey) {
    const meta = ensureBookMetadata(ctx);
    syncBookRegistry(meta, currentChapters.length, ctx, false, currentKey);
  }

  // Merge extensionSettings registry with IndexedDB backups so imported books never disappear
  const mergedMap = new Map();
  for (const [k, b] of Object.entries(settings.books || {})) {
    if (!b || !k) continue;
    mergedMap.set(k, { ...b, chatKey: k });
  }
  const backups = await listBookBackups();
  for (const bk of backups) {
    const key = bk.chatKey || bk.id;
    if (!key) continue;
    const prev = mergedMap.get(key) || {};
    mergedMap.set(key, {
      ...prev,
      bookId: bk.bookId || prev.bookId || bk.bookMeta?.bookId,
      chatKey: key,
      characterId: bk.characterId ?? prev.characterId ?? null,
      characterAvatar: bk.characterAvatar || prev.characterAvatar || '',
      characterName: bk.characterName || prev.characterName || '',
      chatId: bk.chatId || prev.chatId || null,
      title: bk.title || prev.title || bk.bookMeta?.title || '未命名书籍',
      author: bk.author || prev.author || bk.bookMeta?.author || '',
      chapterCount: Math.max(Number(prev.chapterCount || 0), Array.isArray(bk.chapters) ? bk.chapters.length : 0),
      isLocalOnly: Boolean(bk.isLocalOnly || prev.isLocalOnly),
      hasLocalBackup: true,
      progress: pickLatestProgress(prev.progress, bk.bookMeta?.progress, getSavedProgressFallback(key)) || prev.progress || {},
      updatedAt: prev.updatedAt || bk.updatedAt || new Date().toISOString(),
    });
  }

  const grid = rootEl.querySelector('#stnr-bookshelf-grid');
  const empty = rootEl.querySelector('#stnr-bookshelf-empty');
  const countLabel = rootEl.querySelector('#stnr-bookshelf-count');
  grid.textContent = '';

  const books = Array.from(mergedMap.values()).sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')),
  );
  countLabel.textContent = `${books.length} 本`;

  if (books.length === 0) {
    empty.hidden = false;
    return;
  }
  empty.hidden = true;

  for (const book of books) {
    const isCurrent = book.chatKey === currentKey || (legacyKey && book.chatKey === legacyKey);
    const chCount = Math.max(0, Number(book.chapterCount || 0));
    const latestProg = pickLatestProgress(book.progress, getSavedProgressFallback(book.chatKey), book.bookId ? getSavedProgressFallback(book.bookId) : null) || {};
    const curIdx = Math.max(0, Number(latestProg.chapterIndex || 0));
    const chPct = chCount > 0 ? Math.min(100, Math.round(((curIdx + 1) / chCount) * 100)) : 0;
    const pageLabel =
      typeof latestProg.pageIndex === 'number' && typeof latestProg.totalPages === 'number' && latestProg.totalPages > 0
        ? ` · 第 ${latestProg.pageIndex + 1}/${latestProg.totalPages} 页`
        : typeof latestProg.scrollRatio === 'number' && latestProg.scrollRatio > 0
          ? ` · 本章 ${Math.round(latestProg.scrollRatio * 100)}%`
          : '';

    const card = document.createElement('article');
    card.className = `stnr-book-card${isCurrent ? ' is-current' : ''}`;

    const head = document.createElement('div');
    head.className = 'stnr-book-card-head';
    const title = document.createElement('h3');
    title.className = 'stnr-book-card-title';
    title.textContent = book.title || '未命名书籍';
    head.appendChild(title);
    if (isCurrent) {
      const badge = document.createElement('span');
      badge.className = 'stnr-book-badge';
      badge.textContent = '当前聊天';
      head.appendChild(badge);
    } else if (book.isLocalOnly) {
      const badge = document.createElement('span');
      badge.className = 'stnr-book-badge';
      badge.textContent = '本地书架';
      head.appendChild(badge);
    }

    const meta = document.createElement('div');
    meta.className = 'stnr-book-meta stnr-num';
    const lines = [];
    if (book.author) lines.push(`作者：${book.author}`);
    lines.push(chCount > 0 ? `第 ${Math.min(curIdx + 1, chCount)} / ${chCount} 章${pageLabel}` : '暂无章节');
    if (book.characterName) lines.push(`角色：${book.characterName}`);
    meta.textContent = lines.join(' · ');

    const bar = document.createElement('div');
    bar.className = 'stnr-book-progress-bar';
    const fill = document.createElement('div');
    fill.className = 'stnr-book-progress-fill';
    fill.style.width = `${chPct}%`;
    bar.appendChild(fill);
    meta.appendChild(bar);

    const actions = document.createElement('div');
    actions.className = 'stnr-book-card-actions';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'stnr-btn stnr-btn-primary';
    openBtn.textContent = isCurrent ? '继续阅读' : '打开本书';
    openBtn.addEventListener('click', () => handleOpenBookFromShelf(book));

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'stnr-text-btn';
    rmBtn.textContent = '移除记录';
    rmBtn.addEventListener('click', async () => {
      removeBookFromRegistry(book.chatKey, getSTContext());
      await deleteBookBackup(book.chatKey);
      await renderBookshelf();
      showToast('已从书架移除（未删除酒馆聊天记录）');
    });

    actions.append(openBtn, rmBtn);
    card.append(head, meta, actions);
    grid.appendChild(card);
  }
}

function findCharacterIndexForBook(book, ctx) {
  const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
  if (book.characterAvatar) {
    const idx = chars.findIndex((c) => c?.avatar === book.characterAvatar);
    if (idx >= 0) return idx;
  }
  if (book.characterName) {
    const idx = chars.findIndex((c) => c?.name === book.characterName);
    if (idx >= 0) return idx;
  }
  if (book.characterId !== null && book.characterId !== undefined && chars[book.characterId]) {
    return book.characterId;
  }
  return -1;
}

async function handleOpenBookFromShelf(book) {
  const ctx = getSTContext();
  const currentKey = getCurrentChatKey(ctx);
  const legacyKey = getLegacyChatKey(ctx);

  if (!book) {
    await openReader();
    return;
  }

  // Standalone local-only book saved directly to IndexedDB
  if (book.isLocalOnly || String(book.chatKey || '').startsWith('local:')) {
    await openReader(book.chatKey);
    return;
  }

  // Already on the matching SillyTavern chat
  if (book.chatKey === currentKey || (legacyKey && book.chatKey === legacyKey)) {
    const liveChapters = extractChaptersFromChat(ctx);
    if (liveChapters.length > 0) {
      await openReader();
      return;
    }
    const backup = await getBookBackup(book.chatKey);
    if (backup?.chapters?.length) {
      showToast('已从本地备份恢复本书');
      await openReader(book.chatKey);
      return;
    }
    await openReader();
    return;
  }

  // Attempt automatic SillyTavern character & chat switch, waiting for chat load
  const targetCharIdx = findCharacterIndexForBook(book, ctx);
  if (ctx && targetCharIdx >= 0 && typeof ctx.selectCharacterById === 'function') {
    try {
      await ctx.selectCharacterById(targetCharIdx, { switchMenu: false });
      if (book.chatId && typeof ctx.openCharacterChat === 'function') {
        await ctx.openCharacterChat(book.chatId);
      }
      // Wait up to 2s for SillyTavern to populate ctx.chat
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const freshCtx = getSTContext();
        const chs = extractChaptersFromChat(freshCtx);
        if (chs.length > 0 && (getCurrentChatKey(freshCtx) === book.chatKey || getLegacyChatKey(freshCtx) === book.chatKey || !book.chatId)) {
          await openReader();
          return;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
    } catch {
      // Fall through to IndexedDB backup below
    }
  }

  // Seamless fallback to IndexedDB backup so the novel is always readable
  const backup = await getBookBackup(book.chatKey);
  if (backup?.chapters?.length) {
    showToast('已从本地书架备份打开本书');
    await openReader(book.chatKey);
    return;
  }

  const targetHint = book.characterName || book.title || '对应角色';
  showToast(`请先在酒馆切换到角色「${targetHint}」的聊天后再打开本书`);
}

/* -------------------------------------------------------------------------- */
/* Book Loading & Seamless Scroll / Flicker-Free Slide Rendering              */
/* -------------------------------------------------------------------------- */

function getCurrentProgressPayload() {
  const ch = state.chapters[state.currentIndex];
  if (!ch) return null;
  const settings = ensureExtensionSettings().reader;
  if (settings.pageTurnMode === 'slide') {
    const total = Math.max(1, state.totalPages);
    const ratio = total > 1 ? state.pageIndex / (total - 1) : 0;
    return {
      chapterIndex: state.currentIndex,
      chapterId: ch.chapterId,
      pageIndex: state.pageIndex,
      totalPages: total,
      pageRatio: ratio,
      scrollRatio: ratio,
      scrollTop: 0,
    };
  }
  const vp = rootEl?.querySelector('#stnr-scroll-viewport');
  const sec = rootEl?.querySelector(`.stnr-scroll-chapter[data-chapter-index="${state.currentIndex}"]`);
  let localTop = 0;
  let localRatio = 0;
  if (vp && sec) {
    localTop = Math.max(0, vp.scrollTop - sec.offsetTop);
    const localMax = Math.max(0, sec.offsetHeight - vp.clientHeight);
    localRatio = localMax > 0 ? Math.min(1, localTop / localMax) : 0;
  }
  return {
    chapterIndex: state.currentIndex,
    chapterId: ch.chapterId,
    scrollTop: Math.round(localTop),
    scrollRatio: localRatio,
    pageRatio: localRatio,
  };
}

function saveCurrentProgressNow(immediate = false, explicitPatch = null) {
  const patch = explicitPatch || getCurrentProgressPayload();
  if (!patch) return;
  const ctx = getSTContext();
  const key = state.usingLocalBackup ? state.activeBookKey : state.activeBookKey || getCurrentChatKey(ctx);
  scheduleProgressSave(patch, ctx, immediate, key, state.chapters.length);
  if (state.activeBookMeta) {
    state.activeBookMeta.progress = {
      ...(state.activeBookMeta.progress || {}),
      ...patch,
      updatedAt: new Date().toISOString(),
    };
  }
}

async function reloadBookAndRestore(explicitBackupKey = null) {
  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);
  const currentKey = getCurrentChatKey(ctx);
  const legacyKey = getLegacyChatKey(ctx);

  state.usingLocalBackup = false;
  let bookMeta = ensureBookMetadata(ctx);
  let chapters = [];
  let activeKey = currentKey;

  if (explicitBackupKey) {
    const backup = await getBookBackup(explicitBackupKey);
    if (backup?.chapters?.length) {
      chapters = backup.chapters;
      bookMeta = backup.bookMeta || {
        ...bookMeta,
        bookId: backup.bookId || bookMeta.bookId,
        title: backup.title || bookMeta.title,
        author: backup.author || '',
        isLocalOnly: Boolean(backup.isLocalOnly),
        progress: backup.bookMeta?.progress || {},
      };
      activeKey = explicitBackupKey;
      state.usingLocalBackup = true;
    }
  }

  if (!state.usingLocalBackup) {
    chapters = extractChaptersFromChat(ctx);
    // If current chat is empty, check if an IndexedDB backup matches this exact chat key
    if (chapters.length === 0 && currentKey) {
      const backup = (await getBookBackup(currentKey)) || (legacyKey ? await getBookBackup(legacyKey) : null);
      if (backup?.chapters?.length) {
        chapters = backup.chapters;
        bookMeta = backup.bookMeta || bookMeta;
        activeKey = backup.chatKey || backup.id || currentKey;
        state.usingLocalBackup = true;
      }
    }
  }

  state.activeBookKey = activeKey;
  state.activeBookMeta = bookMeta;
  state.chapters = chapters;
  state.bookIllustrations = (await getAllBookIllustrations(ctx)).filter((i) => Boolean(i.dataUrl));

  rootEl.querySelector('#stnr-book-title').textContent = bookMeta.title || '未命名书籍';
  updateBookmarkCount();
  updateGalleryCountLabel();
  updatePendingBadge();
  renderToc();

  const emptyEl = rootEl.querySelector('#stnr-empty-state');
  const scrollVp = rootEl.querySelector('#stnr-scroll-viewport');
  const slideVp = rootEl.querySelector('#stnr-slide-viewport');

  if (state.chapters.length === 0) {
    emptyEl.hidden = false;
    scrollVp.hidden = true;
    slideVp.hidden = true;
    rootEl.querySelector('#stnr-current-chapter-indicator').textContent = '0 / 0 章';
    rootEl.querySelector('#stnr-status-title').textContent = '';
    rootEl.querySelector('#stnr-status-progress').textContent = '';
    updateStatusDisplay();
    return;
  }

  emptyEl.hidden = true;
  let targetIdx = 0;
  let restoreScrollTop = 0;
  let restoreScrollRatio = null;
  let restorePageIndex = null;
  let restorePageRatio = null;

  const regBook = settings.books?.[activeKey] || (legacyKey ? settings.books?.[legacyKey] : null);
  const latestProg = pickLatestProgress(
    bookMeta.progress,
    regBook?.progress,
    getSavedProgressFallback(activeKey),
    legacyKey ? getSavedProgressFallback(legacyKey) : null,
    bookMeta.bookId ? getSavedProgressFallback(bookMeta.bookId) : null,
  );

  if (settings.reader.autoRestoreProgress && latestProg) {
    if (latestProg.chapterId) {
      const idx = state.chapters.findIndex((c) => c.chapterId === latestProg.chapterId);
      if (idx >= 0) targetIdx = idx;
    } else if (typeof latestProg.chapterIndex === 'number') {
      targetIdx = Math.max(0, Math.min(state.chapters.length - 1, latestProg.chapterIndex));
    }
    restoreScrollTop = Number(latestProg.scrollTop) || 0;
    restoreScrollRatio =
      typeof latestProg.scrollRatio === 'number'
        ? latestProg.scrollRatio
        : typeof latestProg.pageRatio === 'number'
          ? latestProg.pageRatio
          : null;
    restorePageIndex = typeof latestProg.pageIndex === 'number' ? latestProg.pageIndex : null;
    restorePageRatio =
      typeof latestProg.pageRatio === 'number'
        ? latestProg.pageRatio
        : typeof latestProg.scrollRatio === 'number'
          ? latestProg.scrollRatio
          : null;
  }

  if (!state.usingLocalBackup) {
    syncBookRegistry(bookMeta, state.chapters.length, ctx, false, activeKey);
  }
  await showChapter(targetIdx, {
    scrollTop: restoreScrollTop,
    scrollRatio: restoreScrollRatio,
    targetPageIndex: restorePageIndex,
    targetPageRatio: restorePageRatio,
    skipInitialSave: true,
  });
}

async function fetchChapterData(index) {
  const chapter = state.chapters[index];
  if (!chapter) return null;
  const ctx = getSTContext();
  const illustrations = (await getChapterIllustrations(chapter.chapterId, ctx)).filter((i) => Boolean(i.dataUrl));
  return {
    index,
    chapter,
    lines: String(chapter.content ?? '').split(/\r?\n/),
    illustrations,
  };
}

async function showChapter(
  index,
  { scrollTop = 0, scrollRatio = null, paragraphIndex = null, goToEnd = false, targetPageIndex = null, targetPageRatio = null, skipInitialSave = false } = {},
) {
  if (!state.chapters.length) return;
  const clamped = Math.max(0, Math.min(state.chapters.length - 1, index));
  state.currentIndex = clamped;

  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);
  const chapter = state.chapters[clamped];

  rootEl.querySelector('#stnr-empty-state').hidden = true;
  updateChapterHeaderLabels();

  const isSlide = settings.reader.pageTurnMode === 'slide';
  rootEl.querySelector('#stnr-scroll-viewport').hidden = isSlide;
  rootEl.querySelector('#stnr-slide-viewport').hidden = !isSlide;

  if (isSlide) {
    await renderSlideChapter(clamped, {
      paragraphIndex,
      goToEnd: goToEnd || state.pendingLastPage,
      targetPageIndex,
      targetPageRatio,
    });
    state.pendingLastPage = false;
  } else {
    await renderScrollWindowAround(clamped, { scrollTop, scrollRatio, paragraphIndex });
  }

  if (!skipInitialSave) {
    const patch = isSlide
      ? {
          chapterIndex: clamped,
          chapterId: chapter.chapterId,
          pageIndex: state.pageIndex,
          totalPages: Math.max(1, state.totalPages),
          pageRatio: state.totalPages > 1 ? state.pageIndex / (state.totalPages - 1) : 0,
          scrollRatio: state.totalPages > 1 ? state.pageIndex / (state.totalPages - 1) : 0,
          scrollTop: 0,
        }
      : {
          chapterIndex: clamped,
          chapterId: chapter.chapterId,
          scrollTop: Math.max(0, scrollTop),
          scrollRatio: scrollRatio ?? 0,
          pageRatio: scrollRatio ?? 0,
        };
    saveCurrentProgressNow(false, patch);
  }

  if (state.activeDrawer === 'toc') renderToc();
  emit('chapter:changed', { chapter, index: clamped, bookMeta: state.activeBookMeta || ensureBookMetadata(ctx) });
  scheduleAutoPrefetchNextChapter(clamped);
}

function updateChapterHeaderLabels() {
  const chapter = state.chapters[state.currentIndex];
  if (!chapter) return;
  rootEl.querySelector('#stnr-current-chapter-indicator').textContent =
    `${state.currentIndex + 1} / ${state.chapters.length} 章`;
  rootEl.querySelector('#stnr-status-title').textContent = chapter.title;
  rootEl.querySelector('#stnr-btn-prev').disabled = state.currentIndex <= 0;
  rootEl.querySelector('#stnr-btn-next').disabled = state.currentIndex >= state.chapters.length - 1;
}

/* -------------------------------------------------------------------------- */
/* Seamless Continuous Scroll (Viewport-safe multi-chapter sliding window)    */
/* -------------------------------------------------------------------------- */

const SCROLL_KEEP_RADIUS = 3; // Never trim chapters within ±3 of active chapter
const SCROLL_PRELOAD_PX = 700; // Preload next/prev chapter before reaching edge
const SCROLL_TRIM_BUFFER_PX = 600; // Only trim chapters well outside the viewport

async function renderScrollWindowAround(centerIdx, { scrollTop = 0, scrollRatio = null, paragraphIndex = null } = {}) {
  const stream = rootEl.querySelector('#stnr-scroll-stream');
  const vp = rootEl.querySelector('#stnr-scroll-viewport');
  const settings = ensureExtensionSettings().reader;

  const start = Math.max(0, centerIdx - 1);
  let end = Math.min(state.chapters.length - 1, centerIdx + 2);
  state.scrollWindowStart = start;
  state.scrollWindowEnd = end;
  state.scrollChapterMap.clear();
  stream.textContent = '';

  for (let i = start; i <= end; i++) {
    const data = await fetchChapterData(i);
    if (!data) continue;
    state.scrollChapterMap.set(i, data);
    stream.appendChild(buildChapterArticleElement(data, settings, false));
  }

  // If chapters are short, keep appending until content comfortably exceeds viewport height
  let guard = 0;
  while (
    end < state.chapters.length - 1 &&
    stream.scrollHeight < Math.max(vp.clientHeight, window.innerHeight) + SCROLL_PRELOAD_PX * 1.5 &&
    guard < 6
  ) {
    end++;
    const data = await fetchChapterData(end);
    if (!data) break;
    state.scrollChapterMap.set(end, data);
    stream.appendChild(buildChapterArticleElement(data, settings, false));
    state.scrollWindowEnd = end;
    guard++;
  }

  state.scrollAdjustIgnore = true;
  requestAnimationFrame(() => {
    const section = stream.querySelector(`[data-chapter-index="${centerIdx}"]`);
    if (section) {
      if (paragraphIndex !== null) {
        const para = section.querySelector(`[data-para-index="${paragraphIndex}"]`);
        if (para) {
          para.scrollIntoView({ behavior: 'auto', block: 'center' });
          highlightParagraphTemporarily(para);
        }
      } else if (scrollRatio !== null && section.offsetHeight > vp.clientHeight) {
        vp.scrollTop = section.offsetTop + Math.round(scrollRatio * Math.max(0, section.offsetHeight - vp.clientHeight));
      } else {
        vp.scrollTop = section.offsetTop + Math.max(0, scrollTop);
      }
    }
    updateStatusDisplay();
    setTimeout(() => {
      state.scrollAdjustIgnore = false;
    }, 80);
  });
}

async function handleSeamlessScroll() {
  if (state.scrollAdjustIgnore || !state.chapters.length) return;
  const vp = rootEl.querySelector('#stnr-scroll-viewport');
  const stream = rootEl.querySelector('#stnr-scroll-stream');
  if (!vp || !stream || vp.hidden) return;

  const sections = Array.from(stream.querySelectorAll('.stnr-scroll-chapter'));
  if (!sections.length) return;

  // Determine which chapter currently occupies the upper third of the viewport
  const probeY = vp.scrollTop + Math.min(180, vp.clientHeight * 0.35);
  let activeIdx = state.currentIndex;
  let activeSection = null;
  for (const sec of sections) {
    const top = sec.offsetTop;
    const bottom = top + sec.offsetHeight;
    if (probeY >= top && probeY < bottom) {
      activeIdx = Number(sec.dataset.chapterIndex);
      activeSection = sec;
      break;
    }
  }
  if (!activeSection) {
    activeSection = sections[probeY < sections[0].offsetTop ? 0 : sections.length - 1];
    activeIdx = Number(activeSection.dataset.chapterIndex);
  }

  const chapterChanged = activeIdx !== state.currentIndex;
  if (chapterChanged) {
    state.currentIndex = activeIdx;
    updateChapterHeaderLabels();
    if (state.activeDrawer === 'toc') renderToc();
    emit('chapter:changed', { chapter: state.chapters[activeIdx], index: activeIdx, bookMeta: state.activeBookMeta || ensureBookMetadata() });
  }

  // Throttle progress persistence while actively scrolling so UI never stutters
  const now = Date.now();
  if (chapterChanged || now - state.lastScrollProgressSaveAt >= 250) {
    state.lastScrollProgressSaveAt = now;
    const localTop = Math.max(0, vp.scrollTop - activeSection.offsetTop);
    const localMax = Math.max(0, activeSection.offsetHeight - vp.clientHeight);
    const localRatio = localMax > 0 ? Math.min(1, localTop / localMax) : 0;
    saveCurrentProgressNow(false, {
      chapterIndex: state.currentIndex,
      chapterId: state.chapters[state.currentIndex]?.chapterId,
      scrollTop: Math.round(localTop),
      scrollRatio: localRatio,
      pageRatio: localRatio,
    });
  }
  updateStatusDisplay();

  if (state.scrollBusy) return;

  const settings = ensureExtensionSettings().reader;
  const distToBottom = vp.scrollHeight - (vp.scrollTop + vp.clientHeight);
  const distToTop = vp.scrollTop;

  const needAppend =
    state.scrollWindowEnd < state.chapters.length - 1 &&
    (distToBottom < SCROLL_PRELOAD_PX || activeIdx >= state.scrollWindowEnd - 1);
  const needPrepend =
    state.scrollWindowStart > 0 &&
    (distToTop < SCROLL_PRELOAD_PX || activeIdx <= state.scrollWindowStart + 1);

  const farTopTrim = state.scrollWindowStart < activeIdx - SCROLL_KEEP_RADIUS;
  const farBottomTrim = state.scrollWindowEnd > activeIdx + SCROLL_KEEP_RADIUS;

  if (!needAppend && !needPrepend && !farTopTrim && !farBottomTrim) return;

  state.scrollBusy = true;
  try {
    // Anchor strictly to the active chapter's offsetTop so scrollTop never drifts or locks
    const getAnchorTop = () => {
      const el = stream.querySelector(`[data-chapter-index="${activeIdx}"]`);
      return el ? el.offsetTop : null;
    };

    // 1. Append upcoming chapters smoothly (even multiple short chapters in one pass)
    let appended = 0;
    while (
      state.scrollWindowEnd < state.chapters.length - 1 &&
      appended < 2 &&
      (vp.scrollHeight - (vp.scrollTop + vp.clientHeight) < SCROLL_PRELOAD_PX ||
        activeIdx >= state.scrollWindowEnd - 1)
    ) {
      const nextIdx = state.scrollWindowEnd + 1;
      const data = await fetchChapterData(nextIdx);
      if (!data) break;
      state.scrollChapterMap.set(nextIdx, data);
      stream.appendChild(buildChapterArticleElement(data, settings, false));
      state.scrollWindowEnd = nextIdx;
      appended++;
    }

    // 2. Prepend previous chapter with exact anchor offsetTop compensation
    if (
      state.scrollWindowStart > 0 &&
      (vp.scrollTop < SCROLL_PRELOAD_PX || activeIdx <= state.scrollWindowStart + 1)
    ) {
      const prevIdx = state.scrollWindowStart - 1;
      const data = await fetchChapterData(prevIdx);
      if (data) {
        const beforeTop = getAnchorTop();
        state.scrollChapterMap.set(prevIdx, data);
        stream.prepend(buildChapterArticleElement(data, settings, false));
        const afterTop = getAnchorTop();
        state.scrollWindowStart = prevIdx;
        if (beforeTop !== null && afterTop !== null && afterTop !== beforeTop) {
          state.scrollAdjustIgnore = true;
          vp.scrollTop += afterTop - beforeTop;
          requestAnimationFrame(() => {
            state.scrollAdjustIgnore = false;
          });
        }
      }
    }

    // 3. Only trim far-off chapters that are STRICTLY offscreen (never trim visible chapters!)
    while (state.scrollWindowStart < activeIdx - SCROLL_KEEP_RADIUS) {
      const first = stream.querySelector(`[data-chapter-index="${state.scrollWindowStart}"]`);
      if (!first) {
        state.scrollChapterMap.delete(state.scrollWindowStart);
        state.scrollWindowStart++;
        continue;
      }
      const firstBottom = first.offsetTop + first.offsetHeight;
      if (firstBottom > vp.scrollTop - SCROLL_TRIM_BUFFER_PX) break;
      const beforeTop = getAnchorTop();
      first.remove();
      const afterTop = getAnchorTop();
      if (beforeTop !== null && afterTop !== null && afterTop !== beforeTop) {
        state.scrollAdjustIgnore = true;
        vp.scrollTop = Math.max(0, vp.scrollTop + (afterTop - beforeTop));
        requestAnimationFrame(() => {
          state.scrollAdjustIgnore = false;
        });
      }
      state.scrollChapterMap.delete(state.scrollWindowStart);
      state.scrollWindowStart++;
    }

    while (state.scrollWindowEnd > activeIdx + SCROLL_KEEP_RADIUS) {
      const last = stream.querySelector(`[data-chapter-index="${state.scrollWindowEnd}"]`);
      if (!last) {
        state.scrollChapterMap.delete(state.scrollWindowEnd);
        state.scrollWindowEnd--;
        continue;
      }
      if (last.offsetTop < vp.scrollTop + vp.clientHeight + SCROLL_TRIM_BUFFER_PX) break;
      last.remove();
      state.scrollChapterMap.delete(state.scrollWindowEnd);
      state.scrollWindowEnd--;
    }
  } finally {
    state.scrollBusy = false;
  }
}

/* -------------------------------------------------------------------------- */
/* Flicker-Free Slide Pagination (yuedu-aligned stride + fragment measure)    */
/* -------------------------------------------------------------------------- */

async function renderSlideChapter(
  index,
  { paragraphIndex = null, goToEnd = false, targetPageIndex = null, targetPageRatio = null } = {},
) {
  const cols = rootEl.querySelector('#stnr-slide-columns');
  const vp = rootEl.querySelector('#stnr-slide-viewport');
  const settings = ensureExtensionSettings().reader;
  const data = await fetchChapterData(index);
  if (!data || !cols || !vp) return;

  state.slideLines = data.lines;
  state.slideIllustrations = data.illustrations;

  // Hide and disable CSS transition BEFORE replacing DOM so old page never flashes
  cols.classList.add('is-measuring');
  cols.style.transform = 'translate3d(0, 0, 0)';
  cols.textContent = '';

  const inner = buildChapterArticleElement(data, settings, true);
  // Move children directly into multi-column container so break-inside works properly
  while (inner.firstChild) {
    cols.appendChild(inner.firstChild);
  }

  // Wait one frame for fonts/images metrics, measure while hidden, snap offset, reveal
  await new Promise((resolve) => requestAnimationFrame(resolve));
  const w = Math.floor(vp.clientWidth);
  const h = Math.floor(vp.clientHeight - 62);
  if (w > 0 && h > 0) {
    state.pageWidth = w;
    cols.style.width = `${w}px`;
    cols.style.height = `${h}px`;
    cols.style.columnWidth = `${w}px`;
    cols.style.columnGap = `${SLIDE_GAP}px`;

    // Force synchronous layout while hidden
    void cols.offsetHeight;
    state.totalPages = measureAccurateSlidePages(cols, w, SLIDE_GAP);

    if (paragraphIndex !== null) {
      const target = cols.querySelector(`[data-para-index="${paragraphIndex}"]`);
      if (target) {
        const stride = w + SLIDE_GAP;
        const relLeft = getElementOffsetX(target, cols);
        state.pageIndex = Math.max(0, Math.min(state.totalPages - 1, Math.floor(Math.max(0, relLeft) / stride)));
      } else {
        state.pageIndex = 0;
      }
    } else if (goToEnd) {
      state.pageIndex = Math.max(0, state.totalPages - 1);
    } else if (typeof targetPageIndex === 'number' && targetPageIndex >= 0) {
      state.pageIndex = Math.max(0, Math.min(state.totalPages - 1, Math.round(targetPageIndex)));
    } else if (typeof targetPageRatio === 'number' && targetPageRatio > 0) {
      state.pageIndex = Math.max(0, Math.min(state.totalPages - 1, Math.round(targetPageRatio * Math.max(0, state.totalPages - 1))));
    } else {
      state.pageIndex = 0;
    }

    const stride = w + SLIDE_GAP;
    cols.style.transform = `translate3d(${-(state.pageIndex * stride)}px, 0, 0)`;
  }

  void cols.offsetHeight;
  requestAnimationFrame(() => {
    cols.classList.remove('is-measuring');
    updateStatusDisplay();
  });
}

function getElementOffsetX(el, container) {
  const elRect = el.getBoundingClientRect();
  const cRect = container.getBoundingClientRect();
  return elRect.left - cRect.left;
}

function measureAccurateSlidePages(colEl, pageWidth, gap) {
  const stride = pageWidth + gap;
  const scrollBased = Math.max(1, Math.ceil((colEl.scrollWidth + gap - 2) / stride));
  const targets = colEl.querySelectorAll('.stnr-chapter-header, [data-para-index], .stnr-ill-card');
  if (!targets.length) return scrollBased;

  const colLeft = colEl.getBoundingClientRect().left;
  let maxRight = 0;
  for (const el of targets) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const relRight = r.right - colLeft;
    if (relRight > maxRight) maxRight = relRight;
  }
  if (maxRight <= 0) return scrollBased;
  const measured = Math.max(1, Math.ceil((maxRight - 4) / stride));
  return Math.min(scrollBased, measured);
}

function recomputeSlidePagesKeepingAnchor() {
  const vp = rootEl?.querySelector('#stnr-slide-viewport');
  const cols = rootEl?.querySelector('#stnr-slide-columns');
  if (!vp || !cols || vp.hidden) return;
  const w = Math.floor(vp.clientWidth);
  const h = Math.floor(vp.clientHeight - 62);
  if (w <= 0 || h <= 0) return;

  cols.classList.add('is-measuring');
  state.pageWidth = w;
  cols.style.width = `${w}px`;
  cols.style.height = `${h}px`;
  cols.style.columnWidth = `${w}px`;
  cols.style.columnGap = `${SLIDE_GAP}px`;
  void cols.offsetHeight;

  state.totalPages = measureAccurateSlidePages(cols, w, SLIDE_GAP);
  state.pageIndex = Math.max(0, Math.min(state.totalPages - 1, state.pageIndex));
  const stride = w + SLIDE_GAP;
  cols.style.transform = `translate3d(${-(state.pageIndex * stride)}px, 0, 0)`;
  void cols.offsetHeight;
  requestAnimationFrame(() => {
    cols.classList.remove('is-measuring');
    updateStatusDisplay();
  });
}

function setSlidePage(idx, { immediateSave = false } = {}) {
  const prev = state.pageIndex;
  const next = Math.max(0, Math.min(state.totalPages - 1, idx));
  state.pageIndex = next;
  applySlideOffset(0, false);
  updateStatusDisplay();
  saveCurrentProgressNow(immediateSave);
  if (next !== prev) maybeAutoPrefetchOnPageFlip();
}

function applySlideOffset(dx, dragging) {
  const cols = rootEl?.querySelector('#stnr-slide-columns');
  if (!cols) return;
  cols.classList.toggle('is-dragging', Boolean(dragging));
  const stride = state.pageWidth + SLIDE_GAP;
  const base = -(state.pageIndex * stride);
  cols.style.transform = `translate3d(${base + dx}px, 0, 0)`;
}

function flipSlidePage(delta) {
  setMenuVisible(false);
  if (delta > 0) {
    if (state.pageIndex < state.totalPages - 1) {
      setSlidePage(state.pageIndex + 1);
    } else if (state.currentIndex < state.chapters.length - 1) {
      showChapter(state.currentIndex + 1, { goToEnd: false });
    }
  } else {
    if (state.pageIndex > 0) {
      setSlidePage(state.pageIndex - 1);
    } else if (state.currentIndex > 0) {
      state.pendingLastPage = true;
      showChapter(state.currentIndex - 1, { goToEnd: true });
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Shared Chapter DOM Builder                                                 */
/* -------------------------------------------------------------------------- */

function buildChapterArticleElement(data, readerSettings, isSlide) {
  const { index, chapter, lines, illustrations } = data;
  const article = document.createElement('article');
  article.className = isSlide ? 'stnr-slide-article' : 'stnr-scroll-chapter';
  article.dataset.chapterIndex = String(index);
  article.dataset.chapterId = chapter.chapterId;

  const headerEl = document.createElement('header');
  headerEl.className = 'stnr-chapter-header';
  const metaEl = document.createElement('div');
  metaEl.className = 'stnr-chapter-meta stnr-num';
  metaEl.textContent = `第 ${index + 1} / ${state.chapters.length} 章 · ${chapter.charCount.toLocaleString()} 字`;
  const titleEl = document.createElement('h1');
  titleEl.className = 'stnr-chapter-title';
  titleEl.textContent = chapter.title;
  headerEl.append(metaEl, titleEl);
  article.appendChild(headerEl);

  const byPara = new Map();
  const chapterLevel = [];
  if (readerSettings.showIllustrations !== false) {
    for (const ill of illustrations) {
      if (typeof ill.paragraphIndex === 'number' && ill.paragraphIndex >= 0) {
        let anchor = ill.paragraphIndex;
        // If anchor points to an empty or out-of-range line, walk back to the nearest non-empty line
        if (anchor >= lines.length || !lines[anchor]?.length) {
          let found = -1;
          for (let k = Math.min(anchor, lines.length - 1); k >= 0; k--) {
            if (lines[k]?.length) {
              found = k;
              break;
            }
          }
          anchor = found;
        }
        if (anchor >= 0) {
          if (!byPara.has(anchor)) byPara.set(anchor, []);
          byPara.get(anchor).push(ill);
        } else {
          chapterLevel.push(ill);
        }
      } else {
        chapterLevel.push(ill);
      }
    }
  }

  if (chapterLevel.length > 0) {
    const chIllWrap = document.createElement('section');
    chIllWrap.className = 'stnr-illustrations';
    for (const ill of chapterLevel) {
      chIllWrap.appendChild(createIllustrationCard(ill, chapter.title, readerSettings.collapseImages));
    }
    article.appendChild(chIllWrap);
  }

  const parasWrap = document.createElement('div');
  parasWrap.className = 'stnr-paragraphs';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length === 0) {
      const gap = document.createElement('div');
      gap.className = 'stnr-blank-line';
      parasWrap.appendChild(gap);
      continue;
    }

    const wrap = document.createElement('div');
    wrap.className = 'stnr-para-block';
    wrap.dataset.paraIndex = String(i);
    wrap.dataset.chapterIndex = String(index);

    const p = document.createElement('p');
    p.className = 'stnr-para';
    renderChapterTextSafely(p, line);
    wrap.appendChild(p);

    wrap.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      hideSelectionBubble();
      openSelectionModal({ chapterIndex: index, anchorParaIdx: i });
    });

    const paraIlls = byPara.get(i);
    if (paraIlls?.length) {
      const holder = document.createElement('div');
      holder.className = 'stnr-para-illustrations';
      for (const ill of paraIlls) {
        holder.appendChild(createIllustrationCard(ill, chapter.title, readerSettings.collapseImages));
      }
      wrap.appendChild(holder);
    }

    parasWrap.appendChild(wrap);
  }

  article.appendChild(parasWrap);
  return article;
}

function createIllustrationCard(ill, chapterTitle, defaultCollapse) {
  const card = document.createElement('figure');
  card.className = 'stnr-ill-card';
  const collapsed = Boolean(defaultCollapse) && !state.collapsedParas.has(ill.id);

  if (collapsed) {
    const bar = document.createElement('button');
    bar.type = 'button';
    bar.className = 'stnr-ill-collapsed';
    bar.textContent = `展开配图 · ${(ill.rawSelection || ill.prompt || chapterTitle).slice(0, 28)}…`;
    bar.addEventListener('click', (e) => {
      e.stopPropagation();
      state.collapsedParas.add(ill.id);
      refreshSingleChapterIllustrations(ill.chapterId);
    });
    card.appendChild(bar);
    return card;
  }

  const img = document.createElement('img');
  img.src = ill.dataUrl;
  img.alt = ill.prompt || chapterTitle;
  img.loading = 'lazy';
  img.addEventListener('click', (e) => {
    e.stopPropagation();
    openLightbox(ill);
  });
  img.addEventListener('load', () => {
    if (ensureExtensionSettings().reader.pageTurnMode === 'slide') {
      recomputeSlidePagesKeepingAnchor();
    }
  });

  const media = document.createElement('div');
  media.className = 'stnr-ill-media';
  media.appendChild(img);

  const verCount = Array.isArray(ill.versions) ? ill.versions.length : 1;
  if (verCount > 1) {
    const curVer = (typeof ill.activeVersionIndex === 'number' ? ill.activeVersionIndex : verCount - 1) + 1;
    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'stnr-ill-side-btn is-prev';
    prevBtn.textContent = '‹';
    prevBtn.title = '上一版';
    prevBtn.setAttribute('aria-label', '上一版');
    prevBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const updated = await switchIllustrationVersion(ill.chapterId, ill.id, { delta: -1 });
      if (updated) await afterIllustrationChanged(ill.chapterId);
    });

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'stnr-ill-side-btn is-next';
    nextBtn.textContent = '›';
    nextBtn.title = '下一版';
    nextBtn.setAttribute('aria-label', '下一版');
    nextBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const updated = await switchIllustrationVersion(ill.chapterId, ill.id, { delta: 1 });
      if (updated) await afterIllustrationChanged(ill.chapterId);
    });

    const verBadge = document.createElement('span');
    verBadge.className = 'stnr-ill-ver-badge stnr-num';
    verBadge.textContent = `${curVer} / ${verCount}`;

    media.append(prevBtn, nextBtn, verBadge);
  }

  const cap = document.createElement('figcaption');
  const txt = document.createElement('span');
  txt.className = 'stnr-ill-caption-text';
  txt.textContent = (ill.rawSelection || ill.prompt || '章节配图').slice(0, 48);

  const actions = document.createElement('div');
  actions.className = 'stnr-ill-card-actions';

  const redrawBtn = document.createElement('button');
  redrawBtn.type = 'button';
  redrawBtn.className = 'stnr-text-btn';
  redrawBtn.textContent = '重绘';
  redrawBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    redrawBtn.disabled = true;
    redrawBtn.textContent = '重绘中';
    try {
      await redrawChapterIllustration(ill.chapterId, ill.id);
      await afterIllustrationChanged(ill.chapterId);
      showToast('已重绘并保留历史版本');
    } catch (err) {
      showToast(`重绘失败：${err?.message || String(err)}`);
    } finally {
      redrawBtn.disabled = false;
      redrawBtn.textContent = '重绘';
    }
  });

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'stnr-text-btn';
  editBtn.textContent = '改词';
  editBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openLightbox(ill, { openModify: true });
  });

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'stnr-text-btn';
  del.textContent = '移除';
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    await removeChapterIllustration(ill.chapterId, ill.id);
    await afterIllustrationChanged(ill.chapterId);
    showToast('已移除配图');
  });

  actions.append(redrawBtn, editBtn, del);
  cap.append(txt, actions);
  card.append(media, cap);
  return card;
}

async function refreshSingleChapterIllustrations(chapterId) {
  const chIdx = state.chapters.findIndex((c) => c.chapterId === chapterId);
  if (chIdx < 0) return;

  const isSlide = ensureExtensionSettings().reader.pageTurnMode === 'slide';
  if (isSlide) {
    if (chIdx === state.currentIndex) {
      await renderSlideChapter(chIdx, { targetPageIndex: state.pageIndex });
    }
    return;
  }

  // In seamless scroll mode, replace ONLY that chapter's DOM node in-place without resetting scrollTop!
  const stream = rootEl.querySelector('#stnr-scroll-stream');
  const vp = rootEl.querySelector('#stnr-scroll-viewport');
  const oldSec = stream?.querySelector(`[data-chapter-index="${chIdx}"]`);
  if (!oldSec || !vp) return;

  const prevScroll = vp.scrollTop;
  const data = await fetchChapterData(chIdx);
  if (!data) return;
  state.scrollChapterMap.set(chIdx, data);
  const nextSec = buildChapterArticleElement(data, ensureExtensionSettings().reader, false);
  state.scrollAdjustIgnore = true;
  oldSec.replaceWith(nextSec);
  vp.scrollTop = prevScroll;
  setTimeout(() => {
    state.scrollAdjustIgnore = false;
  }, 30);
}

async function afterIllustrationChanged(chapterId) {
  state.bookIllustrations = (await getAllBookIllustrations()).filter((i) => Boolean(i.dataUrl));
  updateGalleryCountLabel();
  if (state.activeDrawer === 'gallery') renderGalleryPane();
  await refreshSingleChapterIllustrations(chapterId);
}

function highlightParagraphTemporarily(el) {
  el.classList.add('is-highlighted');
  setTimeout(() => el.classList.remove('is-highlighted'), 1600);
}

/* -------------------------------------------------------------------------- */
/* Capture Visible Paragraphs on Current Screen / Current Page                */
/* -------------------------------------------------------------------------- */

function captureCurrentVisibleParagraphs() {
  const isSlide = ensureExtensionSettings().reader.pageTurnMode === 'slide';
  const result = [];

  if (isSlide) {
    const cols = rootEl.querySelector('#stnr-slide-columns');
    if (!cols || !state.pageWidth) return { chapterIndex: state.currentIndex, indices: [] };
    const stride = state.pageWidth + SLIDE_GAP;
    const winLeft = state.pageIndex * stride - 10;
    const winRight = state.pageIndex * stride + state.pageWidth + 10;
    const colLeft = cols.getBoundingClientRect().left;
    const blocks = cols.querySelectorAll('.stnr-para-block[data-para-index]');
    for (const el of blocks) {
      const r = el.getBoundingClientRect();
      const left = r.left - colLeft;
      const right = r.right - colLeft;
      if (right > winLeft && left < winRight) {
        result.push(Number(el.dataset.paraIndex));
      }
    }
    return { chapterIndex: state.currentIndex, indices: result };
  }

  const vp = rootEl.querySelector('#stnr-scroll-viewport');
  const sec = rootEl.querySelector(`.stnr-scroll-chapter[data-chapter-index="${state.currentIndex}"]`);
  if (!vp || !sec) return { chapterIndex: state.currentIndex, indices: [] };
  const vpRect = vp.getBoundingClientRect();
  const blocks = sec.querySelectorAll('.stnr-para-block[data-para-index]');
  for (const el of blocks) {
    const r = el.getBoundingClientRect();
    if (r.bottom > vpRect.top + 24 && r.top < vpRect.bottom - 24) {
      result.push(Number(el.dataset.paraIndex));
    }
  }
  return { chapterIndex: state.currentIndex, indices: result };
}

/* -------------------------------------------------------------------------- */
/* Floating Mini-Bubble for Native Text Selection                             */
/* -------------------------------------------------------------------------- */

function hideSelectionBubble() {
  const bubble = rootEl?.querySelector('#stnr-selection-bubble');
  if (bubble) bubble.hidden = true;
  state.bubbleInfo = null;
}

function handleNativeSelectionChange() {
  if (!state.isOpen || state.view !== 'reader') return;
  if (!rootEl.querySelector('#stnr-select-modal').hidden) return;
  const sel = window.getSelection();
  const text = sel ? sel.toString().trim() : '';
  if (!sel || sel.isCollapsed || text.length < 2) {
    hideSelectionBubble();
    return;
  }

  const range = sel.getRangeAt(0);
  const startEl =
    range.startContainer.nodeType === 1
      ? range.startContainer
      : range.startContainer.parentElement;
  const endEl =
    range.endContainer.nodeType === 1
      ? range.endContainer
      : range.endContainer.parentElement;
  const canvas = rootEl.querySelector('#stnr-canvas');
  if ((!startEl || !canvas?.contains(startEl)) && (!endEl || !canvas?.contains(endEl))) {
    hideSelectionBubble();
    return;
  }

  const startBlock = startEl?.closest?.('.stnr-para-block') || null;
  let block = endEl?.closest?.('.stnr-para-block') || null;
  if (block && startBlock && block !== startBlock && range.endOffset === 0) {
    let prev = block.previousElementSibling;
    while (prev && !prev.classList?.contains('stnr-para-block')) {
      prev = prev.previousElementSibling;
    }
    if (prev && canvas.contains(prev)) block = prev;
  }
  if (!block) block = startBlock;
  if (!block) {
    const allBlocks = canvas.querySelectorAll('.stnr-para-block');
    for (let i = allBlocks.length - 1; i >= 0; i--) {
      if (range.intersectsNode(allBlocks[i])) {
        block = allBlocks[i];
        break;
      }
    }
  }
  const paraIdx = block ? Number(block.dataset.paraIndex) : null;
  const chapterIndex = block ? Number(block.dataset.chapterIndex) : state.currentIndex;

  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return;

  const bubble = rootEl.querySelector('#stnr-selection-bubble');
  const cx = Math.max(88, Math.min(window.innerWidth - 88, rect.left + rect.width / 2));
  const cy = Math.max(54, rect.top - 10);
  bubble.style.left = `${cx}px`;
  bubble.style.top = `${cy}px`;
  bubble.hidden = false;
  state.bubbleInfo = { chapterIndex, paraIdx, text };
}

/* -------------------------------------------------------------------------- */
/* Status Line, Progress Bar, Overlay Menu & Drawers                          */
/* -------------------------------------------------------------------------- */

function setMenuVisible(visible) {
  state.menuVisible = Boolean(visible);
  rootEl?.classList.toggle('is-menu-open', state.menuVisible);
  const top = rootEl?.querySelector('#stnr-overlay-top');
  const bottom = rootEl?.querySelector('#stnr-overlay-bottom');
  if (top) {
    top.classList.toggle('is-open', state.menuVisible);
    top.setAttribute('aria-hidden', String(!state.menuVisible));
  }
  if (bottom) {
    bottom.classList.toggle('is-open', state.menuVisible);
    bottom.setAttribute('aria-hidden', String(!state.menuVisible));
  }
  if (state.menuVisible) {
    updateStatusDisplay();
  }
}

function updateStatusDisplay() {
  const settings = ensureExtensionSettings();
  const isSlide = settings.reader.pageTurnMode === 'slide';
  const slider = rootEl.querySelector('#stnr-progress-slider');
  const progressText = rootEl.querySelector('#stnr-progress-text');
  const statusProgress = rootEl.querySelector('#stnr-status-progress');

  if (!state.chapters.length) {
    slider.min = '0';
    slider.max = '100';
    slider.value = '0';
    slider.style.setProperty('--stnr-slider-pct', '0%');
    progressText.textContent = '0%';
    statusProgress.textContent = '';
    return;
  }

  if (isSlide) {
    const cur = state.pageIndex + 1;
    const total = Math.max(1, state.totalPages);
    const pct = total > 1 ? Math.round(((cur - 1) / (total - 1)) * 100) : 100;
    slider.min = '1';
    slider.max = String(total);
    slider.value = String(cur);
    slider.style.setProperty('--stnr-slider-pct', `${pct}%`);
    progressText.textContent = `第 ${cur}/${total} 页 · ${pct}%`;
    statusProgress.textContent = `${cur}/${total} · ${state.currentIndex + 1}/${state.chapters.length}章`;
  } else {
    const vp = rootEl.querySelector('#stnr-scroll-viewport');
    const sec = rootEl.querySelector(`.stnr-scroll-chapter[data-chapter-index="${state.currentIndex}"]`);
    let pct = 0;
    if (vp && sec) {
      const localTop = Math.max(0, vp.scrollTop - sec.offsetTop);
      const localMax = Math.max(0, sec.offsetHeight - vp.clientHeight);
      pct = localMax > 0 ? Math.min(100, Math.round((localTop / localMax) * 100)) : 100;
    }
    slider.min = '0';
    slider.max = '100';
    slider.value = String(pct);
    slider.style.setProperty('--stnr-slider-pct', `${pct}%`);
    progressText.textContent = `${pct}%`;
    statusProgress.textContent = `${pct}% · ${state.currentIndex + 1}/${state.chapters.length}章`;
  }
}

function updatePendingBadge() {
  const badge = rootEl?.querySelector('#stnr-pending-badge');
  if (!badge) return;
  const n = getPendingGenerationCount();
  badge.hidden = n <= 0;
  badge.textContent = `生成中 ${n}`;
}

function openDrawer(name) {
  setMenuVisible(false);
  hideSelectionBubble();
  state.activeDrawer = name;
  const backdrop = rootEl.querySelector('#stnr-drawer-backdrop');
  backdrop.hidden = false;

  const titles = {
    toc: `章节目录（${state.chapters.length}）`,
    settings: '阅读设置',
    gallery: `全书图库（${state.bookIllustrations.length}）`,
    bookmarks: '书签列表',
  };
  rootEl.querySelector('#stnr-drawer-title').textContent = titles[name] || '';
  rootEl.querySelector('#stnr-pane-toc').hidden = name !== 'toc';
  rootEl.querySelector('#stnr-pane-settings').hidden = name !== 'settings';
  rootEl.querySelector('#stnr-pane-gallery').hidden = name !== 'gallery';
  rootEl.querySelector('#stnr-pane-bookmarks').hidden = name !== 'bookmarks';

  if (name === 'toc') renderToc();
  if (name === 'settings') syncAllSettingsControls(ensureExtensionSettings().reader);
  if (name === 'gallery') renderGalleryPane();
  if (name === 'bookmarks') renderBookmarksPane();
}

function closeDrawer() {
  state.activeDrawer = null;
  const backdrop = rootEl?.querySelector('#stnr-drawer-backdrop');
  if (backdrop) backdrop.hidden = true;
}

function renderToc() {
  const list = rootEl.querySelector('#stnr-toc-list');
  const q = state.tocFilter.trim().toLowerCase();
  list.textContent = '';

  const filtered = state.chapters
    .map((ch, idx) => ({ ch, idx }))
    .filter(({ ch }) => !q || ch.title.toLowerCase().includes(q));

  for (const { ch, idx } of filtered) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stnr-toc-item';
    if (idx === state.currentIndex) btn.classList.add('is-active');
    if (ch.chapterType === 'volume') btn.classList.add('is-volume');
    btn.textContent = `${idx + 1}. ${ch.title}`;
    btn.addEventListener('click', () => {
      closeDrawer();
      showChapter(idx);
    });
    list.appendChild(btn);
  }
}

function renderGalleryPane() {
  const grid = rootEl.querySelector('#stnr-gallery-grid');
  grid.textContent = '';
  const list = state.bookIllustrations.filter((i) => Boolean(i.dataUrl));

  if (list.length === 0) {
    const p = document.createElement('p');
    p.className = 'stnr-integration-status';
    p.style.gridColumn = '1 / -1';
    p.style.textAlign = 'center';
    p.style.padding = '36px 0';
    p.textContent = '本书暂无配图。阅读时划词或双击段落即可生成。';
    grid.appendChild(p);
    return;
  }

  for (const ill of list) {
    const card = document.createElement('div');
    card.className = 'stnr-gallery-card';
    const img = document.createElement('img');
    img.src = ill.dataUrl;
    img.alt = ill.prompt || ill.chapterTitle;
    img.loading = 'lazy';
    img.addEventListener('click', () => openLightbox(ill));

    const meta = document.createElement('div');
    meta.className = 'stnr-gallery-meta';
    const chTitle = document.createElement('div');
    chTitle.className = 'stnr-gallery-ch';
    chTitle.textContent = ill.chapterTitle || `第 ${(ill.chapterIndex || 0) + 1} 章`;

    const jumpBtn = document.createElement('button');
    jumpBtn.type = 'button';
    jumpBtn.className = 'stnr-text-btn';
    jumpBtn.textContent = '定位';
    jumpBtn.addEventListener('click', () => {
      closeDrawer();
      const chIdx = state.chapters.findIndex((c) => c.chapterId === ill.chapterId);
      showChapter(chIdx >= 0 ? chIdx : ill.chapterIndex || 0, {
        paragraphIndex: typeof ill.paragraphIndex === 'number' ? ill.paragraphIndex : null,
      });
    });

    meta.append(chTitle, jumpBtn);
    card.append(img, meta);
    grid.appendChild(card);
  }
}

function updateGalleryCountLabel() {
  const lbl = rootEl?.querySelector('#stnr-gallery-btn-label');
  if (lbl) lbl.textContent = `图库 (${state.bookIllustrations.filter((i) => i.dataUrl).length})`;
}

function updateBookmarkCount() {
  const count = listBookmarks().length;
  const lbl = rootEl?.querySelector('#stnr-bm-btn-label');
  if (lbl) lbl.textContent = `书签(${count})`;
}

function renderBookmarksPane() {
  const listEl = rootEl.querySelector('#stnr-bookmark-list');
  const bms = listBookmarks();
  updateBookmarkCount();
  listEl.textContent = '';

  if (bms.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'stnr-integration-status';
    empty.style.textAlign = 'center';
    empty.style.padding = '28px 0';
    empty.textContent = '暂无书签';
    listEl.appendChild(empty);
    return;
  }

  for (const bm of bms) {
    const card = document.createElement('div');
    card.className = 'stnr-bm-card';
    const title = document.createElement('button');
    title.type = 'button';
    title.className = 'stnr-bm-title';
    title.textContent = bm.chapterTitle;
    title.addEventListener('click', () => {
      closeDrawer();
      const idx = state.chapters.findIndex((c) => c.chapterId === bm.chapterId);
      showChapter(idx >= 0 ? idx : bm.chapterIndex, {
        scrollTop: bm.scrollTop,
        scrollRatio: bm.scrollRatio,
      });
    });

    const excerpt = document.createElement('p');
    excerpt.className = 'stnr-bm-excerpt';
    excerpt.textContent = bm.excerpt || '（无正文摘录）';

    const foot = document.createElement('div');
    foot.className = 'stnr-bm-foot stnr-num';
    const pos = document.createElement('span');
    pos.textContent = `位置 ${Math.round((bm.scrollRatio || 0) * 100)}%`;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'stnr-text-btn';
    del.textContent = '删除';
    del.addEventListener('click', async () => {
      await removeBookmark(bm.id);
      renderBookmarksPane();
    });
    foot.append(pos, del);
    card.append(title, excerpt, foot);
    listEl.appendChild(card);
  }
}

/* -------------------------------------------------------------------------- */
/* Settings Controls Sync (both Hub & Reader Drawer)                          */
/* -------------------------------------------------------------------------- */

function syncAllSettingsControls(reader) {
  rootEl.querySelectorAll('[data-entry-target]').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.entryTarget === (reader.entryTarget || 'bookshelf'));
  });
  rootEl.querySelectorAll('[data-mode]').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.mode === reader.pageTurnMode);
  });
  rootEl.querySelectorAll('[data-theme]').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.theme === reader.theme && !reader.useCustomColors);
  });
  rootEl.querySelectorAll('[data-font]').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.font === reader.fontFamily);
  });
  rootEl.querySelectorAll('[data-step-val="fontSize"]').forEach((el) => (el.textContent = `${reader.fontSize}px`));
  rootEl.querySelectorAll('[data-step-val="lineHeight"]').forEach((el) => (el.textContent = Number(reader.lineHeight).toFixed(1)));
  rootEl.querySelectorAll('[data-step-val="paragraphSpacing"]').forEach((el) => (el.textContent = `${reader.paragraphSpacing}px`));
  rootEl.querySelectorAll('[data-step-val="contentWidth"]').forEach((el) => (el.textContent = `${reader.contentWidth}px`));
  rootEl.querySelectorAll('[data-setting-toggle]').forEach((el) => {
    el.checked = Boolean(reader[el.dataset.settingToggle]);
  });
  rootEl.querySelectorAll('[data-setting-color]').forEach((el) => {
    const key = el.dataset.settingColor;
    if (reader[key]) el.value = reader[key];
  });
  const bgModeChk = rootEl.querySelector('#stnr-sel-bg-mode');
  if (bgModeChk) bgModeChk.checked = reader.backgroundGenerate !== false;
}

const GEN_STEP_ORDER = ['memory', 'llm', 'parse', 'generate', 'done'];

function setGenStep(activeKey, message = '', isError = false) {
  if (!rootEl) return;
  const container = rootEl.querySelector('#stnr-gen-steps');
  if (container) {
    const activeIdx = activeKey ? GEN_STEP_ORDER.indexOf(activeKey) : -1;
    container.querySelectorAll('[data-step]').forEach((el) => {
      const idx = GEN_STEP_ORDER.indexOf(el.dataset.step);
      el.classList.remove('is-active', 'is-done', 'is-error');
      if (activeKey === 'done') {
        el.classList.add('is-done');
      } else if (activeIdx >= 0) {
        if (idx < activeIdx) el.classList.add('is-done');
        else if (idx === activeIdx) el.classList.add(isError ? 'is-error' : 'is-active');
      }
    });
  }
  const msgEl = rootEl.querySelector('#stnr-img-msg');
  if (msgEl && message !== null && message !== undefined) {
    msgEl.textContent = String(message);
  }
}

function renderLogViewers() {
  if (!rootEl) return;
  const entries = getLogs();
  const formatted = entries.length ? formatLogsAsText(entries) : '暂无运行日志。';
  const hubViewer = rootEl.querySelector('#stnr-hub-log-viewer');
  const hubCount = rootEl.querySelector('#stnr-hub-log-count');
  if (hubViewer) {
    hubViewer.textContent = formatted;
    hubViewer.scrollTop = hubViewer.scrollHeight;
  }
  if (hubCount) hubCount.textContent = `${entries.length} 条日志`;

  const liveViewer = rootEl.querySelector('#stnr-live-log-viewer');
  const liveBadge = rootEl.querySelector('#stnr-live-log-badge');
  if (liveViewer) {
    liveViewer.textContent = entries.length ? formatLogsAsText(entries.slice(-30)) : '等待开始…';
    liveViewer.scrollTop = liveViewer.scrollHeight;
  }
  if (liveBadge) liveBadge.textContent = `${entries.length} 条`;
}

function getChapterUnits(chapterIndex) {
  const ch = state.chapters[chapterIndex];
  if (!ch) return [];
  const lines = String(ch.content ?? '').split(/\r?\n/);
  const units = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().length > 0) units.push({ paraIdx: i, text: lines[i] });
  }
  return units;
}

async function runSilentAutoPrefetch({ chapterIndex, units, maxImages, dedupKey, reasonLabel }) {
  const chapter = state.chapters[chapterIndex];
  if (!chapter || !units.length) return;
  const ctx = getSTContext();
  const reader = ensureExtensionSettings(ctx).reader;
  const channel = maxImages > 1 ? 'chapter' : 'single';
  const provider = resolveActiveImageProvider(null, ctx, channel);
  if (!provider) {
    const pref = channel === 'chapter' ? reader.chapterImageAdapterId || 'same' : reader.activeImageAdapterId || 'auto';
    const inv = getProviderInventory(ctx);
    logDebug('自动预生成', `跳过（${reasonLabel}）：未检测到可用的生图接口 (通道=${channel}, 设置=${pref}, st-chatu8=${inv.chatu8Enabled ? '已启用' : inv.chatu8Installed ? '未开启' : '未安装'})`);
    return;
  }
  const status = await getActiveProviderStatus(provider.id, ctx, channel);
  if (!status.configured) {
    logDebug('自动预生成', `跳过（${reasonLabel}）：${status.label}`);
    return;
  }
  if (isQueueRateLimitPaused()) {
    logDebug('自动预生成', `跳过（${reasonLabel}）：当前处于限流退避暂停中`);
    return;
  }

  enqueueBackgroundTask(
    async (onProgress) => {
      const bookMeta = ensureBookMetadata(ctx);
      const firstLine = typeof units[0]?.paraIdx === 'number' ? units[0].paraIdx : null;
      const snap = computeBookCharSnapshotBeforeChapter(bookMeta, chapterIndex, [], {
        currentChapterId: chapter.chapterId,
        beforeSourceLine: firstLine,
      });
      const contextUnits = getChapterUnits(chapterIndex).slice(0, 6);
      const contextText = chapterIndex > 0
        ? getChapterUnits(chapterIndex - 1).slice(-6).map((u) => u.text).join('\n')
        : '';

      logInfo('自动预生成', `开始：${reasonLabel}（${chapter.title} · 目标 ${maxImages} 张）`);
      const plan = await generateTagPlanFromProse({
        units,
        chapterTitle: chapter.title,
        contextText: contextText || contextUnits.map((u) => u.text).join('\n'),
        libraryEntries: snap.entries,
        channel: maxImages > 1 ? 'chapter' : 'single',
        maxImages,
        onStep: (_k, msg) => onProgress?.(msg),
        ctx,
      });

      const lastUnit = units[units.length - 1] || units[0];
      const items = plan.images.map((it) => {
        const line = typeof it.sourceLine === 'number' && Number.isFinite(it.sourceLine) && it.sourceLine >= 0
          ? it.sourceLine
          : lastUnit.paraIdx;
        return {
          paragraphIndex: line,
          rawSelection: units.find((u) => u.paraIdx === line)?.text || lastUnit.text,
          tag: it.tag,
          negative: it.negative || '',
          size: it.size,
        };
      });

      return generateChapterIllustration(
        {
          chapterId: chapter.chapterId,
          chapterIndex,
          chapterTitle: chapter.title,
          paragraphIndex: items[0].paragraphIndex,
          rawSelection: items[0].rawSelection,
          prompt: items[0].tag,
          negativePrompt: items[0].negative,
          size: items[0].size,
          promptItems: items.length > 1 ? items : null,
          providerId: provider.id,
          channel: items.length > 1 ? 'chapter' : 'single',
          maxImages: items.length,
          triggerSource: 'auto-prefetch',
          extraOptions: { messageIndex: chapter.messageIndex },
        },
        { onProgress },
        ctx,
      );
    },
    {
      dedupKey,
      label: reasonLabel,
      handlers: {
        onSuccess: async (res) => {
          updatePendingBadge();
          await afterIllustrationChanged(chapter.chapterId);
          logInfo('自动预生成', `完成：${reasonLabel}（保存 ${res?.count || 1} 张）`);
        },
        onError: (err) => {
          updatePendingBadge();
          logWarn('自动预生成', `失败：${reasonLabel} · ${err?.message || String(err)}`, { code: err?.code });
        },
      },
    },
  );
  updatePendingBadge();
}

function scheduleAutoPrefetchNextChapter(activeIdx) {
  const reader = ensureExtensionSettings().reader;
  if (!reader.autoPrefetchNextChapter) return;
  const nextIdx = activeIdx + 1;
  const nextCh = state.chapters[nextIdx];
  if (!nextCh) return;
  if (state.prefetchedChapterIds.has(nextCh.chapterId)) return;
  const units = getChapterUnits(nextIdx);
  if (!units.length) return;
  const count = Math.max(1, Math.min(8, Number(reader.autoPrefetchNextChapterCount) || 2));
  state.prefetchedChapterIds.add(nextCh.chapterId);
  runSilentAutoPrefetch({
    chapterIndex: nextIdx,
    units,
    maxImages: count,
    dedupKey: `prefetch:ch:${nextCh.chapterId}`,
    reasonLabel: `提前一章 · 第 ${nextIdx + 1} 章`,
  });
}

function maybeAutoPrefetchOnPageFlip() {
  const reader = ensureExtensionSettings().reader;
  if (!reader.autoPrefetchOnPageFlip) return;
  state.pageFlipCounter += 1;
  const interval = Math.max(1, Math.min(50, Number(reader.autoPrefetchPageInterval) || 5));
  if (state.pageFlipCounter % interval !== 0) return;
  const ch = state.chapters[state.currentIndex];
  if (!ch) return;
  const bucketKey = `prefetch:page:${ch.chapterId}:${Math.floor(state.pageIndex / Math.max(1, interval))}`;
  if (state.prefetchedPageBuckets.has(bucketKey)) return;
  const captured = captureCurrentVisibleParagraphs();
  const allUnits = getChapterUnits(captured.chapterIndex);
  if (!allUnits.length) return;
  const minVisible = captured.indices?.length ? Math.min(...captured.indices) : 0;
  const startIdx = Math.max(0, allUnits.findIndex((u) => u.paraIdx >= minVisible));
  const slice = allUnits.slice(startIdx, startIdx + 8);
  if (!slice.length) return;
  const count = Math.max(1, Math.min(4, Number(reader.autoPrefetchPageCount) || 1));
  state.prefetchedPageBuckets.add(bucketKey);
  runSilentAutoPrefetch({
    chapterIndex: captured.chapterIndex,
    units: slice,
    maxImages: count,
    dedupKey: bucketKey,
    reasonLabel: `翻页预生成 · 第 ${captured.chapterIndex + 1} 章第 ${state.pageIndex + 1} 页`,
  });
}

function populateProviderSelect(selectEl, channel = 'single') {
  if (!selectEl) return;
  const reader = ensureExtensionSettings().reader;
  const isChapter = channel === 'chapter';
  const activeId = isChapter
    ? reader.chapterImageAdapterId || 'same'
    : reader.activeImageAdapterId || 'auto';
  const providers = getAvailableImageProviders();
  selectEl.textContent = '';

  if (isChapter) {
    const sameOpt = document.createElement('option');
    sameOpt.value = 'same';
    sameOpt.textContent = '跟随单图通道';
    selectEl.appendChild(sameOpt);
  }

  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  const chatu8Ready = providers.some((p) => p.id === CHATU8_PROVIDER_ID && p.available);
  autoOpt.textContent = chatu8Ready ? '自动（st-chatu8）' : '自动（待启用 st-chatu8）';
  selectEl.appendChild(autoOpt);

  for (const p of providers) {
    if (isChapter && p.id === 'custom:single') continue;
    if (!isChapter && p.id === 'custom:chapter') continue;
    const opt = document.createElement('option');
    opt.value = p.id;
    const tag = p.isChatu8 ? '事件总线' : p.kind === 'custom-slash' ? '斜杠兜底' : '已注册';
    opt.textContent = `[${tag}] ${p.name}${p.available ? '' : '（待启用）'}`;
    selectEl.appendChild(opt);
  }

  const noneOpt = document.createElement('option');
  noneOpt.value = 'none';
  noneOpt.textContent = isChapter ? '禁用整章多图通道' : '禁用单图通道';
  selectEl.appendChild(noneOpt);

  if ([...selectEl.options].some((o) => o.value === activeId)) {
    selectEl.value = activeId;
  } else {
    selectEl.value = isChapter ? 'same' : 'auto';
  }
}

function renderCharacterChips(container, chars, selectedSet, onToggle) {
  if (!container) return;
  container.textContent = '';
  if (!chars.length) {
    const hint = document.createElement('span');
    hint.className = 'stnr-cfg-hint';
    hint.textContent = '当前角色外貌库为空（生成 tag 时会自动建档并写入本书记忆）。';
    container.appendChild(hint);
    return;
  }
  for (const ch of chars) {
    const name = String(ch.name || ch.id || '').trim();
    if (!name) continue;
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `stnr-char-chip${selectedSet.has(name) ? ' is-selected' : ''}`;
    const lock = ch.locked || ch.scope === 'global' ? '🔒 ' : '';
    chip.textContent = `${lock}${name}`;
    chip.title = formatCharEntryTag(ch) || ch.nl || '';
    chip.addEventListener('click', () => {
      if (selectedSet.has(name)) selectedSet.delete(name);
      else selectedSet.add(name);
      chip.classList.toggle('is-selected', selectedSet.has(name));
      onToggle?.(Array.from(selectedSet));
    });
    container.appendChild(chip);
  }
}

async function renderCharacterLibraryUI() {
  const listEl = rootEl?.querySelector('#stnr-hub-char-lib-list');
  if (!listEl) return;
  const ctx = getSTContext();
  const bookMeta = ensureBookMetadata(ctx);
  const snap = computeBookCharSnapshotBeforeChapter(bookMeta, Infinity, []);
  listEl.textContent = '';

  if (!snap.entries.length) {
    const empty = document.createElement('div');
    empty.className = 'stnr-cfg-hint';
    empty.textContent = '暂无本书角色记录，可在下方手动添加固定外貌 tag。';
    listEl.appendChild(empty);
    return;
  }

  for (const ch of snap.entries) {
    const row = document.createElement('div');
    row.className = 'stnr-char-lib-item';
    const main = document.createElement('div');
    main.className = 'stnr-char-lib-main';
    const head = document.createElement('div');
    head.className = 'stnr-char-lib-head';
    const nameEl = document.createElement('span');
    nameEl.className = 'stnr-char-lib-name';
    nameEl.textContent = ch.name;
    head.appendChild(nameEl);

    const srcBadge = document.createElement('span');
    srcBadge.className = 'stnr-char-lib-tag';
    srcBadge.textContent = ch.source === 'ai' ? '本书 AI 记录' : '本书手动';
    head.appendChild(srcBadge);

    const isLocked = snap.lockedNames.has(ch.name) || ch.locked || ch.scope === 'global';
    if (isLocked) {
      const lockBadge = document.createElement('span');
      lockBadge.className = 'stnr-char-lib-tag is-locked';
      lockBadge.textContent = '已锁定';
      head.appendChild(lockBadge);
    }

    const desc = document.createElement('div');
    desc.className = 'stnr-char-lib-desc';
    const parts = [];
    if (ch.fields?.fandom) parts.push(`fandom: ${ch.fields.fandom}`);
    const tagStr = formatCharEntryTag(ch);
    if (tagStr) parts.push(`tag: ${tagStr}`);
    if (ch.nl) parts.push(`nl: ${ch.nl}`);
    desc.textContent = parts.join('\n') || '（无标签内容）';

    main.append(head, desc);
    row.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'stnr-char-lib-actions';

    const lockBtn = document.createElement('button');
    lockBtn.type = 'button';
    lockBtn.className = 'stnr-text-btn';
    lockBtn.textContent = isLocked ? '解锁' : '锁定';
    lockBtn.addEventListener('click', async () => {
      upsertManualBookCharacter(bookMeta, { ...ch, locked: !isLocked });
      await saveCurrentChat(ctx);
      renderCharacterLibraryUI();
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'stnr-text-btn';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      removeManualBookCharacter(bookMeta, ch.name, { removeDeltas: true });
      await saveCurrentChat(ctx);
      renderCharacterLibraryUI();
      showToast(`已移除角色记忆：${ch.name}`);
    });

    actions.append(lockBtn, delBtn);
    row.appendChild(actions);
    listEl.appendChild(row);
  }
}

async function refreshHubProvidersUI() {
  const singleSel = rootEl.querySelector('#stnr-hub-provider-select');
  const chapterSel = rootEl.querySelector('#stnr-hub-chapter-provider-select');
  const singleStatusEl = rootEl.querySelector('#stnr-hub-provider-status');
  const chapterStatusEl = rootEl.querySelector('#stnr-hub-chapter-provider-status');
  const invHint = rootEl.querySelector('#stnr-hub-inventory-hint');
  const singleCmdInp = rootEl.querySelector('#stnr-hub-custom-single-cmd');
  const chapterCmdInp = rootEl.querySelector('#stnr-hub-custom-chapter-cmd');
  const datalist = rootEl.querySelector('#stnr-all-slash-cmds');
  const reader = ensureExtensionSettings().reader;

  populateProviderSelect(singleSel, 'single');
  populateProviderSelect(chapterSel, 'chapter');

  if (singleCmdInp) singleCmdInp.value = reader.customSingleCommand || '';
  if (chapterCmdInp) chapterCmdInp.value = reader.customChapterCommand || '';

  const bindVal = (sel, val) => {
    const node = rootEl.querySelector(sel);
    if (node) node.value = val;
  };
  bindVal('#stnr-hub-orientation-lock', reader.promptOrientationLock || 'auto');
  bindVal('#stnr-hub-chat-img-format', reader.chatMessageImageFormat || 'markdown');
  bindVal('#stnr-hub-chatu8-start-tag', reader.chatu8StartTag || '');
  bindVal('#stnr-hub-chatu8-end-tag', reader.chatu8EndTag || '');
  bindVal('#stnr-hub-prompt-output-format', reader.promptOutputFormat || 'tags');
  bindVal('#stnr-hub-prompt-wrapper-mode', reader.promptWrapperMode || 'none');
  bindVal('#stnr-hub-custom-wrapper', reader.customPromptWrapper || '');
  bindVal('#stnr-hub-max-single', String(reader.promptMaxImagesSingle || 1));
  bindVal('#stnr-hub-max-chapter', String(reader.promptMaxImagesChapter || 4));
  bindVal('#stnr-hub-prefetch-chapter-count', String(reader.autoPrefetchNextChapterCount || 2));
  bindVal('#stnr-hub-prefetch-page-interval', String(reader.autoPrefetchPageInterval || 5));
  bindVal('#stnr-hub-prefetch-page-count', String(reader.autoPrefetchPageCount || 1));
  const promptMode = reader.promptMode === 'chatu8' ? 'chatu8' : 'simple';
  bindVal('#stnr-hub-prompt-mode', promptMode);
  bindVal('#stnr-hub-prompt-simple', reader.promptSimpleText || DEFAULT_SIMPLE_PROMPT_TEMPLATE);
  const simpleWrap = rootEl.querySelector('#stnr-hub-simple-wrap');
  const chatu8Wrap = rootEl.querySelector('#stnr-hub-chatu8-wrap');
  if (simpleWrap) simpleWrap.hidden = promptMode !== 'simple';
  if (chatu8Wrap) chatu8Wrap.hidden = promptMode !== 'chatu8';

  const wrapField = rootEl.querySelector('#stnr-hub-custom-wrapper-field');
  if (wrapField) wrapField.hidden = (reader.promptWrapperMode || 'none') !== 'custom';

  const inv = getProviderInventory();
  if (datalist) {
    datalist.textContent = '';
    for (const cmd of inv.allSlashCommands) {
      const opt = document.createElement('option');
      opt.value = `/${cmd.name} {{prompt}}`;
      opt.label = cmd.help || `/${cmd.name}`;
      datalist.appendChild(opt);
    }
  }
  if (invHint) {
    const c8State = inv.chatu8Enabled
      ? `已启用（${inv.chatu8Backend}）`
      : inv.chatu8Installed
        ? '已安装但未开启 scriptEnabled'
        : '未检测到';
    invHint.textContent = `st-chatu8：${c8State} · 共 ${inv.allSlashCommands.length} 个酒馆斜杠命令可用于手动兜底补全。`;
  }

  const singleStatus = await getActiveProviderStatus(null, undefined, 'single');
  if (singleStatusEl) singleStatusEl.textContent = singleStatus.label;

  const chapterStatus = await getActiveProviderStatus(null, undefined, 'chapter');
  if (chapterStatusEl) chapterStatusEl.textContent = chapterStatus.label;

  await renderCharacterLibraryUI();
  renderLogViewers();
}

function renderStylePresetsList() {
  const list = rootEl.querySelector('#stnr-style-list');
  const presets = ensureExtensionSettings().reader.stylePresets || [];
  list.textContent = '';

  if (!presets.length) {
    const p = document.createElement('div');
    p.className = 'stnr-cfg-hint';
    p.textContent = '暂无画风预设，可在下方添加或点击「恢复内置」。';
    list.appendChild(p);
    return;
  }

  for (const item of presets) {
    const row = document.createElement('div');
    row.className = 'stnr-style-item';
    const main = document.createElement('div');
    main.className = 'stnr-style-item-main';
    const name = document.createElement('div');
    name.className = 'stnr-style-item-name';
    name.textContent = item.name;
    const suffix = document.createElement('div');
    suffix.className = 'stnr-style-item-suffix';
    suffix.textContent = item.suffix;
    main.append(name, suffix);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'stnr-text-btn';
    del.textContent = '删除';
    del.addEventListener('click', () => {
      const cur = ensureExtensionSettings().reader.stylePresets || [];
      const next = cur.filter((p) => p.id !== item.id);
      const selectedId = ensureExtensionSettings().reader.selectedStylePresetId;
      updateReaderSettings({
        stylePresets: next,
        selectedStylePresetId: selectedId === item.id ? 'none' : selectedId,
      });
      renderStylePresetsList();
    });

    row.append(main, del);
    list.appendChild(row);
  }
}

function populateStylePresetSelect(selectEl) {
  if (!selectEl) return;
  const reader = ensureExtensionSettings().reader;
  const presets = reader.stylePresets || [];
  selectEl.textContent = '';

  const noneOpt = document.createElement('option');
  noneOpt.value = 'none';
  noneOpt.textContent = '画风：不附加';
  selectEl.appendChild(noneOpt);

  for (const p of presets) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `画风：${p.name}`;
    selectEl.appendChild(opt);
  }

  const wanted = reader.selectedStylePresetId || 'none';
  selectEl.value = [...selectEl.options].some((o) => o.value === wanted) ? wanted : 'none';
}

/* -------------------------------------------------------------------------- */
/* Selection Modal ("选取正文") — Page / Context / Current / Chapter          */
/* -------------------------------------------------------------------------- */

export async function openSelectionModal(opts = null) {
  if (!state.chapters.length) return;
  // Support legacy numeric call openSelectionModal(paraIdx) and object call
  const options =
    typeof opts === 'number'
      ? { chapterIndex: state.currentIndex, anchorParaIdx: opts }
      : opts || {};

  setMenuVisible(false);
  hideSelectionBubble();

  const nativeSelected = options.overridePrompt ?? (window.getSelection()?.toString().trim() || '');
  const captured = captureCurrentVisibleParagraphs();
  const targetChapterIdx =
    typeof options.chapterIndex === 'number' && state.chapters[options.chapterIndex]
      ? options.chapterIndex
      : captured.chapterIndex;

  state.selChapterIndex = targetChapterIdx;
  state.selPageIndices =
    targetChapterIdx === captured.chapterIndex ? captured.indices : [];

  const chapter = state.chapters[targetChapterIdx];
  const lines = String(chapter.content ?? '').split(/\r?\n/);
  const nonEmptyIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().length > 0) nonEmptyIndices.push(i);
  }
  if (!nonEmptyIndices.length) return;

  let anchor = options.anchorParaIdx;
  let defaultPreset = 'context';
  if (anchor === null || anchor === undefined || !lines[anchor]?.trim()) {
    if (state.selPageIndices.length > 0) {
      anchor = state.selPageIndices[state.selPageIndices.length - 1];
      defaultPreset = 'page';
    } else {
      anchor = nonEmptyIndices[0];
      defaultPreset = 'context';
    }
  } else if (nativeSelected) {
    defaultPreset = 'current';
  }
  state.selAnchorIdx = anchor;
  state.selOverridePrompt = nativeSelected;
  state.selRawProse = nativeSelected;
  state.selGeneratedResult = null;
  state.selCharIds = new Set(ensureExtensionSettings().reader.defaultCharacterIds || []);

  const promptEl = rootEl.querySelector('#stnr-img-prompt');
  if (promptEl) promptEl.value = '';
  const metaEl = rootEl.querySelector('#stnr-prompt-parse-meta');
  if (metaEl) metaEl.textContent = '尚未生成 tag：点「① 生成 tag」，或直接点下方「② 出图」自动完成';
  const thinkBox = rootEl.querySelector('#stnr-thinking-box');
  const thinkText = rootEl.querySelector('#stnr-thinking-text');
  if (thinkBox) {
    thinkBox.hidden = true;
    thinkBox.open = false;
  }
  if (thinkText) thinkText.textContent = '';

  const cancelBtn = rootEl.querySelector('#stnr-btn-img-cancel');
  if (cancelBtn) cancelBtn.hidden = true;
  setGenStep(null, '');
  renderLogViewers();

  buildSelectionUnits(defaultPreset, nativeSelected);

  const modal = rootEl.querySelector('#stnr-select-modal');
  modal.hidden = false;
  rootEl.querySelector('#stnr-sel-bg-mode').checked = ensureExtensionSettings().reader.backgroundGenerate !== false;

  populateProviderSelect(rootEl.querySelector('#stnr-img-provider-select'));
  populateStylePresetSelect(rootEl.querySelector('#stnr-style-preset-select'));

  await refreshSelectionProviderStatus();
}

function getCurrentSelectionChannel() {
  return state.selPreset === 'chapter' ? 'chapter' : 'single';
}

async function refreshSelectionProviderStatus() {
  const channel = getCurrentSelectionChannel();
  const badge = rootEl.querySelector('#stnr-sel-channel-badge');
  const sel = rootEl.querySelector('#stnr-img-provider-select');
  const statusEl = rootEl.querySelector('#stnr-img-provider-status');
  const genPromptBtn = rootEl.querySelector('#stnr-btn-gen-prompt');
  const genBtn = rootEl.querySelector('#stnr-btn-img-generate');
  const charBox = rootEl.querySelector('#stnr-sel-characters');

  if (badge) {
    badge.textContent = channel === 'chapter' ? '整章/多图' : '单图通道';
  }
  populateProviderSelect(sel, channel);

  const preferredId = sel?.value || null;
  const status = await getActiveProviderStatus(preferredId, undefined, channel);
  statusEl.textContent = status.label;
  if (genPromptBtn) {
    genPromptBtn.textContent = '① 生成 tag';
  }
  genBtn.disabled = !status.available || !status.configured;
  genBtn.textContent = channel === 'chapter' ? '② 整章出图' : '② 出图';

  const ctx = getSTContext();
  const bookMeta = ensureBookMetadata(ctx);
  const snap = computeBookCharSnapshotBeforeChapter(bookMeta, state.selChapterIndex, []);
  state.selAvailableChars = snap.entries;
  renderCharacterChips(charBox, state.selAvailableChars, state.selCharIds);
}

function buildSelectionUnits(preset, overridePrompt = '') {
  state.selPreset = preset;
  const chapter = state.chapters[state.selChapterIndex];
  if (!chapter) return;
  const lines = String(chapter.content ?? '').split(/\r?\n/);

  const all = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().length > 0) all.push({ paraIdx: i, text: lines[i] });
  }
  const anchorPos = Math.max(0, all.findIndex((u) => u.paraIdx >= state.selAnchorIdx));

  if (preset === 'chapter') {
    state.selUnits = all;
    state.selStart = 0;
    state.selEnd = Math.max(0, all.length - 1);
  } else if (preset === 'page' && state.selPageIndices.length > 0) {
    const pMin = Math.min(...state.selPageIndices);
    const pMax = Math.max(...state.selPageIndices);
    const firstPos = Math.max(0, all.findIndex((u) => u.paraIdx >= pMin));
    let lastPos = all.length - 1;
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].paraIdx <= pMax) {
        lastPos = i;
        break;
      }
    }
    const start = Math.max(0, firstPos - 2);
    const end = Math.min(all.length - 1, Math.max(firstPos, lastPos) + 2);
    state.selUnits = all.slice(start, end + 1);
    state.selStart = firstPos - start;
    state.selEnd = Math.max(state.selStart, lastPos - start);
  } else if (preset === 'current') {
    const start = Math.max(0, anchorPos - 2);
    const end = Math.min(all.length - 1, anchorPos + 2);
    state.selUnits = all.slice(start, end + 1);
    const localIdx = anchorPos - start;
    state.selStart = localIdx;
    state.selEnd = localIdx;
  } else {
    const start = Math.max(0, anchorPos - 4);
    const end = Math.min(all.length - 1, anchorPos + 4);
    state.selUnits = all.slice(start, end + 1);
    state.selStart = Math.max(0, anchorPos - start - 1);
    state.selEnd = Math.min(state.selUnits.length - 1, anchorPos - start + 1);
  }

  rootEl.querySelector('#stnr-sel-preset-page').classList.toggle('is-active', preset === 'page');
  rootEl.querySelector('#stnr-sel-preset-context').classList.toggle('is-active', preset === 'context');
  rootEl.querySelector('#stnr-sel-preset-current').classList.toggle('is-active', preset === 'current');
  rootEl.querySelector('#stnr-sel-preset-chapter').classList.toggle('is-active', preset === 'chapter');

  renderSelectionUnits(overridePrompt);
  refreshSelectionProviderStatus();
}

function getSelectedExcerptText() {
  const min = Math.min(state.selStart, state.selEnd);
  const max = Math.max(state.selStart, state.selEnd);
  return state.selUnits.slice(min, max + 1).map((u) => u.text).join('\n').trim();
}

function renderSelectionUnits(overridePrompt = '') {
  const box = rootEl.querySelector('#stnr-select-units');
  box.textContent = '';
  const min = Math.min(state.selStart, state.selEnd);
  const max = Math.max(state.selStart, state.selEnd);

  state.selUnits.forEach((unit, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stnr-sel-unit';
    if (idx >= min && idx <= max) btn.classList.add('is-selected');
    btn.textContent = unit.text;
    btn.addEventListener('click', () => {
      if (idx < min) state.selStart = idx;
      else if (idx > max) state.selEnd = idx;
      else if (min !== max) {
        if (idx - min <= max - idx) state.selStart = idx;
        else state.selEnd = idx;
      }
      renderSelectionUnits();
    });
    box.appendChild(btn);
  });

  const chosen = overridePrompt || getSelectedExcerptText();
  state.selRawProse = chosen;
  rootEl.querySelector('#stnr-select-summary').textContent =
    `点击段落可扩展或缩小 · 已选正文 ${chosen.length} 字`;
}

function closeSelectionModal() {
  const modal = rootEl?.querySelector('#stnr-select-modal');
  if (modal) modal.hidden = true;
}

/* -------------------------------------------------------------------------- */
/* Lightbox & TXT/EPUB Import Modal                                           */
/* -------------------------------------------------------------------------- */

function syncLightboxView(ill) {
  if (!ill || !rootEl) return;
  state.lightboxItem = ill;
  rootEl.querySelector('#stnr-lightbox-img').src = ill.dataUrl || '';
  rootEl.querySelector('#stnr-lightbox-prompt').textContent = ill.prompt || ill.rawSelection || '';
  const statusEl = rootEl.querySelector('#stnr-lightbox-status');
  if (statusEl) {
    const backend = ill.backendMeta?.backend ? `后端：${ill.backendMeta.backend}` : '';
    statusEl.textContent = backend;
  }
  const verCount = Array.isArray(ill.versions) ? ill.versions.length : 1;
  const cur = (typeof ill.activeVersionIndex === 'number' ? ill.activeVersionIndex : verCount - 1) + 1;
  const showVer = verCount > 1;
  const verText = `${cur} / ${verCount}`;

  const sidePrev = rootEl.querySelector('#stnr-lightbox-side-prev');
  const sideNext = rootEl.querySelector('#stnr-lightbox-side-next');
  const sideBadge = rootEl.querySelector('#stnr-lightbox-side-badge');
  if (sidePrev) sidePrev.hidden = !showVer;
  if (sideNext) sideNext.hidden = !showVer;
  if (sideBadge) {
    sideBadge.textContent = verText;
    sideBadge.hidden = !showVer;
  }

  const verNav = rootEl.querySelector('#stnr-lightbox-ver-nav');
  const verLabel = rootEl.querySelector('#stnr-lightbox-ver-label');
  if (verNav && verLabel) {
    verLabel.textContent = verText;
    verNav.hidden = !showVer;
  }
}

function openLightbox(ill, { openModify = false } = {}) {
  syncLightboxView(ill);
  const modBox = rootEl.querySelector('#stnr-lightbox-modify');
  const modInp = rootEl.querySelector('#stnr-lightbox-modify-input');
  if (modBox) modBox.hidden = !openModify;
  if (modInp) {
    modInp.value = '';
    if (openModify) setTimeout(() => modInp.focus(), 40);
  }
  rootEl.querySelector('#stnr-lightbox').hidden = false;
}

function closeLightbox() {
  state.lightboxItem = null;
  const lb = rootEl?.querySelector('#stnr-lightbox');
  if (lb) lb.hidden = true;
  const modBox = rootEl?.querySelector('#stnr-lightbox-modify');
  if (modBox) modBox.hidden = true;
}

export async function openImportModal() {
  await ensureMounted();
  if (!state.isOpen) await openHub('bookshelf');
  rootEl.querySelector('#stnr-import-modal').hidden = false;
  rootEl.querySelector('#stnr-import-error').hidden = true;
  rootEl.querySelector('#stnr-import-progress').hidden = true;
  closeSplitEditor();
}

function closeImportModal() {
  const modal = rootEl?.querySelector('#stnr-import-modal');
  if (modal) modal.hidden = true;
  closeSplitEditor();
}

function openSplitEditor(chapterIndex) {
  const ch = state.importSession?.chapters?.[chapterIndex];
  if (!ch) return;
  state.splitTargetIndex = chapterIndex;
  rootEl.querySelector('#stnr-split-editor-label').textContent = `手动拆分：${ch.title}`;
  rootEl.querySelector('#stnr-split-new-title').value = '';
  const area = rootEl.querySelector('#stnr-split-textarea');
  area.value = ch.content;
  area.selectionStart = Math.floor(ch.content.length / 2);
  area.selectionEnd = area.selectionStart;
  rootEl.querySelector('#stnr-split-offset-label').textContent =
    `光标位置：${area.selectionStart} / ${ch.content.length}`;
  rootEl.querySelector('#stnr-split-editor').hidden = false;
  area.focus();
}

function closeSplitEditor() {
  state.splitTargetIndex = null;
  const editor = rootEl?.querySelector('#stnr-split-editor');
  if (editor) editor.hidden = true;
}

function renderImportPreview() {
  const summary = rootEl.querySelector('#stnr-import-summary');
  const list = rootEl.querySelector('#stnr-import-preview');
  const confirmBtn = rootEl.querySelector('#stnr-import-confirm');
  const errEl = rootEl.querySelector('#stnr-import-error');
  list.textContent = '';

  if (!state.importSession) {
    confirmBtn.disabled = true;
    summary.textContent = '请选择本地 TXT 或 EPUB 文件进行章节识别预览。';
    return;
  }

  const { fileName, encoding, author, chapters, sourceHash, parseError } = state.importSession;
  if (parseError) {
    errEl.textContent = parseError;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }

  const dup = detectDuplicateImport(chapters, sourceHash);
  const parts = [`文件：${fileName}`, `编码：${encoding}`];
  if (author) parts.push(`作者：${author}`);
  parts.push(`识别 ${chapters.length} 章`);
  if (dup.hasDuplicates) parts.push(`（检测到 ${dup.duplicateChapterCount} 章重复）`);
  summary.textContent = parts.join(' · ');

  confirmBtn.disabled = chapters.length === 0;
  chapters.forEach((ch, idx) => {
    const row = document.createElement('div');
    row.className = 'stnr-preview-row';

    const num = document.createElement('span');
    num.className = 'stnr-preview-index stnr-num';
    num.textContent = `${idx + 1}`;

    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'stnr-input';
    titleInput.value = ch.title;
    titleInput.addEventListener('change', () => {
      state.importSession.chapters = renameChapter(state.importSession.chapters, idx, titleInput.value);
    });

    const chars = document.createElement('span');
    chars.className = 'stnr-preview-chars stnr-num';
    chars.textContent = `${ch.charCount} 字`;

    const ops = document.createElement('div');
    ops.className = 'stnr-preview-ops';
    const splitBtn = document.createElement('button');
    splitBtn.type = 'button';
    splitBtn.className = 'stnr-text-btn';
    splitBtn.textContent = '拆分';
    splitBtn.addEventListener('click', () => openSplitEditor(idx));

    const mergeBtn = document.createElement('button');
    mergeBtn.type = 'button';
    mergeBtn.className = 'stnr-text-btn';
    mergeBtn.textContent = '合并';
    mergeBtn.disabled = idx >= chapters.length - 1;
    mergeBtn.addEventListener('click', () => {
      state.importSession.chapters = mergeChapterWithNext(state.importSession.chapters, idx);
      renderImportPreview();
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'stnr-text-btn';
    delBtn.textContent = '删';
    delBtn.addEventListener('click', () => {
      state.importSession.chapters = removePreviewChapter(state.importSession.chapters, idx);
      renderImportPreview();
    });

    ops.append(splitBtn, mergeBtn, delBtn);
    row.append(num, titleInput, chars, ops);
    list.appendChild(row);
  });
}

/* -------------------------------------------------------------------------- */
/* Event Wiring                                                               */
/* -------------------------------------------------------------------------- */

function bindEvents() {
  const el = rootEl;

  // Hub controls
  el.querySelector('#stnr-hub-close').addEventListener('click', closeAll);
  el.querySelector('#stnr-hub-tab-bookshelf').addEventListener('click', () => switchHubTab('bookshelf'));
  el.querySelector('#stnr-hub-tab-settings').addEventListener('click', () => switchHubTab('settings'));
  el.querySelector('#stnr-hub-continue').addEventListener('click', () => openReader());
  el.querySelector('#stnr-hub-import').addEventListener('click', openImportModal);
  el.querySelector('#stnr-hub-empty-import').addEventListener('click', openImportModal);

  // Unified Settings controls (shared selectors across Hub & Reader drawer)
  const applySettingPatch = (patch, rerender = false) => {
    const prevProgress = state.view === 'reader' && state.chapters[state.currentIndex]
      ? getCurrentProgressPayload()
      : null;
    const next = updateReaderSettings(patch);
    applyReaderThemeVariables(rootEl, next);
    syncAllSettingsControls(next);
    if (patch.showEntryButton !== undefined) {
      const fab = document.getElementById('stnr-floating-entry');
      if (fab) fab.hidden = !next.showEntryButton;
    }
    if (state.view === 'reader' && state.chapters[state.currentIndex]) {
      if (rerender) {
        const keepRatio = prevProgress?.scrollRatio ?? prevProgress?.pageRatio ?? null;
        showChapter(state.currentIndex, {
          scrollRatio: keepRatio,
          targetPageRatio: keepRatio,
        });
      } else if (next.pageTurnMode === 'slide') {
        requestAnimationFrame(recomputeSlidePagesKeepingAnchor);
      }
    }
  };

  el.querySelectorAll('[data-entry-target]').forEach((btn) => {
    btn.addEventListener('click', () => applySettingPatch({ entryTarget: btn.dataset.entryTarget }));
  });
  el.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => applySettingPatch({ pageTurnMode: btn.dataset.mode }, true));
  });
  el.querySelectorAll('[data-theme]').forEach((btn) => {
    btn.addEventListener('click', () => applySettingPatch({ theme: btn.dataset.theme, useCustomColors: false }));
  });
  el.querySelectorAll('[data-font]').forEach((btn) => {
    btn.addEventListener('click', () => applySettingPatch({ fontFamily: btn.dataset.font }));
  });
  el.querySelectorAll('[data-step-target]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.stepTarget;
      const delta = Number(btn.dataset.stepDelta);
      const cur = Number(ensureExtensionSettings().reader[key]) || 0;
      const limits = {
        fontSize: [14, 30, 0],
        lineHeight: [1.3, 2.6, 1],
        paragraphSpacing: [4, 36, 0],
        contentWidth: [520, 1080, 0],
      };
      const [min, max, dec] = limits[key];
      const nextVal = Math.max(min, Math.min(max, Number((cur + delta).toFixed(dec))));
      applySettingPatch({ [key]: nextVal });
    });
  });
  el.querySelectorAll('[data-setting-toggle]').forEach((chk) => {
    chk.addEventListener('change', () => {
      const key = chk.dataset.settingToggle;
      if (key === 'collapseImages') state.collapsedParas.clear();
      const rerender = key === 'showIllustrations' || key === 'collapseImages';
      applySettingPatch({ [key]: chk.checked }, rerender);
    });
  });
  el.querySelectorAll('[data-setting-color]').forEach((inp) => {
    inp.addEventListener('input', () => {
      applySettingPatch({ [inp.dataset.settingColor]: inp.value, useCustomColors: true });
    });
  });

  // Hub plugin connection & categorized settings controls
  el.querySelector('#stnr-hub-refresh-providers').addEventListener('click', () => {
    refreshHubProvidersUI();
    showToast('已刷新 st-chatu8 连接状态');
  });
  el.querySelector('#stnr-hub-provider-select').addEventListener('change', (e) => {
    updateReaderSettings({ activeImageAdapterId: e.target.value });
    refreshHubProvidersUI();
  });
  el.querySelector('#stnr-hub-chapter-provider-select').addEventListener('change', (e) => {
    updateReaderSettings({ chapterImageAdapterId: e.target.value });
    refreshHubProvidersUI();
  });
  el.querySelector('#stnr-hub-orientation-lock')?.addEventListener('change', (e) => {
    updateReaderSettings({ promptOrientationLock: e.target.value });
  });
  el.querySelector('#stnr-hub-chat-img-format')?.addEventListener('change', (e) => {
    updateReaderSettings({ chatMessageImageFormat: e.target.value });
  });
  el.querySelector('#stnr-hub-chatu8-start-tag')?.addEventListener('change', (e) => {
    updateReaderSettings({ chatu8StartTag: e.target.value.trim() });
  });
  el.querySelector('#stnr-hub-chatu8-end-tag')?.addEventListener('change', (e) => {
    updateReaderSettings({ chatu8EndTag: e.target.value.trim() });
  });
  el.querySelector('#stnr-hub-custom-single-cmd').addEventListener('change', (e) => {
    updateReaderSettings({ customSingleCommand: e.target.value.trim() });
    refreshHubProvidersUI();
  });
  el.querySelector('#stnr-hub-custom-chapter-cmd').addEventListener('change', (e) => {
    updateReaderSettings({ customChapterCommand: e.target.value.trim() });
    refreshHubProvidersUI();
  });

  // Trigger strategy numbers
  el.querySelector('#stnr-hub-prefetch-chapter-count')?.addEventListener('change', (e) => {
    const n = Math.max(1, Math.min(8, Number(e.target.value) || 2));
    e.target.value = String(n);
    updateReaderSettings({ autoPrefetchNextChapterCount: n });
  });
  el.querySelector('#stnr-hub-prefetch-page-interval')?.addEventListener('change', (e) => {
    const n = Math.max(1, Math.min(50, Number(e.target.value) || 5));
    e.target.value = String(n);
    updateReaderSettings({ autoPrefetchPageInterval: n });
  });
  el.querySelector('#stnr-hub-prefetch-page-count')?.addEventListener('change', (e) => {
    const n = Math.max(1, Math.min(4, Number(e.target.value) || 1));
    e.target.value = String(n);
    updateReaderSettings({ autoPrefetchPageCount: n });
  });

  // Prompt mode & wrapper controls
  el.querySelector('#stnr-hub-prompt-output-format')?.addEventListener('change', (e) => {
    updateReaderSettings({ promptOutputFormat: e.target.value });
  });
  el.querySelector('#stnr-hub-prompt-wrapper-mode')?.addEventListener('change', (e) => {
    const mode = e.target.value;
    updateReaderSettings({ promptWrapperMode: mode });
    const wrapField = el.querySelector('#stnr-hub-custom-wrapper-field');
    if (wrapField) wrapField.hidden = mode !== 'custom';
  });
  el.querySelector('#stnr-hub-custom-wrapper')?.addEventListener('change', (e) => {
    updateReaderSettings({ customPromptWrapper: e.target.value.trim() });
  });
  el.querySelector('#stnr-hub-max-single')?.addEventListener('change', (e) => {
    const n = Math.max(1, Math.min(8, Number(e.target.value) || 1));
    e.target.value = String(n);
    updateReaderSettings({ promptMaxImagesSingle: n });
  });
  el.querySelector('#stnr-hub-max-chapter')?.addEventListener('change', (e) => {
    const n = Math.max(1, Math.min(12, Number(e.target.value) || 4));
    e.target.value = String(n);
    updateReaderSettings({ promptMaxImagesChapter: n });
  });
  el.querySelector('#stnr-hub-prompt-mode')?.addEventListener('change', (e) => {
    const mode = e.target.value === 'chatu8' ? 'chatu8' : 'simple';
    updateReaderSettings({ promptMode: mode });
    const simpleWrap = el.querySelector('#stnr-hub-simple-wrap');
    const chatu8Wrap = el.querySelector('#stnr-hub-chatu8-wrap');
    if (simpleWrap) simpleWrap.hidden = mode !== 'simple';
    if (chatu8Wrap) chatu8Wrap.hidden = mode !== 'chatu8';
  });
  el.querySelector('#stnr-hub-prompt-simple')?.addEventListener('change', (e) => {
    const val = e.target.value.trim();
    updateReaderSettings({ promptSimpleText: val === DEFAULT_SIMPLE_PROMPT_TEMPLATE.trim() ? '' : val });
  });
  el.querySelector('#stnr-hub-reset-simple')?.addEventListener('click', () => {
    updateReaderSettings({ promptSimpleText: '' });
    const area = el.querySelector('#stnr-hub-prompt-simple');
    if (area) area.value = DEFAULT_SIMPLE_PROMPT_TEMPLATE;
    showToast('已恢复默认简洁直出模板');
  });

  // Character memory library CRUD
  el.querySelector('#stnr-hub-refresh-chars')?.addEventListener('click', () => {
    renderCharacterLibraryUI();
    showToast('已刷新角色外貌记忆库');
  });
  el.querySelector('#stnr-char-add-btn')?.addEventListener('click', async () => {
    const name = el.querySelector('#stnr-char-new-name').value.trim();
    const fandom = el.querySelector('#stnr-char-new-fandom').value.trim();
    const hair = el.querySelector('#stnr-char-new-hair').value.trim();
    const eyes = el.querySelector('#stnr-char-new-eyes').value.trim();
    const raw = el.querySelector('#stnr-char-new-raw').value.trim();
    const nl = el.querySelector('#stnr-char-new-nl').value.trim();
    const locked = Boolean(el.querySelector('#stnr-char-new-locked').checked);
    if (!name) {
      showToast('请填写角色原名');
      return;
    }
    const ctx = getSTContext();
    const bookMeta = ensureBookMetadata(ctx);
    upsertManualBookCharacter(bookMeta, {
      name,
      fields: { fandom, hair, eyes },
      raw,
      nl,
      locked,
    });
    await saveCurrentChat(ctx);
    el.querySelector('#stnr-char-new-name').value = '';
    el.querySelector('#stnr-char-new-fandom').value = '';
    el.querySelector('#stnr-char-new-hair').value = '';
    el.querySelector('#stnr-char-new-eyes').value = '';
    el.querySelector('#stnr-char-new-raw').value = '';
    el.querySelector('#stnr-char-new-nl').value = '';
    el.querySelector('#stnr-char-new-locked').checked = false;
    renderCharacterLibraryUI();
    showToast(`已保存角色记忆：${name}`);
  });

  // Runtime log controls
  el.querySelector('#stnr-hub-log-copy')?.addEventListener('click', async () => {
    const text = formatLogsAsText(getLogs());
    if (!text) {
      showToast('暂无日志可复制');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制全部运行日志');
    } catch {
      showToast('复制失败，请手动选中复制');
    }
  });
  el.querySelector('#stnr-hub-log-clear')?.addEventListener('click', () => {
    clearLogs();
    renderLogViewers();
    showToast('已清空运行日志');
  });

  // Style presets CRUD
  el.querySelector('#stnr-style-add-btn').addEventListener('click', () => {
    const nameEl = el.querySelector('#stnr-style-new-name');
    const suffixEl = el.querySelector('#stnr-style-new-suffix');
    const name = nameEl.value.trim();
    const suffix = suffixEl.value.trim();
    if (!name || !suffix) {
      showToast('请填写画风名称和提示词后缀');
      return;
    }
    const cur = ensureExtensionSettings().reader.stylePresets || [];
    const next = [...cur, { id: `custom_${Date.now().toString(36)}`, name, suffix }];
    updateReaderSettings({ stylePresets: next });
    nameEl.value = '';
    suffixEl.value = '';
    renderStylePresetsList();
    showToast(`已添加画风：${name}`);
  });
  el.querySelector('#stnr-style-reset').addEventListener('click', () => {
    updateReaderSettings({ stylePresets: DEFAULT_STYLE_PRESETS.map((p) => ({ ...p })) });
    renderStylePresetsList();
    showToast('已恢复内置画风预设');
  });

  // Updater buttons (Hub)
  const checkBtn = el.querySelector('[data-action="check-update"]');
  const doUpdateBtn = el.querySelector('[data-action="do-update"]');
  const reloadBtn = el.querySelector('[data-action="reload-app"]');
  const statusEl = el.querySelector('[data-updater-status]');
  checkBtn?.addEventListener('click', async () => {
    checkBtn.disabled = true;
    statusEl.textContent = '正在检查远端版本…';
    try {
      const res = await checkRemoteUpdate();
      statusEl.textContent = res.message;
    } finally {
      checkBtn.disabled = false;
    }
  });
  doUpdateBtn?.addEventListener('click', async () => {
    doUpdateBtn.disabled = true;
    if (checkBtn) checkBtn.disabled = true;
    statusEl.textContent = '正在调用酒馆扩展更新接口…';
    try {
      const res = await triggerExtensionUpdate(getSTContext());
      statusEl.textContent = res.message;
      if (res.needsReload && reloadBtn) reloadBtn.hidden = false;
    } finally {
      doUpdateBtn.disabled = false;
      if (checkBtn) checkBtn.disabled = false;
    }
  });
  reloadBtn?.addEventListener('click', () => window.location.reload());

  // Reader Top / Bottom overlay controls
  el.querySelector('#stnr-btn-back-hub').addEventListener('click', () => openHub('bookshelf'));
  el.querySelector('#stnr-btn-import').addEventListener('click', openImportModal);
  el.querySelector('#stnr-btn-empty-import').addEventListener('click', openImportModal);
  el.querySelector('#stnr-btn-open-bookmarks').addEventListener('click', () => openDrawer('bookmarks'));
  el.querySelector('#stnr-btn-drawer-toc').addEventListener('click', () => openDrawer('toc'));
  el.querySelector('#stnr-btn-drawer-settings').addEventListener('click', () => openDrawer('settings'));
  el.querySelector('#stnr-btn-drawer-gallery').addEventListener('click', () => openDrawer('gallery'));
  el.querySelector('#stnr-btn-open-full-settings').addEventListener('click', () => {
    closeDrawer();
    openHub('settings');
  });
  el.querySelector('#stnr-btn-open-select').addEventListener('click', () => openSelectionModal());
  el.querySelector('#stnr-btn-close-drawer').addEventListener('click', closeDrawer);
  el.querySelector('#stnr-drawer-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'stnr-drawer-backdrop') closeDrawer();
  });

  // Canvas single tap (toggle menu / slide tap zones) & double tap
  const canvas = el.querySelector('#stnr-canvas');
  canvas.addEventListener('click', (e) => {
    if (e.target.closest('button, a, img, input, textarea, select, .stnr-selection-bubble, .stnr-ill-card')) return;
    const sel = window.getSelection()?.toString().trim();
    if (sel) return;

    const now = Date.now();
    const last = state.lastTap;
    if (now - last.time < 260 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 28) {
      state.lastTap = { time: 0, x: 0, y: 0 };
      if (state.tapTimer) {
        clearTimeout(state.tapTimer);
        state.tapTimer = null;
      }
      return;
    }
    state.lastTap = { time: now, x: e.clientX, y: e.clientY };

    if (state.tapTimer) clearTimeout(state.tapTimer);
    state.tapTimer = setTimeout(() => {
      state.tapTimer = null;
      const settings = ensureExtensionSettings();
      if (state.menuVisible) {
        setMenuVisible(false);
        return;
      }
      if (settings.reader.pageTurnMode === 'slide') {
        const x = e.clientX / Math.max(1, window.innerWidth);
        if (x < 0.25) {
          flipSlidePage(-1);
          return;
        }
        if (x > 0.75) {
          flipSlidePage(1);
          return;
        }
      }
      setMenuVisible(true);
    }, 220);
  });

  // Touch swipe in slide mode + mobile double-tap selection
  canvas.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    const block = e.target.closest?.('.stnr-para-block');
    state.touchStart = {
      x: t.clientX,
      y: t.clientY,
      time: Date.now(),
      chapterIndex: block ? Number(block.dataset.chapterIndex) : state.currentIndex,
      paraIdx: block ? Number(block.dataset.paraIndex) : null,
    };
  }, { passive: true });

  canvas.addEventListener('touchmove', (e) => {
    if (!state.touchStart || e.touches.length !== 1) return;
    if (ensureExtensionSettings().reader.pageTurnMode !== 'slide') return;
    const t = e.touches[0];
    const dx = t.clientX - state.touchStart.x;
    const dy = t.clientY - state.touchStart.y;
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) > 10) {
      applySlideOffset(dx, true);
    }
  }, { passive: true });

  canvas.addEventListener('touchend', (e) => {
    const ts = state.touchStart;
    state.touchStart = null;
    if (!ts) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - ts.x;
    const dy = t.clientY - ts.y;
    const dt = Date.now() - ts.time;
    const isSlide = ensureExtensionSettings().reader.pageTurnMode === 'slide';

    if (isSlide && Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy)) {
      flipSlidePage(dx < 0 ? 1 : -1);
      return;
    }
    if (isSlide) applySlideOffset(0, false);

    if (Math.abs(dx) < 12 && Math.abs(dy) < 12 && dt < 280) {
      const now = Date.now();
      if (now - state.lastTap.time < 300 && Math.hypot(t.clientX - state.lastTap.x, t.clientY - state.lastTap.y) < 36) {
        if (state.tapTimer) {
          clearTimeout(state.tapTimer);
          state.tapTimer = null;
        }
        state.lastTap = { time: 0, x: 0, y: 0 };
        if (ts.paraIdx !== null) {
          openSelectionModal({ chapterIndex: ts.chapterIndex, anchorParaIdx: ts.paraIdx });
        }
      }
    }
    setTimeout(handleNativeSelectionChange, 60);
  }, { passive: true });

  canvas.addEventListener('mouseup', () => setTimeout(handleNativeSelectionChange, 20));
  document.addEventListener('selectionchange', () => {
    if (!state.isOpen || state.view !== 'reader') return;
    const text = window.getSelection()?.toString().trim() || '';
    if (!text) hideSelectionBubble();
  });

  // Floating mini-bubble buttons
  el.querySelector('#stnr-bubble-illustrate').addEventListener('click', (e) => {
    e.stopPropagation();
    const info = state.bubbleInfo;
    hideSelectionBubble();
    if (!info) return;
    openSelectionModal({
      chapterIndex: info.chapterIndex,
      anchorParaIdx: info.paraIdx,
      overridePrompt: info.text,
    });
  });
  el.querySelector('#stnr-bubble-bookmark').addEventListener('click', async (e) => {
    e.stopPropagation();
    const info = state.bubbleInfo;
    hideSelectionBubble();
    if (!info) return;
    const ch = state.chapters[info.chapterIndex];
    if (!ch) return;
    const vp = el.querySelector('#stnr-scroll-viewport');
    await addBookmark({
      chapterId: ch.chapterId,
      chapterIndex: info.chapterIndex,
      chapterTitle: ch.title,
      scrollTop: vp?.scrollTop || 0,
      scrollRatio: 0,
      excerpt: info.text.slice(0, 100),
    });
    updateBookmarkCount();
    showToast('已添加划词书签');
  });
  el.querySelector('#stnr-bubble-copy').addEventListener('click', async (e) => {
    e.stopPropagation();
    const info = state.bubbleInfo;
    hideSelectionBubble();
    if (!info) return;
    try {
      await navigator.clipboard.writeText(info.text);
      showToast('已复制选中正文');
    } catch {
      showToast('复制失败，请长按系统复制');
    }
  });

  // Seamless scroll handler
  const scrollVp = el.querySelector('#stnr-scroll-viewport');
  scrollVp.addEventListener('scroll', () => {
    if (!state.isOpen || state.view !== 'reader') return;
    hideSelectionBubble();
    handleSeamlessScroll();
  }, { passive: true });

  // Bottom bar controls
  el.querySelector('#stnr-btn-prev').addEventListener('click', () => {
    if (state.currentIndex > 0) showChapter(state.currentIndex - 1);
  });
  el.querySelector('#stnr-btn-next').addEventListener('click', () => {
    if (state.currentIndex < state.chapters.length - 1) showChapter(state.currentIndex + 1);
  });
  const progressSlider = el.querySelector('#stnr-progress-slider');
  const applyProgressSliderValue = (val, immediateSave) => {
    if (ensureExtensionSettings().reader.pageTurnMode === 'slide') {
      setSlidePage(val - 1, { immediateSave });
    } else {
      const sec = el.querySelector(`.stnr-scroll-chapter[data-chapter-index="${state.currentIndex}"]`);
      if (sec) {
        const localMax = Math.max(0, sec.offsetHeight - scrollVp.clientHeight);
        const targetLocalTop = Math.round((val / 100) * localMax);
        state.scrollAdjustIgnore = true;
        scrollVp.scrollTop = sec.offsetTop + targetLocalTop;
        updateStatusDisplay();
        saveCurrentProgressNow(immediateSave, {
          chapterIndex: state.currentIndex,
          chapterId: state.chapters[state.currentIndex]?.chapterId,
          scrollTop: targetLocalTop,
          scrollRatio: Math.max(0, Math.min(1, val / 100)),
          pageRatio: Math.max(0, Math.min(1, val / 100)),
        });
        setTimeout(() => {
          state.scrollAdjustIgnore = false;
        }, 80);
      }
    }
  };
  progressSlider.addEventListener('input', (e) => {
    applyProgressSliderValue(Number(e.target.value), false);
  });
  progressSlider.addEventListener('change', (e) => {
    applyProgressSliderValue(Number(e.target.value), true);
  });

  // TOC search & jump
  el.querySelector('#stnr-toc-search').addEventListener('input', (e) => {
    state.tocFilter = e.target.value;
    renderToc();
  });
  el.querySelector('#stnr-btn-jump').addEventListener('click', () => {
    const n = Number(el.querySelector('#stnr-jump-input').value);
    if (n >= 1) {
      closeDrawer();
      showChapter(n - 1);
    }
  });

  // Bookmarks add
  el.querySelector('#stnr-btn-pane-add-bm').addEventListener('click', async () => {
    const ch = state.chapters[state.currentIndex];
    if (!ch) return;
    const cap = captureCurrentVisibleParagraphs();
    const firstIdx = cap.indices[0];
    const lines = String(ch.content ?? '').split(/\r?\n/);
    const excerpt = (typeof firstIdx === 'number' ? lines[firstIdx] : lines.find((l) => l.trim())) || '';
    await addBookmark({
      chapterId: ch.chapterId,
      chapterIndex: state.currentIndex,
      chapterTitle: ch.title,
      scrollTop: scrollVp.scrollTop,
      scrollRatio: 0,
      excerpt: excerpt.slice(0, 96),
    });
    renderBookmarksPane();
    showToast('已添加书签');
  });

  // Selection modal ("选取正文")
  el.querySelector('#stnr-select-modal').addEventListener('click', (e) => {
    if (e.target.id === 'stnr-select-modal') closeSelectionModal();
  });
  el.querySelector('#stnr-select-close').addEventListener('click', closeSelectionModal);
  el.querySelector('#stnr-sel-preset-page').addEventListener('click', () => buildSelectionUnits('page'));
  el.querySelector('#stnr-sel-preset-context').addEventListener('click', () => buildSelectionUnits('context'));
  el.querySelector('#stnr-sel-preset-current').addEventListener('click', () => buildSelectionUnits('current'));
  el.querySelector('#stnr-sel-preset-chapter').addEventListener('click', () => buildSelectionUnits('chapter'));
  el.querySelector('#stnr-img-provider-select').addEventListener('change', (e) => {
    const channel = getCurrentSelectionChannel();
    if (channel === 'chapter') updateReaderSettings({ chapterImageAdapterId: e.target.value });
    else updateReaderSettings({ activeImageAdapterId: e.target.value });
    refreshSelectionProviderStatus();
  });
  el.querySelector('#stnr-style-preset-select').addEventListener('change', (e) => {
    updateReaderSettings({ selectedStylePresetId: e.target.value });
  });
  el.querySelector('#stnr-sel-bg-mode').addEventListener('change', (e) => {
    updateReaderSettings({ backgroundGenerate: e.target.checked });
  });

  el.querySelector('#stnr-sel-copy').addEventListener('click', async () => {
    const text = el.querySelector('#stnr-img-prompt').value.trim() || state.selRawProse || getSelectedExcerptText();
    try {
      await navigator.clipboard.writeText(text);
      showToast(el.querySelector('#stnr-img-prompt').value.trim() ? '已复制提示词' : '已复制选中正文');
    } catch {
      showToast('复制失败，请手动复制');
    }
  });
  el.querySelector('#stnr-sel-bookmark').addEventListener('click', async () => {
    const ch = state.chapters[state.selChapterIndex];
    if (!ch) return;
    await addBookmark({
      chapterId: ch.chapterId,
      chapterIndex: state.selChapterIndex,
      chapterTitle: ch.title,
      scrollTop: scrollVp.scrollTop,
      scrollRatio: 0,
      excerpt: (state.selRawProse || getSelectedExcerptText() || '').slice(0, 100),
    });
    updateBookmarkCount();
    showToast('已为选中段落添加书签');
  });

  // Step 1: Turn selected prose into structured prompts (via plugin or SillyTavern LLM)
  const getNearbyContextText = () => {
    const ch = state.chapters[state.selChapterIndex];
    if (!ch) return '';
    const min = Math.min(state.selStart, state.selEnd);
    const firstParaIdx = state.selUnits[min]?.paraIdx ?? 0;
    if (firstParaIdx <= 0) return '';
    const lines = String(ch.content ?? '').split(/\r?\n/);
    return lines
      .slice(Math.max(0, firstParaIdx - 8), firstParaIdx)
      .filter((l) => l.trim().length > 0)
      .join('\n');
  };

  const getSelectedCharNames = () => Array.from(state.selCharIds);

  const setActiveAbort = (ctrl) => {
    state.activeGenAbort = ctrl;
    const cancelBtn = el.querySelector('#stnr-btn-img-cancel');
    if (cancelBtn) cancelBtn.hidden = !ctrl;
  };

  el.querySelector('#stnr-btn-img-cancel')?.addEventListener('click', () => {
    if (state.activeGenAbort) {
      state.activeGenAbort.abort();
      logWarn('操作', '用户手动取消了当前任务');
      setGenStep(null, '已取消', true);
      setActiveAbort(null);
    }
  });

  const runPromptGenerationStep = async (sharedAbort = null) => {
    const ch = state.chapters[state.selChapterIndex];
    if (!ch) throw new Error('未找到当前章节。');
    const min = Math.min(state.selStart, state.selEnd);
    const max = Math.max(state.selStart, state.selEnd);
    const selectedUnits = state.selUnits.slice(min, max + 1);
    const prose = (state.selRawProse || getSelectedExcerptText() || '').trim();
    if (!prose) throw new Error('请先选择要配图的正文段落。');

    const ctx = getSTContext();
    const reader = ensureExtensionSettings(ctx).reader;
    const channel = getCurrentSelectionChannel();
    const providerId = el.querySelector('#stnr-img-provider-select').value;

    const genPromptBtn = el.querySelector('#stnr-btn-gen-prompt');
    const metaEl = el.querySelector('#stnr-prompt-parse-meta');
    const promptEl = el.querySelector('#stnr-img-prompt');
    const thinkBox = el.querySelector('#stnr-thinking-box');
    const thinkText = el.querySelector('#stnr-thinking-text');
    const liveLogBox = el.querySelector('#stnr-live-log-box');
    if (liveLogBox) liveLogBox.open = true;

    const abortCtrl = sharedAbort || new AbortController();
    if (!sharedAbort) setActiveAbort(abortCtrl);
    if (genPromptBtn) genPromptBtn.disabled = true;

    try {
      const bookMeta = ensureBookMetadata(ctx);
      const firstParaIdx = typeof selectedUnits[0]?.paraIdx === 'number' ? selectedUnits[0].paraIdx : null;
      const snap = computeBookCharSnapshotBeforeChapter(bookMeta, state.selChapterIndex, [], {
        currentChapterId: ch.chapterId,
        beforeSourceLine: firstParaIdx,
      });

      const selectedNames = getSelectedCharNames();
      const taskNote = selectedNames.length ? `【用户指定重点关注角色】${selectedNames.join('、')}` : '';

      const res = await generateTagPlanFromProse({
        units: state.selOverridePrompt ? null : selectedUnits,
        prose,
        chapterTitle: ch.title,
        contextText: getNearbyContextText(),
        libraryEntries: snap.entries,
        channel,
        maxImages: channel === 'chapter' ? Number(reader.promptMaxImagesChapter || 4) : Number(reader.promptMaxImagesSingle || 1),
        taskNote,
        signal: abortCtrl.signal,
        onStep: (stepKey, msg) => setGenStep(stepKey, msg),
        ctx,
      });

      state.selGeneratedResult = res;
      promptEl.value = res.formattedText || buildEditablePromptOutput(res, reader);

      const summaryParts = res.images.map((it, idx) => {
        const label = it.position || `图${idx + 1}`;
        const ori = it.size === 'landscape' ? '横' : '竖';
        return `${label}(${ori})`;
      });
      metaEl.textContent = `已生成 ${res.images.length} 组提示词：${summaryParts.join(' · ')}（来源：${res.parsedAs}）`;

      if (thinkBox && thinkText) {
        if (res.thinking) {
          thinkText.textContent = res.thinking;
          thinkBox.hidden = false;
        } else {
          thinkText.textContent = '';
          thinkBox.hidden = true;
        }
      }

      setGenStep('parse', 'tag 已生成，可直接微调后点「② 出图」。');
      return res;
    } catch (err) {
      if (err?.code === 'aborted') {
        setGenStep(null, '已取消生成 tag', true);
      } else {
        setGenStep('llm', `生成 tag 失败：${err?.message || String(err)}`, true);
      }
      throw err;
    } finally {
      if (genPromptBtn) genPromptBtn.disabled = false;
      if (!sharedAbort) setActiveAbort(null);
    }
  };

  el.querySelector('#stnr-btn-gen-prompt')?.addEventListener('click', async () => {
    try {
      await runPromptGenerationStep();
    } catch {
      // Already logged and displayed in step bar
    }
  });

  // Step 2: Send prompt directly to st-chatu8 (or slash fallback)
  el.querySelector('#stnr-btn-img-generate').addEventListener('click', async () => {
    const ch = state.chapters[state.selChapterIndex];
    if (!ch) return;
    const reader = ensureExtensionSettings().reader;
    const promptEl = el.querySelector('#stnr-img-prompt');
    const providerId = el.querySelector('#stnr-img-provider-select').value;
    const stylePresetId = el.querySelector('#stnr-style-preset-select').value;
    const useBg = el.querySelector('#stnr-sel-bg-mode').checked;
    const max = Math.max(state.selStart, state.selEnd);
    const defaultAnchorParaIdx = state.selUnits[max]?.paraIdx ?? state.selAnchorIdx;
    const characterIds = Array.from(state.selCharIds);
    const channel = getCurrentSelectionChannel();
    const rawProse = (state.selRawProse || getSelectedExcerptText() || '').trim();
    const provider = resolveActiveImageProvider(providerId, undefined, channel);
    const btn = el.querySelector('#stnr-btn-img-generate');
    const liveLogBox = el.querySelector('#stnr-live-log-box');
    if (liveLogBox) liveLogBox.open = true;

    const abortCtrl = new AbortController();
    setActiveAbort(abortCtrl);
    btn.disabled = true;

    let promptText = promptEl.value.trim();
    let parsedResult = null;

    try {
      if ((!promptText || looksLikeRawProse(promptText)) && reader.autoGeneratePromptOnClick !== false) {
        parsedResult = await runPromptGenerationStep(abortCtrl);
        promptText = promptEl.value.trim();
      }
      if (!promptText) {
        setGenStep(null, '请先点「① 生成 tag」或在提示词框中输入内容。', true);
        return;
      }

      const lockedSize =
        reader.promptOrientationLock === 'portrait' || reader.promptOrientationLock === 'landscape'
          ? reader.promptOrientationLock
          : null;
      const reparsed = parseEditablePromptText(promptText, state.selGeneratedResult?.segments || [], {
        lockedSize,
      });
      const activeImages = reparsed.images.length ? reparsed.images : parsedResult?.images || [];
      if (!activeImages.length) {
        setGenStep('parse', '未解析出有效提示词，请检查标签内容。', true);
        return;
      }

      const resolveParaAnchor = (item) => {
        if (activeImages.length === 1 && state.selPreset !== 'chapter') {
          return defaultAnchorParaIdx;
        }
        return typeof item?.sourceLine === 'number' && Number.isFinite(item.sourceLine) && item.sourceLine >= 0
          ? item.sourceLine
          : defaultAnchorParaIdx;
      };

      const isSlashFallback = provider && provider.kind === 'custom-slash';
      const promptItems = activeImages.length > 1
        ? activeImages.map((item) => ({
            paragraphIndex: resolveParaAnchor(item),
            rawSelection: rawProse,
            tag: isSlashFallback
              ? formatPromptForSlashFallback(item, {
                  stylePresetId,
                  wrapperMode: reader.promptWrapperMode,
                  customWrapper: reader.customPromptWrapper,
                })
              : item.tag,
            negative: item.negative || '',
            size: item.size,
          }))
        : null;

      const primaryItem = activeImages[0];
      const jobParams = {
        chapterId: ch.chapterId,
        chapterIndex: state.selChapterIndex,
        chapterTitle: ch.title,
        paragraphIndex: resolveParaAnchor(primaryItem),
        rawSelection: rawProse || promptText,
        prompt: isSlashFallback
          ? formatPromptForSlashFallback(primaryItem, {
              stylePresetId,
              wrapperMode: reader.promptWrapperMode,
              customWrapper: reader.customPromptWrapper,
            })
          : primaryItem.tag,
        negativePrompt: primaryItem.negative || '',
        size: primaryItem.size,
        promptItems,
        characterIds,
        stylePresetId: isSlashFallback ? 'none' : stylePresetId,
        providerId,
        channel,
        maxImages: promptItems ? promptItems.length : channel === 'chapter' ? Number(reader.promptMaxImagesChapter || 4) : 1,
        triggerSource: 'manual',
        extraOptions: { messageIndex: ch.messageIndex },
      };

      if (useBg) {
        enqueueBackgroundTask(
          (onProgress) => generateChapterIllustration(jobParams, { onProgress }),
          {
            label: `手动配图 · ${ch.title}`,
            handlers: {
              onSuccess: async (res) => {
                updatePendingBadge();
                await afterIllustrationChanged(ch.chapterId);
                const cnt = res?.count || 1;
                logInfo('插图', `后台配图已挂载到「${ch.title}」阅读视图（共 ${cnt} 张）`);
                showToast(cnt > 1 ? `后台配图完成，共保存 ${cnt} 张` : '后台配图完成，已挂至对应段落');
              },
              onError: (err) => {
                updatePendingBadge();
                logError('插图', `后台配图失败：${err?.message || String(err)}`, { code: err?.code });
                showToast(`后台配图失败：${err?.message || String(err)}`);
              },
            },
          },
        );
        updatePendingBadge();
        closeSelectionModal();
        showToast('已加入后台生图队列，可继续阅读');
        return;
      }

      setGenStep('generate', promptItems ? `正在调用 st-chatu8 生成 ${promptItems.length} 张配图…` : '正在调用 st-chatu8 出图…');
      const res = await generateChapterIllustration(jobParams, {
        signal: abortCtrl.signal,
        onProgress: (text) => {
          setGenStep('generate', text);
        },
      });
      await afterIllustrationChanged(ch.chapterId);
      const cnt = res?.count || 1;
      setGenStep('done', cnt > 1 ? `完成！已保存 ${cnt} 张配图到本章与图库。` : '完成！配图已锚定到对应段落下方。');
      showToast(cnt > 1 ? `已生成 ${cnt} 张配图` : '配图已生成');
    } catch (err) {
      if (err?.code === 'aborted') {
        setGenStep(null, '已取消出图', true);
      } else {
        setGenStep('generate', `出图失败：${err?.message || String(err)}`, true);
      }
    } finally {
      btn.disabled = false;
      setActiveAbort(null);
    }
  });

  // Lightbox (with ‹ / › version switching, redraw & tag modify)
  el.querySelector('#stnr-lightbox').addEventListener('click', (e) => {
    if (e.target.id === 'stnr-lightbox') closeLightbox();
  });
  el.querySelector('#stnr-lightbox-close').addEventListener('click', closeLightbox);
  const switchLightboxVer = async (delta) => {
    const ill = state.lightboxItem;
    if (!ill) return;
    const updated = await switchIllustrationVersion(ill.chapterId, ill.id, { delta });
    if (updated) {
      syncLightboxView(updated);
      await afterIllustrationChanged(ill.chapterId);
    }
  };
  el.querySelector('#stnr-lightbox-prev-ver')?.addEventListener('click', () => switchLightboxVer(-1));
  el.querySelector('#stnr-lightbox-next-ver')?.addEventListener('click', () => switchLightboxVer(1));
  el.querySelector('#stnr-lightbox-side-prev')?.addEventListener('click', () => switchLightboxVer(-1));
  el.querySelector('#stnr-lightbox-side-next')?.addEventListener('click', () => switchLightboxVer(1));
  el.querySelector('#stnr-lightbox-redraw')?.addEventListener('click', async () => {
    const ill = state.lightboxItem;
    if (!ill) return;
    const btn = el.querySelector('#stnr-lightbox-redraw');
    const statusEl = el.querySelector('#stnr-lightbox-status');
    btn.disabled = true;
    if (statusEl) statusEl.textContent = '重绘中…';
    try {
      const updated = await redrawChapterIllustration(ill.chapterId, ill.id);
      syncLightboxView(updated);
      await afterIllustrationChanged(ill.chapterId);
      if (statusEl) statusEl.textContent = '已生成新版本';
      showToast('已重绘并保留历史版本');
    } catch (err) {
      if (statusEl) statusEl.textContent = `重绘失败：${err?.message || String(err)}`;
      showToast(`重绘失败：${err?.message || String(err)}`);
    } finally {
      btn.disabled = false;
    }
  });
  el.querySelector('#stnr-lightbox-edit-tag')?.addEventListener('click', () => {
    const modBox = el.querySelector('#stnr-lightbox-modify');
    const modInp = el.querySelector('#stnr-lightbox-modify-input');
    if (!modBox) return;
    const willOpen = modBox.hidden;
    modBox.hidden = !willOpen;
    if (willOpen && modInp) modInp.focus();
  });
  el.querySelector('#stnr-lightbox-modify-cancel')?.addEventListener('click', () => {
    const modBox = el.querySelector('#stnr-lightbox-modify');
    if (modBox) modBox.hidden = true;
  });
  el.querySelector('#stnr-lightbox-modify-apply')?.addEventListener('click', async () => {
    const ill = state.lightboxItem;
    const modInp = el.querySelector('#stnr-lightbox-modify-input');
    const applyBtn = el.querySelector('#stnr-lightbox-modify-apply');
    const statusEl = el.querySelector('#stnr-lightbox-status');
    if (!ill || !modInp) return;
    const demand = modInp.value.trim();
    if (!demand) {
      showToast('请输入改词需求');
      return;
    }
    applyBtn.disabled = true;
    if (statusEl) statusEl.textContent = '正在调用 st-chatu8 改词…';
    try {
      const newTag = await modifyTagWithChatu8({ currentTag: ill.prompt, userDemand: demand });
      if (!newTag) throw new Error('未能提取修改后的 tag');
      if (statusEl) statusEl.textContent = '改词完成，正在重绘…';
      const updated = await redrawChapterIllustration(ill.chapterId, ill.id, { overridePrompt: newTag });
      syncLightboxView(updated);
      await afterIllustrationChanged(ill.chapterId);
      modInp.value = '';
      el.querySelector('#stnr-lightbox-modify').hidden = true;
      if (statusEl) statusEl.textContent = '已改词并重绘';
      showToast('已改词并保存为新版本');
    } catch (err) {
      if (statusEl) statusEl.textContent = `改词失败：${err?.message || String(err)}`;
      showToast(`改词失败：${err?.message || String(err)}`);
    } finally {
      applyBtn.disabled = false;
    }
  });
  el.querySelector('#stnr-lightbox-jump').addEventListener('click', () => {
    const ill = state.lightboxItem;
    if (!ill) return;
    closeLightbox();
    closeDrawer();
    const chIdx = state.chapters.findIndex((c) => c.chapterId === ill.chapterId);
    showChapter(chIdx >= 0 ? chIdx : ill.chapterIndex || 0, {
      paragraphIndex: typeof ill.paragraphIndex === 'number' ? ill.paragraphIndex : null,
    });
  });
  el.querySelector('#stnr-lightbox-delete').addEventListener('click', async () => {
    const ill = state.lightboxItem;
    if (!ill) return;
    await removeChapterIllustration(ill.chapterId, ill.id);
    closeLightbox();
    await afterIllustrationChanged(ill.chapterId);
    showToast('已删除配图');
  });

  // TXT / EPUB Import modal
  el.querySelector('#stnr-import-close').addEventListener('click', closeImportModal);
  el.querySelector('#stnr-import-cancel').addEventListener('click', closeImportModal);
  const splitTextarea = el.querySelector('#stnr-split-textarea');
  const updateSplitOffset = () => {
    const pos = splitTextarea.selectionStart || 0;
    el.querySelector('#stnr-split-offset-label').textContent =
      `光标位置：${pos} / ${splitTextarea.value.length}`;
  };
  splitTextarea.addEventListener('click', updateSplitOffset);
  splitTextarea.addEventListener('keyup', updateSplitOffset);
  el.querySelector('#stnr-split-cancel').addEventListener('click', closeSplitEditor);
  el.querySelector('#stnr-split-apply').addEventListener('click', () => {
    if (state.splitTargetIndex === null || !state.importSession) return;
    const offset = splitTextarea.selectionStart || Math.floor(splitTextarea.value.length / 2);
    state.importSession.chapters = splitChapterAtOffset(
      state.importSession.chapters,
      state.splitTargetIndex,
      offset,
      el.querySelector('#stnr-split-new-title').value,
    );
    closeSplitEditor();
    renderImportPreview();
  });

  const reparseSession = async () => {
    if (!state.importSession) return;
    const encoding = el.querySelector('#stnr-import-encoding').value;
    const customRegex = el.querySelector('#stnr-import-regex').value;
    try {
      const reloaded = await loadNovelSource(state.importSession.bytes, encoding, state.importSession.fileName);
      if (reloaded.format === 'epub' && !customRegex.trim()) {
        state.importSession = { ...reloaded, chapters: reloaded.chapters, parseError: reloaded.error };
      } else {
        const parsed = buildImportPreview(reloaded.text, { patterns: DEFAULT_CHAPTER_PATTERNS, customRegex });
        state.importSession = { ...reloaded, chapters: parsed.chapters, parseError: parsed.error };
      }
      renderImportPreview();
    } catch (err) {
      const errEl = el.querySelector('#stnr-import-error');
      errEl.textContent = err?.message || String(err);
      errEl.hidden = false;
    }
  };

  el.querySelector('#stnr-import-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const errEl = el.querySelector('#stnr-import-error');
    errEl.hidden = true;
    try {
      const customRegex = el.querySelector('#stnr-import-regex').value;
      const loaded = await loadNovelSource(file, el.querySelector('#stnr-import-encoding').value);
      if (loaded.format === 'epub' && !customRegex.trim()) {
        state.importSession = { ...loaded, chapters: loaded.chapters, parseError: loaded.error };
      } else {
        const parsed = buildImportPreview(loaded.text, { patterns: DEFAULT_CHAPTER_PATTERNS, customRegex });
        state.importSession = { ...loaded, chapters: parsed.chapters, parseError: parsed.error };
      }
      el.querySelector('#stnr-import-book-title').value = loaded.suggestedTitle;
      renderImportPreview();
    } catch (err) {
      errEl.textContent = err?.message || String(err);
      errEl.hidden = false;
    }
  });
  el.querySelector('#stnr-import-encoding').addEventListener('change', reparseSession);
  el.querySelector('#stnr-import-reparse').addEventListener('click', reparseSession);

  el.querySelector('#stnr-import-confirm').addEventListener('click', async () => {
    if (!state.importSession?.chapters?.length) return;
    const progressWrap = el.querySelector('#stnr-import-progress');
    const progressText = el.querySelector('#stnr-import-progress-text');
    const progressFill = el.querySelector('#stnr-import-progress-fill');
    const errEl = el.querySelector('#stnr-import-error');
    const confirmBtn = el.querySelector('#stnr-import-confirm');
    const skipDups = el.querySelector('#stnr-import-skip-dups').checked;

    errEl.hidden = true;
    progressWrap.hidden = false;
    confirmBtn.disabled = true;
    try {
      const res = await commitImportToChat(
        {
          chapters: state.importSession.chapters,
          bookTitle: el.querySelector('#stnr-import-book-title').value.trim() || state.importSession.suggestedTitle,
          author: state.importSession.author || '',
          sourceFileName: state.importSession.fileName,
          sourceEncoding: state.importSession.encoding,
          sourceHash: state.importSession.sourceHash,
          skipDuplicates: skipDups,
          allowDuplicateConfirm: !skipDups,
        },
        (p) => {
          progressText.textContent = `${p.current}/${p.total} (${p.percent}%) — ${p.title || ''}`;
          progressFill.style.width = `${p.percent}%`;
        },
      );
      showToast(
        res.savedToLocalOnly
          ? `已保存 ${res.importedCount} 章到本地书架`
          : `导入完成：写入 ${res.importedCount} 章，跳过 ${res.skippedCount} 章`,
      );
      closeImportModal();
      state.importSession = null;
      await openReader(res.localKey || null);
    } catch (err) {
      errEl.textContent = err?.message || String(err);
      errEl.hidden = false;
      confirmBtn.disabled = false;
    }
  });

  // Resize listener for slide mode
  window.addEventListener('resize', () => {
    if (state.isOpen && state.view === 'reader' && ensureExtensionSettings().reader.pageTurnMode === 'slide') {
      recomputeSlidePagesKeepingAnchor();
    }
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (!state.isOpen) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
      return;
    }
    if (e.key === 'Escape') {
      if (!el.querySelector('#stnr-lightbox').hidden) closeLightbox();
      else if (!el.querySelector('#stnr-select-modal').hidden) closeSelectionModal();
      else if (!el.querySelector('#stnr-import-modal').hidden) closeImportModal();
      else if (state.activeDrawer) closeDrawer();
      else if (state.menuVisible) setMenuVisible(false);
      else if (state.view === 'reader') openHub('bookshelf');
      else closeAll();
    } else if (state.view === 'reader' && e.key === 'ArrowLeft') {
      if (ensureExtensionSettings().reader.pageTurnMode === 'slide') flipSlidePage(-1);
      else if (state.currentIndex > 0) showChapter(state.currentIndex - 1);
    } else if (state.view === 'reader' && e.key === 'ArrowRight') {
      if (ensureExtensionSettings().reader.pageTurnMode === 'slide') flipSlidePage(1);
      else if (state.currentIndex < state.chapters.length - 1) showChapter(state.currentIndex + 1);
    }
  });
}

function refreshExternalToolbarActions() {
  if (!rootEl) return;
  const host = rootEl.querySelector('#stnr-ext-actions');
  if (!host) return;
  host.textContent = '';
  for (const action of listToolbarActions()) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stnr-ghost-btn stnr-sm-btn';
    btn.title = action.title || action.label;
    btn.textContent = action.label;
    btn.addEventListener('click', () => action.onClick(globalThis.STNovelReader.getSnapshot()));
    host.appendChild(btn);
  }
}

function syncVersionLabels() {
  getLocalVersion().then((v) => {
    const hubVer = rootEl?.querySelector('#stnr-hub-version');
    if (hubVer) hubVer.textContent = `v${v}`;
    rootEl?.querySelectorAll('[data-version-label]').forEach((el) => {
      el.textContent = `v${v}`;
    });
  });
}

function showToast(message) {
  if (!rootEl) return;
  const toast = rootEl.querySelector('#stnr-toast');
  toast.textContent = message;
  toast.hidden = false;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 2600);
}

/* -------------------------------------------------------------------------- */
/* Public API for other SillyTavern extensions                                */
/* -------------------------------------------------------------------------- */

globalThis.STNovelReader = {
  version: '1.2.3',
  openHub,
  open: openReader,
  close: closeAll,
  openImportModal,
  openSelectionModal,
  getSnapshot: () => ({
    isOpen: state.isOpen,
    view: state.view,
    chatKey: getCurrentChatKey(),
    bookMeta: ensureBookMetadata(),
    currentIndex: state.currentIndex,
    currentChapter: state.chapters[state.currentIndex] || null,
    chapterCount: state.chapters.length,
  }),
  getChapters: () => extractChaptersFromChat(),
  goToChapter: (index) => showChapter(index),
  listBookmarks: () => listBookmarks(),
  registerImageProvider,
  listImageProviders: () => getAvailableImageProviders(),
  registerAdapter,
  listAdapters,
  registerToolbarAction: (action) => {
    const unsub = registerToolbarAction(action);
    refreshExternalToolbarActions();
    return () => {
      unsub();
      refreshExternalToolbarActions();
    };
  },
  on,
  off,
  checkForUpdates: () => checkRemoteUpdate(),
  updateExtension: () => triggerExtensionUpdate(getSTContext()),
};

function init() {
  const ctx = getSTContext();
  if (!ctx) return;

  initChatu8Listener();
  on('log:added', () => renderLogViewers());
  on('log:cleared', () => renderLogViewers());
  on('providers:changed', () => {
    if (!rootEl) return;
    if (state.isOpen && state.view === 'hub' && state.hubTab === 'settings') refreshHubProvidersUI();
    if (!rootEl.querySelector('#stnr-select-modal')?.hidden) refreshSelectionProviderStatus();
  });

  mountFloatingEntry();
  mountSettingsPanel({
    onOpenHub: (tab) => openHub(tab),
    onOpenReader: () => openReader(),
    onOpenImport: () => openImportModal(),
  });

  const events = getEventTypes(ctx);
  if (ctx.eventSource && typeof ctx.eventSource.on === 'function') {
    if (events.CHAT_CHANGED) {
      ctx.eventSource.on(events.CHAT_CHANGED, () => {
        state.prefetchedChapterIds.clear();
        state.prefetchedPageBuckets.clear();
        state.pageFlipCounter = 0;
        emit('chat:changed', { chatKey: getCurrentChatKey() });
        if (state.isOpen && state.view === 'reader') reloadBookAndRestore();
        else if (state.isOpen && state.view === 'hub' && state.hubTab === 'bookshelf') renderBookshelf();
      });
    }
    const refresh = () => {
      if (state.isOpen && state.view === 'reader') reloadBookAndRestore();
    };
    if (events.MESSAGE_DELETED) ctx.eventSource.on(events.MESSAGE_DELETED, refresh);
    if (events.MESSAGE_EDITED) ctx.eventSource.on(events.MESSAGE_EDITED, refresh);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && state.isOpen && state.view === 'reader' && state.chapters.length > 0) {
      saveCurrentProgressNow(true);
      flushPendingProgressSave();
    }
  });
  window.addEventListener('beforeunload', () => {
    if (state.isOpen && state.view === 'reader' && state.chapters.length > 0) {
      saveCurrentProgressNow(true);
      flushPendingProgressSave();
    }
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => setTimeout(init, 200));
} else {
  setTimeout(init, 200);
}
