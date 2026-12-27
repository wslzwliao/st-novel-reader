/**
 * st-novel-reader v1.2.0 — Standalone SillyTavern Novel Reader Extension
 *
 * Features:
 *  - Bookshelf & unified full Settings Hub (default entry)
 *  - Seamless 3-chapter continuous scroll window (zero jump on append/trim)
 *  - Flicker-free CSS multi-column slide pagination (is-measuring + stride + fragment count)
 *  - Current-screen / current-page auto-capture, native text selection mini-bubble,
 *    and double-click / double-tap paragraph selection modal
 *  - Generic multi-provider image extension selector (no hardcoded vendor plugin),
 *    multi-select character references, plugin-managed style presets, background queue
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
  enqueueBackgroundIllustration,
  generateChapterIllustration,
  getActiveProviderCharacters,
  getActiveProviderStatus,
  getAllBookIllustrations,
  getAvailableImageProviders,
  getChapterIllustrations,
  getPendingGenerationCount,
  getProviderInventory,
  registerImageProvider,
  removeChapterIllustration,
  resolveActiveImageProvider,
} from './modules/image-provider.js';
import {
  DEFAULT_NOVELAI_V5_SPEC,
  buildEditablePromptOutput,
  formatPromptForPlugin,
  generatePromptsFromProse,
  looksLikeRawProse,
  parseGeneratedPromptOutput,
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
  deleteBookBackup,
  ensureBookMetadata,
  ensureExtensionSettings,
  getBookBackup,
  getCurrentChatKey,
  getEventTypes,
  getLegacyChatKey,
  getSTContext,
  getSavedProgressFallback,
  listBookBackups,
  pickLatestProgress,
  removeBookFromRegistry,
  syncBookRegistry,
  updateReaderSettings,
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
  state.pageIndex = Math.max(0, Math.min(state.totalPages - 1, idx));
  applySlideOffset(0, false);
  updateStatusDisplay();
  saveCurrentProgressNow(immediateSave);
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
        if (!byPara.has(ill.paragraphIndex)) byPara.set(ill.paragraphIndex, []);
        byPara.get(ill.paragraphIndex).push(ill);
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

  const cap = document.createElement('figcaption');
  const txt = document.createElement('span');
  txt.textContent = (ill.rawSelection || ill.prompt || '章节配图').slice(0, 48);
  txt.style.overflow = 'hidden';
  txt.style.textOverflow = 'ellipsis';
  txt.style.whiteSpace = 'nowrap';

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

  cap.append(txt, del);
  card.append(img, cap);
  return card;
}

async function refreshSingleChapterIllustrations(chapterId) {
  const chIdx = state.chapters.findIndex((c) => c.chapterId === chapterId);
  if (chIdx < 0) return;

  const isSlide = ensureExtensionSettings().reader.pageTurnMode === 'slide';
  if (isSlide) {
    if (chIdx === state.currentIndex) {
      await renderSlideChapter(chIdx);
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
  const canvas = rootEl.querySelector('#stnr-canvas');
  if (!startEl || !canvas?.contains(startEl)) {
    hideSelectionBubble();
    return;
  }

  const block = startEl.closest('.stnr-para-block');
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
    sameOpt.textContent = '跟随单图插件';
    selectEl.appendChild(sameOpt);
  }

  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  const usable = providers.filter((p) => p.available && p.kind !== 'custom-slash');
  autoOpt.textContent = usable.length ? '自动选择首个可用插件' : '自动（当前未检测到插件）';
  selectEl.appendChild(autoOpt);

  for (const p of providers) {
    // Show matching custom channel option cleanly
    if (isChapter && p.id === 'custom:single') continue;
    if (!isChapter && p.id === 'custom:chapter') continue;
    const opt = document.createElement('option');
    opt.value = p.id;
    const tag =
      p.kind === 'js-api'
        ? p.supportsPromptGen
          ? '插件+提示词'
          : '插件'
        : p.kind === 'slash'
          ? '命令兜底'
          : '自定义命令';
    opt.textContent = `[${tag}] ${p.name}${p.available ? '' : '（待配置）'}`;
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
  container.textContent = '';
  if (!chars.length) {
    const hint = document.createElement('span');
    hint.className = 'stnr-cfg-hint';
    hint.textContent = '当前插件未提供角色参考列表。';
    container.appendChild(hint);
    return;
  }
  for (const ch of chars) {
    const id = String(ch.id || ch.name || '');
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `stnr-char-chip${selectedSet.has(id) ? ' is-selected' : ''}`;
    chip.textContent = ch.name || ch.title || id;
    chip.addEventListener('click', () => {
      if (selectedSet.has(id)) selectedSet.delete(id);
      else selectedSet.add(id);
      chip.classList.toggle('is-selected', selectedSet.has(id));
      onToggle?.(Array.from(selectedSet));
    });
    container.appendChild(chip);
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
  const charBox = rootEl.querySelector('#stnr-hub-default-chars');
  const reader = ensureExtensionSettings().reader;

  populateProviderSelect(singleSel, 'single');
  populateProviderSelect(chapterSel, 'chapter');

  if (singleCmdInp) singleCmdInp.value = reader.customSingleCommand || '';
  if (chapterCmdInp) chapterCmdInp.value = reader.customChapterCommand || '';

  const genModeSel = rootEl.querySelector('#stnr-hub-prompt-gen-mode');
  const outFmtSel = rootEl.querySelector('#stnr-hub-prompt-output-format');
  const wrapSel = rootEl.querySelector('#stnr-hub-prompt-wrapper-mode');
  const wrapField = rootEl.querySelector('#stnr-hub-custom-wrapper-field');
  const wrapInp = rootEl.querySelector('#stnr-hub-custom-wrapper');
  const maxSingleInp = rootEl.querySelector('#stnr-hub-max-single');
  const maxChapterInp = rootEl.querySelector('#stnr-hub-max-chapter');
  const specArea = rootEl.querySelector('#stnr-hub-prompt-spec');

  if (genModeSel) genModeSel.value = reader.promptGenMode || 'auto';
  if (outFmtSel) outFmtSel.value = reader.promptOutputFormat || 'json';
  if (wrapSel) wrapSel.value = reader.promptWrapperMode || 'none';
  if (wrapField) wrapField.hidden = (reader.promptWrapperMode || 'none') !== 'custom';
  if (wrapInp) wrapInp.value = reader.customPromptWrapper || '';
  if (maxSingleInp) maxSingleInp.value = String(reader.promptMaxImagesSingle || 1);
  if (maxChapterInp) maxChapterInp.value = String(reader.promptMaxImagesChapter || 4);
  if (specArea) specArea.value = reader.promptSpecText || DEFAULT_NOVELAI_V5_SPEC;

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
    invHint.textContent = `已检测到 ${inv.jsCount} 个 JS 接口插件 · ${inv.slashCount} 个生图斜杠命令 · 共 ${inv.allSlashCommands.length} 个酒馆斜杠命令可用于自定义补全。`;
  }

  const singleStatus = await getActiveProviderStatus(null, undefined, 'single');
  if (singleStatusEl) singleStatusEl.textContent = singleStatus.label;

  const chapterStatus = await getActiveProviderStatus(null, undefined, 'chapter');
  if (chapterStatusEl) chapterStatusEl.textContent = chapterStatus.label;

  const chars = await getActiveProviderCharacters(null, undefined, 'single');
  const defaults = new Set(reader.defaultCharacterIds || []);
  renderCharacterChips(charBox, chars, defaults, (nextIds) => {
    updateReaderSettings({ defaultCharacterIds: nextIds });
  });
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
      anchor = state.selPageIndices[0];
      defaultPreset = 'page';
    } else {
      anchor = nonEmptyIndices[0];
      defaultPreset = 'context';
    }
  }
  state.selAnchorIdx = anchor;
  state.selOverridePrompt = nativeSelected;
  state.selRawProse = nativeSelected;
  state.selGeneratedResult = null;
  state.selCharIds = new Set(ensureExtensionSettings().reader.defaultCharacterIds || []);

  const promptEl = rootEl.querySelector('#stnr-img-prompt');
  if (promptEl) promptEl.value = '';
  const metaEl = rootEl.querySelector('#stnr-prompt-parse-meta');
  if (metaEl) metaEl.textContent = '尚未生成提示词：点「① 生成提示词」，或直接点下方按钮自动按规范生成并调用插件';
  const thinkBox = rootEl.querySelector('#stnr-thinking-box');
  const thinkText = rootEl.querySelector('#stnr-thinking-text');
  if (thinkBox) {
    thinkBox.hidden = true;
    thinkBox.open = false;
  }
  if (thinkText) thinkText.textContent = '';

  buildSelectionUnits(defaultPreset, nativeSelected);

  const modal = rootEl.querySelector('#stnr-select-modal');
  modal.hidden = false;
  rootEl.querySelector('#stnr-img-msg').textContent = '';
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
    badge.textContent = channel === 'chapter' ? '整章/多图' : '单图插件';
  }
  populateProviderSelect(sel, channel);

  const preferredId = sel?.value || null;
  const status = await getActiveProviderStatus(preferredId, undefined, channel);
  statusEl.textContent = status.label;
  if (genPromptBtn) {
    genPromptBtn.textContent = status.supportsPromptGen ? '① 让插件生成提示词' : '① 生成提示词';
  }
  genBtn.disabled = !status.available;
  genBtn.textContent = channel === 'chapter' ? '② 调用插件整章出图' : '② 调用插件生成配图';

  state.selAvailableChars = await getActiveProviderCharacters(preferredId, undefined, channel);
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

function openLightbox(ill) {
  state.lightboxItem = ill;
  rootEl.querySelector('#stnr-lightbox-img').src = ill.dataUrl;
  rootEl.querySelector('#stnr-lightbox-prompt').textContent = ill.rawSelection || ill.prompt || '';
  rootEl.querySelector('#stnr-lightbox').hidden = false;
}

function closeLightbox() {
  state.lightboxItem = null;
  const lb = rootEl?.querySelector('#stnr-lightbox');
  if (lb) lb.hidden = true;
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

  // Hub dual-channel provider selectors & custom slash command inputs
  el.querySelector('#stnr-hub-refresh-providers').addEventListener('click', () => {
    refreshHubProvidersUI();
    showToast('已重新扫描 JS 插件与酒馆斜杠命令');
  });
  el.querySelector('#stnr-hub-provider-select').addEventListener('change', (e) => {
    updateReaderSettings({ activeImageAdapterId: e.target.value });
    refreshHubProvidersUI();
  });
  el.querySelector('#stnr-hub-chapter-provider-select').addEventListener('change', (e) => {
    updateReaderSettings({ chapterImageAdapterId: e.target.value });
    refreshHubProvidersUI();
  });
  el.querySelector('#stnr-hub-custom-single-cmd').addEventListener('change', (e) => {
    updateReaderSettings({ customSingleCommand: e.target.value.trim() });
    refreshHubProvidersUI();
  });
  el.querySelector('#stnr-hub-custom-chapter-cmd').addEventListener('change', (e) => {
    updateReaderSettings({ customChapterCommand: e.target.value.trim() });
    refreshHubProvidersUI();
  });

  // Hub prompt-generation & NovelAI V5 spec controls
  el.querySelector('#stnr-hub-prompt-gen-mode')?.addEventListener('change', (e) => {
    updateReaderSettings({ promptGenMode: e.target.value });
  });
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
  el.querySelector('#stnr-hub-prompt-spec')?.addEventListener('change', (e) => {
    const val = e.target.value.trim();
    updateReaderSettings({ promptSpecText: val === DEFAULT_NOVELAI_V5_SPEC.trim() ? '' : val });
  });
  el.querySelector('#stnr-hub-reset-spec')?.addEventListener('click', () => {
    updateReaderSettings({ promptSpecText: '' });
    const specArea = el.querySelector('#stnr-hub-prompt-spec');
    if (specArea) specArea.value = DEFAULT_NOVELAI_V5_SPEC;
    showToast('已恢复默认 NovelAI 4.5/V5 规范与思考清单');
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

  const getSelectedCharNames = () => {
    const names = [];
    for (const ch of state.selAvailableChars || []) {
      const id = String(ch.id || ch.name || '');
      if (state.selCharIds.has(id)) names.push(ch.name || ch.title || id);
    }
    return names;
  };

  const runPromptGenerationStep = async () => {
    const ch = state.chapters[state.selChapterIndex];
    if (!ch) throw new Error('未找到当前章节。');
    const prose = (state.selRawProse || getSelectedExcerptText() || '').trim();
    if (!prose) throw new Error('请先选择要配图的正文段落。');

    const reader = ensureExtensionSettings().reader;
    const channel = getCurrentSelectionChannel();
    const providerId = el.querySelector('#stnr-img-provider-select').value;
    const provider = resolveActiveImageProvider(providerId, undefined, channel);
    const stylePresetId = el.querySelector('#stnr-style-preset-select').value;
    const characterIds = Array.from(state.selCharIds);
    const characterNames = getSelectedCharNames();

    const genPromptBtn = el.querySelector('#stnr-btn-gen-prompt');
    const msgEl = el.querySelector('#stnr-img-msg');
    const metaEl = el.querySelector('#stnr-prompt-parse-meta');
    const promptEl = el.querySelector('#stnr-img-prompt');
    const thinkBox = el.querySelector('#stnr-thinking-box');
    const thinkText = el.querySelector('#stnr-thinking-text');

    if (genPromptBtn) genPromptBtn.disabled = true;
    msgEl.textContent =
      provider?.supportsPromptGen && reader.promptGenMode !== 'st-llm'
        ? `正在将正文交给 ${provider.name} 生成提示词…`
        : '正在按书写规范生成提示词…';

    try {
      const res = await generatePromptsFromProse({
        prose,
        chapterTitle: ch.title,
        contextText: getNearbyContextText(),
        provider,
        stylePresetId,
        characterIds,
        characterNames,
        channel,
      });

      state.selGeneratedResult = res;
      promptEl.value = res.formattedText || buildEditablePromptOutput(res, reader);

      const summaryParts = res.images.map((it, idx) => {
        const label = it.position || `图${idx + 1}`;
        const ori = it.size === 'landscape' ? '横' : '竖';
        const chars = it.characters?.length ? `${it.characters.length}人` : '景';
        return `${label}(${ori}/${chars})`;
      });
      const srcLabel = res.source === 'plugin' ? `由 ${res.providerName} 生成` : '由酒馆模型生成';
      metaEl.textContent = `${srcLabel} · 已解析 ${res.images.length} 张：${summaryParts.join(' · ')}`;

      if (thinkBox && thinkText) {
        if (reader.showThinkingPreview !== false && res.thinking) {
          thinkText.textContent = res.thinking;
          thinkBox.hidden = false;
        } else {
          thinkText.textContent = '';
          thinkBox.hidden = true;
        }
      }

      msgEl.textContent = '提示词已生成，可直接微调后点「② 调用插件生成配图」。';
      return res;
    } finally {
      if (genPromptBtn) genPromptBtn.disabled = false;
    }
  };

  el.querySelector('#stnr-btn-gen-prompt')?.addEventListener('click', async () => {
    const msgEl = el.querySelector('#stnr-img-msg');
    try {
      await runPromptGenerationStep();
    } catch (err) {
      msgEl.textContent = `生成提示词失败：${err?.message || String(err)}`;
    }
  });

  // Step 2: Hand generated prompts (auto-running Step 1 if still empty/raw prose) to selected image plugin
  el.querySelector('#stnr-btn-img-generate').addEventListener('click', async () => {
    const ch = state.chapters[state.selChapterIndex];
    if (!ch) return;
    const reader = ensureExtensionSettings().reader;
    const msgEl = el.querySelector('#stnr-img-msg');
    const promptEl = el.querySelector('#stnr-img-prompt');
    const providerId = el.querySelector('#stnr-img-provider-select').value;
    const stylePresetId = el.querySelector('#stnr-style-preset-select').value;
    const useBg = el.querySelector('#stnr-sel-bg-mode').checked;
    const min = Math.min(state.selStart, state.selEnd);
    const defaultAnchorParaIdx = state.selUnits[min]?.paraIdx ?? state.selAnchorIdx;
    const characterIds = Array.from(state.selCharIds);
    const channel = getCurrentSelectionChannel();
    const rawProse = (state.selRawProse || getSelectedExcerptText() || '').trim();

    let promptText = promptEl.value.trim();
    let parsedResult = null;
    const btn = el.querySelector('#stnr-btn-img-generate');

    // Auto-generate prompt first if textarea is empty or user pasted raw prose directly
    if ((!promptText || looksLikeRawProse(promptText)) && reader.autoGeneratePromptOnClick !== false) {
      btn.disabled = true;
      try {
        parsedResult = await runPromptGenerationStep();
        promptText = promptEl.value.trim();
      } catch (err) {
        msgEl.textContent = `自动生成提示词失败：${err?.message || String(err)}`;
        btn.disabled = false;
        return;
      } finally {
        btn.disabled = false;
      }
    }

    if (!promptText) {
      msgEl.textContent = '请先点「① 生成提示词」或在提示词框中输入内容。';
      return;
    }

    // Re-parse current textarea so user edits to JSON/tags/wrapper are honored
    const reparsed = parseGeneratedPromptOutput(promptText, state.selGeneratedResult?.paragraphMap || []);
    const activeImages = reparsed.images.length ? reparsed.images : parsedResult?.images || [];
    const outputFormat = reader.promptOutputFormat || 'json';
    const wrapperMode = reader.promptWrapperMode || 'none';
    const customWrapper = reader.customPromptWrapper || '';

    const resolveParaAnchor = (item) => {
      if (item?.matchedParagraph?.localLineIndex !== undefined) {
        const unit = state.selUnits[min + item.matchedParagraph.localLineIndex];
        if (unit && typeof unit.paraIdx === 'number') return unit.paraIdx;
      }
      return defaultAnchorParaIdx;
    };

    const isJsonOutput = outputFormat === 'json' && wrapperMode === 'none';
    const promptItems =
      activeImages.length > 1
        ? activeImages.map((item) => ({
            paragraphIndex: resolveParaAnchor(item),
            rawSelection: item.matchedParagraph?.text || rawProse,
            prompt: formatPromptForPlugin(item, { outputFormat, wrapperMode, customWrapper, stylePresetId }),
            aspectRatio: item.aspectRatio || '3:4',
            structured: item.structured || null,
            skipStyleAppend: outputFormat === 'json' || wrapperMode !== 'none',
          }))
        : null;

    const primaryItem = activeImages[0] || null;
    const jobParams = {
      chapterId: ch.chapterId,
      chapterIndex: state.selChapterIndex,
      chapterTitle: ch.title,
      paragraphIndex: primaryItem ? resolveParaAnchor(primaryItem) : defaultAnchorParaIdx,
      rawSelection: rawProse || promptText,
      prompt: primaryItem && !promptItems && reparsed.parsedAs === 'json'
        ? formatPromptForPlugin(primaryItem, { outputFormat, wrapperMode, customWrapper, stylePresetId })
        : promptText,
      aspectRatio: primaryItem?.aspectRatio || '3:4',
      structured: primaryItem?.structured || null,
      promptItems,
      characterIds,
      stylePresetId: isJsonOutput || wrapperMode !== 'none' ? 'none' : stylePresetId,
      providerId,
      channel,
      maxImages: promptItems ? promptItems.length : channel === 'chapter' ? Number(reader.promptMaxImagesChapter || 4) : 1,
      extraOptions: {
        __skipStyleAppend: outputFormat === 'json' || wrapperMode !== 'none',
      },
    };

    if (useBg) {
      enqueueBackgroundIllustration(jobParams, {
        onSuccess: async (res) => {
          updatePendingBadge();
          await afterIllustrationChanged(ch.chapterId);
          const cnt = res?.count || 1;
          showToast(cnt > 1 ? `后台配图完成，共保存 ${cnt} 张` : '后台配图完成，已挂至对应段落');
        },
        onError: (err) => {
          updatePendingBadge();
          showToast(`后台配图失败：${err?.message || String(err)}`);
        },
      });
      updatePendingBadge();
      closeSelectionModal();
      showToast('已加入后台生图队列，可继续阅读');
      return;
    }

    btn.disabled = true;
    msgEl.textContent = promptItems ? `正在调用插件生成 ${promptItems.length} 张配图…` : '正在调用所选插件出图…';
    try {
      const res = await generateChapterIllustration(jobParams, {
        onProgress: (info) => {
          msgEl.textContent = `生成进度：${typeof info === 'string' ? info : JSON.stringify(info)}`;
        },
      });
      await afterIllustrationChanged(ch.chapterId);
      const cnt = res?.count || 1;
      msgEl.textContent = cnt > 1 ? `已保存 ${cnt} 张配图到本章与全书图库。` : '配图已完成并锚定到对应段落下方。';
      showToast(cnt > 1 ? `已生成 ${cnt} 张配图` : '配图已生成');
    } catch (err) {
      msgEl.textContent = `生成失败：${err?.message || String(err)}`;
    } finally {
      btn.disabled = false;
    }
  });

  // Lightbox
  el.querySelector('#stnr-lightbox').addEventListener('click', (e) => {
    if (e.target.id === 'stnr-lightbox') closeLightbox();
  });
  el.querySelector('#stnr-lightbox-close').addEventListener('click', closeLightbox);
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
