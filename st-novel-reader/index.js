/**
 * st-novel-reader v1.1.0 — Authentic yuedu-inspired SillyTavern Novel Reader Extension
 * Target path: public/scripts/extensions/third-party/st-novel-reader/index.js
 * Minimum SillyTavern version: 1.12.0
 */

import {
  DEFAULT_CHAPTER_PATTERNS,
  mergeChapterWithNext,
  removePreviewChapter,
  renameChapter,
  splitChapterAtOffset,
} from './modules/chapter-parser.js';
import {
  createBaiBaiAdapter,
  generateChapterIllustration,
  getAllBookIllustrations,
  getBaiBaiBackendStatus,
  getBaiBaiCharacters,
  getChapterIllustrations,
  removeChapterIllustration,
} from './modules/baibai-image.js';
import { addBookmark, listBookmarks, removeBookmark } from './modules/bookmarks.js';
import {
  buildImportPreview,
  commitImportToChat,
  detectDuplicateImport,
  loadTxtSource,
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
  renderChapterTextSafely,
  scheduleProgressSave,
} from './modules/reader.js';
import {
  ensureBookMetadata,
  ensureExtensionSettings,
  getCurrentChatKey,
  getEventTypes,
  getSTContext,
  updateReaderSettings,
} from './modules/storage.js';
import { mountSettingsPanel } from './ui/settings.js';

const EXTENSION_BASE_URL = new URL('.', import.meta.url).href;

const state = {
  isOpen: false,
  menuVisible: false,
  chapters: [],
  currentIndex: 0,
  currentParagraphs: [], // non-empty paragraph strings for active chapter
  tocFilter: '',
  activeDrawer: null, // 'toc' | 'settings' | 'gallery' | 'bookmarks' | null
  chapterIllustrations: [],
  bookIllustrations: [],
  collapsedParas: new Set(),

  // Pagination (slide mode)
  pageIndex: 0,
  totalPages: 1,
  pageWidth: 0,
  pendingLastPage: false,

  // Touch / click detection (yuedu pattern: single tap = menu/flip, dblclick/dbltap = select)
  lastTap: null,
  singleTapTimer: null,
  touchStart: null,

  // Paragraph selection modal ("选取正文")
  selAnchorIdx: 0,
  selUnits: [], // { paraIdx, text }
  selStart: 0,
  selEnd: 0,
  selPreset: 'context',

  // Lightbox
  lightboxItem: null,

  // TXT import modal
  importSession: null,
  splitTargetIndex: null,
  toastTimer: null,
};

let rootEl = null;

/* -------------------------------------------------------------------------- */
/* DOM mounting                                                               */
/* -------------------------------------------------------------------------- */

async function ensureReaderDom() {
  if (rootEl && document.body.contains(rootEl)) return rootEl;

  const existing = document.getElementById('stnr-root');
  if (existing) {
    rootEl = existing;
    return rootEl;
  }

  const res = await fetch(`${EXTENSION_BASE_URL}ui/reader.html`);
  if (!res.ok) throw new Error(`无法加载阅读器界面模板 (${res.status})`);
  const html = await res.text();
  const tmp = document.createElement('div');
  tmp.innerHTML = html;
  rootEl = tmp.firstElementChild;
  document.body.appendChild(rootEl);

  bindEvents(rootEl);
  return rootEl;
}

function mountFloatingEntry() {
  if (document.getElementById('stnr-floating-entry')) return;
  const settings = ensureExtensionSettings();
  const btn = document.createElement('button');
  btn.id = 'stnr-floating-entry';
  btn.type = 'button';
  btn.className = 'stnr-floating-entry';
  btn.title = '打开 ST Novel Reader 小说阅读器';
  btn.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg><span>阅读器</span>';
  btn.hidden = settings.reader.showEntryButton === false;
  btn.addEventListener('click', () => openReader());
  document.body.appendChild(btn);
}

/* -------------------------------------------------------------------------- */
/* Core open / close / chapter lifecycle                                      */
/* -------------------------------------------------------------------------- */

export async function openReader() {
  await ensureReaderDom();
  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);

  state.isOpen = true;
  state.menuVisible = false;
  rootEl.hidden = false;
  rootEl.classList.remove('is-menu-open');
  applyReaderThemeVariables(rootEl, settings.reader);
  syncSettingsUI(settings.reader);
  refreshExternalToolbarActions();

  await reloadBookAndRestore(ctx);
  emit('reader:opened', {
    bookMeta: ensureBookMetadata(ctx),
    chapterCount: state.chapters.length,
  });
}

export function closeReader() {
  if (!rootEl) return;
  state.isOpen = false;
  setMenuVisible(false);
  closeDrawer();
  rootEl.hidden = true;
  emit('reader:closed', {});
}

function setMenuVisible(visible) {
  state.menuVisible = Boolean(visible);
  if (!rootEl) return;
  rootEl.classList.toggle('is-menu-open', state.menuVisible);
  rootEl.querySelector('#stnr-overlay-top').setAttribute('aria-hidden', String(!state.menuVisible));
  rootEl.querySelector('#stnr-overlay-bottom').setAttribute('aria-hidden', String(!state.menuVisible));
}

async function reloadBookAndRestore(ctx = getSTContext()) {
  const settings = ensureExtensionSettings(ctx);
  const bookMeta = ensureBookMetadata(ctx);
  state.chapters = extractChaptersFromChat(ctx);
  state.bookIllustrations = await getAllBookIllustrations(ctx);

  rootEl.querySelector('#stnr-book-title').textContent = bookMeta.title || '未命名书籍';
  rootEl.querySelector('#stnr-gallery-btn-label').textContent =
    `图库 (${state.bookIllustrations.filter((i) => i.dataUrl).length})`;
  updateBookmarkCount();

  if (state.chapters.length === 0) {
    rootEl.querySelector('#stnr-scroll-viewport').hidden = true;
    rootEl.querySelector('#stnr-slide-viewport').hidden = true;
    rootEl.querySelector('#stnr-empty-state').hidden = false;
    rootEl.querySelector('#stnr-status-title').textContent = '';
    rootEl.querySelector('#stnr-status-progress').textContent = '0 / 0 章';
    rootEl.querySelector('#stnr-current-chapter-indicator').textContent = '0 / 0 章';
    return;
  }

  let targetIdx = 0;
  let restoreScrollTop = 0;
  if (settings.reader.autoRestoreProgress && bookMeta.progress) {
    if (bookMeta.progress.chapterId) {
      const found = state.chapters.findIndex((c) => c.chapterId === bookMeta.progress.chapterId);
      if (found >= 0) targetIdx = found;
    } else if (typeof bookMeta.progress.chapterIndex === 'number') {
      targetIdx = Math.max(0, Math.min(state.chapters.length - 1, bookMeta.progress.chapterIndex));
    }
    restoreScrollTop = Number(bookMeta.progress.scrollTop) || 0;
  }

  await showChapter(targetIdx, { scrollTop: restoreScrollTop });
}

export async function showChapter(index, { scrollTop = 0, scrollRatio = null, paragraphIndex = null, goToEnd = false } = {}) {
  if (!rootEl || state.chapters.length === 0) return;
  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);
  const clamped = Math.max(0, Math.min(state.chapters.length - 1, index));
  state.currentIndex = clamped;
  state.pendingLastPage = Boolean(goToEnd);

  const chapter = state.chapters[clamped];
  state.currentParagraphs = splitParagraphLines(chapter.content);
  state.chapterIllustrations = (await getChapterIllustrations(chapter.chapterId, ctx)).filter((i) => Boolean(i.dataUrl));

  rootEl.querySelector('#stnr-empty-state').hidden = true;
  rootEl.querySelector('#stnr-current-chapter-indicator').textContent =
    `${clamped + 1} / ${state.chapters.length} 章`;
  rootEl.querySelector('#stnr-status-title').textContent = chapter.title;
  rootEl.querySelector('#stnr-btn-prev').disabled = clamped <= 0;
  rootEl.querySelector('#stnr-btn-next').disabled = clamped >= state.chapters.length - 1;

  const isSlide = settings.reader.pageTurnMode === 'slide';
  rootEl.querySelector('#stnr-scroll-viewport').hidden = isSlide;
  rootEl.querySelector('#stnr-slide-viewport').hidden = !isSlide;

  if (isSlide) {
    renderChapterInto(rootEl.querySelector('#stnr-slide-columns'), chapter, settings.reader);
    requestAnimationFrame(() => {
      recomputeSlidePages();
      if (paragraphIndex !== null) {
        jumpSlideToParagraph(paragraphIndex);
      } else if (state.pendingLastPage) {
        setSlidePage(Math.max(0, state.totalPages - 1));
        state.pendingLastPage = false;
      } else {
        setSlidePage(0);
      }
    });
  } else {
    renderChapterInto(rootEl.querySelector('#stnr-article'), chapter, settings.reader);
    const vp = rootEl.querySelector('#stnr-scroll-viewport');
    requestAnimationFrame(() => {
      if (paragraphIndex !== null) {
        const el = vp.querySelector(`[data-para-index="${paragraphIndex}"]`);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          highlightParagraphTemporarily(el);
        }
      } else if (scrollRatio !== null && vp.scrollHeight > vp.clientHeight) {
        vp.scrollTop = Math.round(scrollRatio * (vp.scrollHeight - vp.clientHeight));
      } else {
        vp.scrollTop = Math.max(0, scrollTop);
      }
      updateStatusDisplay();
    });
  }

  scheduleProgressSave({
    chapterIndex: clamped,
    chapterId: chapter.chapterId,
    scrollTop: Math.max(0, scrollTop),
  }, ctx);

  if (state.activeDrawer === 'toc') renderToc();
  emit('chapter:changed', { chapter, index: clamped, bookMeta: ensureBookMetadata(ctx) });
}

function splitParagraphLines(content) {
  return String(content ?? '').split(/\r?\n/);
}

function renderChapterInto(container, chapter, readerSettings) {
  if (!container) return;
  const isSlide = readerSettings.pageTurnMode === 'slide';

  let headerEl;
  let chapterIllEl;
  let parasEl;

  if (isSlide) {
    container.textContent = '';
    headerEl = document.createElement('header');
    headerEl.className = 'stnr-chapter-header';
    const metaEl = document.createElement('div');
    metaEl.className = 'stnr-chapter-meta';
    const titleEl = document.createElement('h1');
    titleEl.className = 'stnr-chapter-title';
    headerEl.append(metaEl, titleEl);

    chapterIllEl = document.createElement('section');
    chapterIllEl.className = 'stnr-illustrations';
    chapterIllEl.hidden = true;

    parasEl = document.createElement('div');
    parasEl.className = 'stnr-paragraphs';

    container.append(headerEl, chapterIllEl, parasEl);
  } else {
    headerEl = container.querySelector('#stnr-chapter-header');
    chapterIllEl = container.querySelector('#stnr-chapter-illustrations');
    parasEl = container.querySelector('#stnr-paragraphs');
  }

  const sourceLabel = chapter.recoveredFrom === 'extra' ? '原文直读' : '恢复索引';
  headerEl.querySelector('.stnr-chapter-meta').textContent =
    `第 ${state.currentIndex + 1} / ${state.chapters.length} 章 · ${chapter.charCount.toLocaleString()} 字 · ${sourceLabel}`;
  headerEl.querySelector('.stnr-chapter-title').textContent = chapter.title;

  // Group illustrations by paragraphIndex (null => top of chapter)
  const byPara = new Map();
  const chapterLevel = [];
  if (readerSettings.showIllustrations) {
    for (const ill of state.chapterIllustrations) {
      if (typeof ill.paragraphIndex === 'number' && ill.paragraphIndex >= 0) {
        if (!byPara.has(ill.paragraphIndex)) byPara.set(ill.paragraphIndex, []);
        byPara.get(ill.paragraphIndex).push(ill);
      } else {
        chapterLevel.push(ill);
      }
    }
  }

  if (chapterLevel.length > 0) {
    chapterIllEl.textContent = '';
    for (const ill of chapterLevel) {
      chapterIllEl.appendChild(buildIllustrationCard(ill, chapter.title));
    }
    chapterIllEl.hidden = false;
  } else {
    chapterIllEl.hidden = true;
  }

  // Render paragraphs safely via textContent only (zero HTML injection, 100% verbatim!)
  parasEl.textContent = '';
  const frag = document.createDocumentFragment();
  const lines = state.currentParagraphs;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const paraIlls = byPara.get(i) || [];

    if (line.length === 0 && paraIlls.length === 0) {
      const blank = document.createElement('div');
      blank.className = 'stnr-blank-line';
      blank.setAttribute('aria-hidden', 'true');
      frag.appendChild(blank);
      continue;
    }

    const block = document.createElement('div');
    block.className = 'stnr-para-block';
    block.dataset.paraIndex = String(i);

    if (line.length > 0) {
      const wrap = document.createElement('div');
      wrap.className = 'stnr-para-text-wrap';
      wrap.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        openSelectionModal(i);
      });
      const p = document.createElement('p');
      p.className = 'stnr-paragraph';
      p.textContent = line;
      wrap.appendChild(p);
      block.appendChild(wrap);
    }

    if (paraIlls.length > 0) {
      const illWrap = document.createElement('div');
      illWrap.className = 'stnr-para-illustrations';
      const foldKey = `${chapter.chapterId}:${i}`;
      const isCollapsed = state.collapsedParas.has(foldKey)
        ? !readerSettings.collapseImages
        : Boolean(readerSettings.collapseImages);

      if (isCollapsed) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'stnr-fold-btn';
        btn.textContent = `展开配图（${paraIlls.length} 张）`;
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          state.collapsedParas.add(foldKey);
          renderChapterInto(container, chapter, readerSettings);
          if (isSlide) requestAnimationFrame(recomputeSlidePages);
        });
        illWrap.appendChild(btn);
      } else {
        for (const ill of paraIlls) {
          illWrap.appendChild(buildIllustrationCard(ill, chapter.title));
        }
      }
      block.appendChild(illWrap);
    }

    frag.appendChild(block);
  }

  parasEl.appendChild(frag);
}

function buildIllustrationCard(ill, fallbackTitle) {
  const fig = document.createElement('figure');
  fig.className = 'stnr-ill-card';
  const img = document.createElement('img');
  img.src = ill.dataUrl;
  img.alt = ill.rawSelection || ill.prompt || fallbackTitle;
  img.addEventListener('click', (e) => {
    e.stopPropagation();
    openLightbox(ill);
  });
  const cap = document.createElement('figcaption');
  const txt = document.createElement('span');
  txt.textContent = (ill.rawSelection || ill.prompt || '章节配图').slice(0, 42);
  txt.style.overflow = 'hidden';
  txt.style.textOverflow = 'ellipsis';
  txt.style.whiteSpace = 'nowrap';
  cap.appendChild(txt);
  fig.append(img, cap);
  return fig;
}

function highlightParagraphTemporarily(blockEl) {
  const wrap = blockEl.querySelector('.stnr-para-text-wrap');
  if (!wrap) return;
  wrap.classList.add('is-highlighted');
  setTimeout(() => wrap.classList.remove('is-highlighted'), 1800);
}

/* -------------------------------------------------------------------------- */
/* Paginated Slide Mode helpers                                               */
/* -------------------------------------------------------------------------- */

function recomputeSlidePages() {
  const vp = rootEl?.querySelector('#stnr-slide-viewport');
  const cols = rootEl?.querySelector('#stnr-slide-columns');
  if (!vp || !cols || vp.hidden) return;
  const w = Math.floor(vp.clientWidth);
  const h = Math.floor(vp.clientHeight - 62);
  if (w <= 0 || h <= 0) return;

  state.pageWidth = w;
  cols.style.width = `${w}px`;
  cols.style.height = `${h}px`;
  cols.style.columnWidth = `${w}px`;

  const pages = Math.max(1, Math.ceil((cols.scrollWidth - 4) / w));
  state.totalPages = pages;
  if (state.pageIndex >= pages) state.pageIndex = pages - 1;
  applySlideOffset(0, false);
  updateStatusDisplay();
}

function setSlidePage(idx) {
  state.pageIndex = Math.max(0, Math.min(state.totalPages - 1, idx));
  applySlideOffset(0, false);
  updateStatusDisplay();
}

function applySlideOffset(dx, dragging) {
  const cols = rootEl?.querySelector('#stnr-slide-columns');
  if (!cols) return;
  cols.classList.toggle('is-dragging', Boolean(dragging));
  const base = -(state.pageIndex * state.pageWidth);
  cols.style.transform = `translate3d(${base + dx}px, 0, 0)`;
}

function jumpSlideToParagraph(paraIdx) {
  const cols = rootEl?.querySelector('#stnr-slide-columns');
  if (!cols || !state.pageWidth) return;
  const target = cols.querySelector(`[data-para-index="${paraIdx}"]`);
  if (!target) return;
  const relLeft = target.getBoundingClientRect().left - cols.getBoundingClientRect().left;
  setSlidePage(Math.floor(Math.max(0, relLeft) / state.pageWidth));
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
      showChapter(state.currentIndex - 1, { goToEnd: true });
    }
  }
}

function updateStatusDisplay() {
  const settings = ensureExtensionSettings();
  const isSlide = settings.reader.pageTurnMode === 'slide';
  const slider = rootEl.querySelector('#stnr-progress-slider');
  const pctEl = rootEl.querySelector('#stnr-progress-text');
  const statusEl = rootEl.querySelector('#stnr-status-progress');

  if (state.chapters.length === 0) {
    pctEl.textContent = '0%';
    statusEl.textContent = '0 / 0 章';
    return;
  }

  if (isSlide) {
    const cur = Math.min(state.totalPages, state.pageIndex + 1);
    slider.min = '1';
    slider.max = String(Math.max(1, state.totalPages));
    slider.value = String(cur);
    pctEl.textContent = `${cur}/${state.totalPages}`;
    statusEl.textContent = `${cur}/${state.totalPages} · ${state.currentIndex + 1}/${state.chapters.length}章`;
  } else {
    const vp = rootEl.querySelector('#stnr-scroll-viewport');
    const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const pct = maxScroll > 0 ? Math.round((vp.scrollTop / maxScroll) * 100) : 100;
    slider.min = '0';
    slider.max = '100';
    slider.value = String(pct);
    pctEl.textContent = `${pct}%`;
    statusEl.textContent = `${pct}% · ${state.currentIndex + 1}/${state.chapters.length}章`;
  }
}

/* -------------------------------------------------------------------------- */
/* Bottom-sheet Drawer (TOC / Settings / Gallery / Bookmarks)                 */
/* -------------------------------------------------------------------------- */

function openDrawer(name) {
  setMenuVisible(false);
  state.activeDrawer = name;
  const titles = {
    toc: '章节目录',
    settings: '阅读设置',
    gallery: `本书图库（${state.bookIllustrations.filter((i) => i.dataUrl).length}）`,
    bookmarks: '书签列表',
  };
  rootEl.querySelector('#stnr-drawer-title').textContent = titles[name] || '';
  rootEl.querySelector('#stnr-pane-toc').hidden = name !== 'toc';
  rootEl.querySelector('#stnr-pane-settings').hidden = name !== 'settings';
  rootEl.querySelector('#stnr-pane-gallery').hidden = name !== 'gallery';
  rootEl.querySelector('#stnr-pane-bookmarks').hidden = name !== 'bookmarks';
  rootEl.querySelector('#stnr-drawer-backdrop').hidden = false;

  if (name === 'toc') renderToc();
  if (name === 'settings') syncSettingsUI(ensureExtensionSettings().reader);
  if (name === 'gallery') renderGalleryPane();
  if (name === 'bookmarks') renderBookmarksPane();
}

function closeDrawer() {
  state.activeDrawer = null;
  if (rootEl) rootEl.querySelector('#stnr-drawer-backdrop').hidden = true;
}

function renderToc() {
  const listEl = rootEl.querySelector('#stnr-toc-list');
  listEl.textContent = '';
  const countMap = new Map();
  for (const ill of state.bookIllustrations) {
    if (!ill.dataUrl) continue;
    countMap.set(ill.chapterId, (countMap.get(ill.chapterId) || 0) + 1);
  }
  const q = state.tocFilter.trim().toLowerCase();
  const frag = document.createDocumentFragment();
  state.chapters.forEach((ch, idx) => {
    if (q && !ch.title.toLowerCase().includes(q)) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stnr-toc-item';
    if (idx === state.currentIndex) btn.classList.add('is-active');
    const label = document.createElement('span');
    label.className = 'stnr-toc-item-label';
    label.textContent = ch.title;
    const meta = document.createElement('span');
    meta.className = 'stnr-toc-item-meta';
    const imgCount = countMap.get(ch.chapterId) || 0;
    meta.textContent = imgCount > 0 ? `${imgCount} 图` : `${ch.charCount.toLocaleString()} 字`;
    btn.append(label, meta);
    btn.addEventListener('click', () => {
      closeDrawer();
      showChapter(idx);
    });
    frag.appendChild(btn);
  });
  listEl.appendChild(frag);
}

function renderGalleryPane() {
  const grid = rootEl.querySelector('#stnr-gallery-grid');
  grid.textContent = '';
  const valid = state.bookIllustrations.filter((i) => Boolean(i.dataUrl));
  if (valid.length === 0) {
    const p = document.createElement('p');
    p.className = 'stnr-integration-msg';
    p.style.gridColumn = '1 / -1';
    p.style.textAlign = 'center';
    p.style.padding = '36px 0';
    p.textContent = '本书暂无配图。双击正文任意段落或点底部「生图」，即可选取片段调用柏宝绘配图。';
    grid.appendChild(p);
    return;
  }

  for (const ill of valid) {
    const item = document.createElement('div');
    item.className = 'stnr-gallery-item';
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'stnr-gallery-thumb';
    const img = document.createElement('img');
    img.src = ill.dataUrl;
    img.alt = ill.rawSelection || ill.prompt || '配图';
    thumb.appendChild(img);
    thumb.addEventListener('click', () => openLightbox(ill));

    const meta = document.createElement('div');
    meta.className = 'stnr-gallery-meta';
    const label = document.createElement('span');
    label.className = 'stnr-num';
    const pPart = typeof ill.paragraphIndex === 'number' ? ` · P${ill.paragraphIndex + 1}` : '';
    label.textContent = `第 ${(ill.chapterIndex ?? 0) + 1} 章${pPart}`;
    const jump = document.createElement('button');
    jump.type = 'button';
    jump.className = 'stnr-text-btn';
    jump.textContent = '定位';
    jump.addEventListener('click', () => {
      closeDrawer();
      const chIdx = state.chapters.findIndex((c) => c.chapterId === ill.chapterId);
      showChapter(chIdx >= 0 ? chIdx : ill.chapterIndex || 0, {
        paragraphIndex: typeof ill.paragraphIndex === 'number' ? ill.paragraphIndex : null,
      });
    });
    meta.append(label, jump);
    item.append(thumb, meta);
    grid.appendChild(item);
  }
}

function updateBookmarkCount() {
  const count = listBookmarks().length;
  const el = rootEl?.querySelector('#stnr-bm-btn-label');
  if (el) el.textContent = `书签(${count})`;
}

function renderBookmarksPane() {
  const listEl = rootEl.querySelector('#stnr-bookmark-list');
  listEl.textContent = '';
  const items = listBookmarks();
  updateBookmarkCount();
  if (items.length === 0) {
    const p = document.createElement('p');
    p.className = 'stnr-integration-msg';
    p.textContent = '暂无书签。阅读时双击段落或在顶部添加书签即可记录位置。';
    listEl.appendChild(p);
    return;
  }
  for (const bm of items) {
    const card = document.createElement('div');
    card.className = 'stnr-bookmark-item';
    const title = document.createElement('button');
    title.type = 'button';
    title.className = 'stnr-bookmark-title';
    title.textContent = bm.chapterTitle;
    title.addEventListener('click', () => {
      closeDrawer();
      const idx = state.chapters.findIndex((c) => c.chapterId === bm.chapterId);
      showChapter(idx >= 0 ? idx : bm.chapterIndex || 0, {
        scrollTop: bm.scrollTop || 0,
        scrollRatio: typeof bm.scrollRatio === 'number' ? bm.scrollRatio : null,
      });
    });
    const ex = document.createElement('p');
    ex.className = 'stnr-bookmark-excerpt';
    ex.textContent = bm.excerpt || '（无正文摘录）';
    const meta = document.createElement('div');
    meta.className = 'stnr-bookmark-meta';
    const pct = document.createElement('span');
    pct.textContent = `位置 ${Math.round((bm.scrollRatio || 0) * 100)}%`;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'stnr-text-btn';
    del.textContent = '删除';
    del.addEventListener('click', async () => {
      await removeBookmark(bm.id);
      renderBookmarksPane();
      showToast('已删除书签');
    });
    meta.append(pct, del);
    card.append(title, ex, meta);
    listEl.appendChild(card);
  }
}

function syncSettingsUI(reader) {
  rootEl.querySelectorAll('.stnr-mode-card').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.mode === reader.pageTurnMode);
  });
  rootEl.querySelectorAll('.stnr-theme-chip').forEach((btn) => {
    btn.classList.toggle('is-active', !reader.useCustomColors && btn.dataset.theme === reader.theme);
  });
  rootEl.querySelectorAll('.stnr-font-chip').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.font === reader.fontFamily);
  });
  rootEl.querySelector('#stnr-val-font-size').textContent = `${reader.fontSize}px`;
  rootEl.querySelector('#stnr-val-line-height').textContent = Number(reader.lineHeight).toFixed(1);
  rootEl.querySelector('#stnr-val-para-gap').textContent = `${reader.paragraphSpacing}px`;
  rootEl.querySelector('#stnr-val-width').textContent = `${reader.contentWidth}px`;
  rootEl.querySelector('#stnr-set-indent').checked = Boolean(reader.textIndent);
  rootEl.querySelector('#stnr-set-show-illustrate').checked = Boolean(reader.showIllustrations);
  rootEl.querySelector('#stnr-set-collapse-images').checked = Boolean(reader.collapseImages);
  rootEl.querySelector('#stnr-set-custom-colors').checked = Boolean(reader.useCustomColors);
  rootEl.querySelector('#stnr-set-bg').value = reader.customBg;
  rootEl.querySelector('#stnr-set-text').value = reader.customText;
}

/* -------------------------------------------------------------------------- */
/* yuedu-style Double-Click / Double-Tap Selection Modal ("选取正文")          */
/* -------------------------------------------------------------------------- */

async function openSelectionModal(anchorParaIdx = null) {
  const chapter = state.chapters[state.currentIndex];
  if (!chapter) return;

  setMenuVisible(false);
  const nativeSelected = window.getSelection()?.toString().trim() || '';

  // Find default non-empty anchor paragraph
  const nonEmptyIndices = [];
  for (let i = 0; i < state.currentParagraphs.length; i++) {
    if (state.currentParagraphs[i].trim().length > 0) nonEmptyIndices.push(i);
  }
  if (nonEmptyIndices.length === 0) return;

  let anchor = anchorParaIdx;
  if (anchor === null || !state.currentParagraphs[anchor]?.trim()) {
    anchor = nonEmptyIndices[0];
  }
  state.selAnchorIdx = anchor;
  buildSelectionUnits('context', nativeSelected);

  rootEl.querySelector('#stnr-select-modal').hidden = false;
  rootEl.querySelector('#stnr-baibai-msg').textContent = '';

  const status = await getBaiBaiBackendStatus();
  rootEl.querySelector('#stnr-baibai-status').textContent = `柏宝绘：${status.label}`;
  rootEl.querySelector('#stnr-btn-baibai-generate').disabled = !status.available;

  const chars = await getBaiBaiCharacters();
  const sel = rootEl.querySelector('#stnr-baibai-character');
  sel.textContent = '';
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = '不指定角色参考';
  sel.appendChild(noneOpt);
  for (const ch of chars) {
    const opt = document.createElement('option');
    opt.value = ch.id || ch.name || '';
    opt.textContent = ch.name || ch.title || ch.id;
    sel.appendChild(opt);
  }
}

function buildSelectionUnits(preset, overridePrompt = '') {
  state.selPreset = preset;
  const all = [];
  for (let i = 0; i < state.currentParagraphs.length; i++) {
    const t = state.currentParagraphs[i].trim();
    if (t.length > 0) all.push({ paraIdx: i, text: state.currentParagraphs[i] });
  }
  const anchorPos = Math.max(0, all.findIndex((u) => u.paraIdx >= state.selAnchorIdx));

  if (preset === 'chapter') {
    state.selUnits = all;
    state.selStart = 0;
    state.selEnd = Math.max(0, all.length - 1);
  } else if (preset === 'current') {
    const start = Math.max(0, anchorPos - 2);
    const end = Math.min(all.length - 1, anchorPos + 2);
    state.selUnits = all.slice(start, end + 1);
    const localIdx = anchorPos - start;
    state.selStart = localIdx;
    state.selEnd = localIdx;
  } else {
    // 'context': surrounding window centered on clicked paragraph (yuedu style!)
    const start = Math.max(0, anchorPos - 4);
    const end = Math.min(all.length - 1, anchorPos + 4);
    state.selUnits = all.slice(start, end + 1);
    state.selStart = Math.max(0, anchorPos - start - 1);
    state.selEnd = Math.min(state.selUnits.length - 1, anchorPos - start + 1);
  }

  rootEl.querySelector('#stnr-sel-preset-context').classList.toggle('is-active', preset === 'context');
  rootEl.querySelector('#stnr-sel-preset-current').classList.toggle('is-active', preset === 'current');
  rootEl.querySelector('#stnr-sel-preset-chapter').classList.toggle('is-active', preset === 'chapter');

  renderSelectionUnits(overridePrompt);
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
      if (idx < min) {
        state.selStart = idx;
      } else if (idx > max) {
        state.selEnd = idx;
      } else if (min !== max) {
        if (idx - min <= max - idx) state.selStart = idx;
        else state.selEnd = idx;
      }
      renderSelectionUnits();
    });
    box.appendChild(btn);
  });

  const chosen = overridePrompt || getSelectedExcerptText();
  rootEl.querySelector('#stnr-select-summary').textContent =
    `点击段落可扩展或缩小范围 · 已选 ${chosen.length} 字`;
  rootEl.querySelector('#stnr-baibai-prompt').value = chosen;
}

function closeSelectionModal() {
  if (rootEl) rootEl.querySelector('#stnr-select-modal').hidden = true;
}

/* -------------------------------------------------------------------------- */
/* Fullscreen Lightbox                                                        */
/* -------------------------------------------------------------------------- */

function openLightbox(ill) {
  state.lightboxItem = ill;
  rootEl.querySelector('#stnr-lightbox-img').src = ill.dataUrl;
  rootEl.querySelector('#stnr-lightbox-prompt').textContent = ill.rawSelection || ill.prompt || '章节配图';
  rootEl.querySelector('#stnr-lightbox').hidden = false;
}

function closeLightbox() {
  state.lightboxItem = null;
  if (rootEl) rootEl.querySelector('#stnr-lightbox').hidden = true;
}

/* -------------------------------------------------------------------------- */
/* TXT Import Modal                                                           */
/* -------------------------------------------------------------------------- */

export async function openImportModal() {
  await ensureReaderDom();
  if (!state.isOpen) await openReader();
  setMenuVisible(false);
  closeDrawer();
  rootEl.querySelector('#stnr-import-modal').hidden = false;
  rootEl.querySelector('#stnr-import-error').hidden = true;
}

function closeImportModal() {
  rootEl.querySelector('#stnr-import-modal').hidden = true;
}

function renderImportPreview() {
  const session = state.importSession;
  const summaryEl = rootEl.querySelector('#stnr-import-summary');
  const previewEl = rootEl.querySelector('#stnr-import-preview');
  const confirmBtn = rootEl.querySelector('#stnr-import-confirm');
  const errEl = rootEl.querySelector('#stnr-import-error');

  if (!session) {
    summaryEl.textContent = '请选择本地 TXT 文件进行章节识别预览。';
    previewEl.textContent = '';
    confirmBtn.disabled = true;
    return;
  }
  if (session.parseError) {
    errEl.textContent = session.parseError;
    errEl.hidden = false;
    confirmBtn.disabled = true;
    return;
  }
  errEl.hidden = true;

  const dup = detectDuplicateImport(session.chapters, session.sourceHash);
  const totalChars = session.chapters.reduce((sum, c) => sum + c.charCount, 0);
  summaryEl.textContent =
    `文件：${session.fileName} · 编码：${session.encoding} · ${session.chapters.length} 章 · ${totalChars.toLocaleString()} 字` +
    (dup.hasDuplicates ? ` · 提示：检测到 ${dup.duplicateChapterCount} 个重复章节` : '');

  previewEl.textContent = '';
  const frag = document.createDocumentFragment();
  session.chapters.forEach((ch, idx) => {
    const row = document.createElement('div');
    row.className = 'stnr-preview-row';
    const num = document.createElement('span');
    num.className = 'stnr-preview-idx stnr-num';
    num.textContent = `#${idx + 1}`;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'stnr-input stnr-preview-title';
    input.value = ch.title;
    input.addEventListener('change', () => {
      session.chapters = renameChapter(session.chapters, idx, input.value);
    });
    const count = document.createElement('span');
    count.className = 'stnr-preview-count stnr-num';
    count.textContent = `${ch.charCount.toLocaleString()} 字`;
    const splitBtn = document.createElement('button');
    splitBtn.type = 'button';
    splitBtn.className = 'stnr-text-btn';
    splitBtn.textContent = '拆分';
    splitBtn.disabled = ch.charCount < 2;
    splitBtn.addEventListener('click', () => openSplitEditor(idx));
    const mergeBtn = document.createElement('button');
    mergeBtn.type = 'button';
    mergeBtn.className = 'stnr-text-btn';
    mergeBtn.textContent = '合并';
    mergeBtn.disabled = idx >= session.chapters.length - 1;
    mergeBtn.addEventListener('click', () => {
      session.chapters = mergeChapterWithNext(session.chapters, idx, true);
      renderImportPreview();
    });
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'stnr-text-btn';
    delBtn.textContent = '移除';
    delBtn.addEventListener('click', () => {
      session.chapters = removePreviewChapter(session.chapters, idx);
      renderImportPreview();
    });
    row.append(num, input, count, splitBtn, mergeBtn, delBtn);
    frag.appendChild(row);
  });
  previewEl.appendChild(frag);
  confirmBtn.disabled = session.chapters.length === 0;
}

function openSplitEditor(chapterIndex) {
  const ch = state.importSession?.chapters?.[chapterIndex];
  if (!ch) return;
  state.splitTargetIndex = chapterIndex;
  const panel = rootEl.querySelector('#stnr-split-editor');
  const textarea = rootEl.querySelector('#stnr-split-textarea');
  const midpoint = Math.floor(ch.content.length / 2);
  rootEl.querySelector('#stnr-split-editor-label').textContent = `拆分 #${chapterIndex + 1}：${ch.title}`;
  rootEl.querySelector('#stnr-split-new-title').value = '';
  textarea.value = ch.content;
  panel.hidden = false;
  textarea.focus();
  textarea.setSelectionRange(midpoint, midpoint);
  rootEl.querySelector('#stnr-split-offset-label').textContent = `光标位置：${midpoint} / ${ch.content.length}`;
}

function closeSplitEditor() {
  state.splitTargetIndex = null;
  if (rootEl) rootEl.querySelector('#stnr-split-editor').hidden = true;
}

/* -------------------------------------------------------------------------- */
/* Event Wiring                                                               */
/* -------------------------------------------------------------------------- */

function bindEvents(el) {
  // Overlay menu buttons
  el.querySelector('#stnr-btn-close').addEventListener('click', closeReader);
  el.querySelector('#stnr-btn-import').addEventListener('click', openImportModal);
  el.querySelector('#stnr-btn-empty-import').addEventListener('click', openImportModal);
  el.querySelector('#stnr-btn-open-bookmarks').addEventListener('click', () => openDrawer('bookmarks'));
  el.querySelector('#stnr-btn-drawer-toc').addEventListener('click', () => openDrawer('toc'));
  el.querySelector('#stnr-btn-drawer-settings').addEventListener('click', () => openDrawer('settings'));
  el.querySelector('#stnr-btn-drawer-gallery').addEventListener('click', () => openDrawer('gallery'));
  el.querySelector('#stnr-btn-open-select').addEventListener('click', () => openSelectionModal());

  el.querySelector('#stnr-btn-prev').addEventListener('click', () => showChapter(state.currentIndex - 1));
  el.querySelector('#stnr-btn-next').addEventListener('click', () => showChapter(state.currentIndex + 1));

  // Drawer backdrop close
  el.querySelector('#stnr-drawer-backdrop').addEventListener('click', (e) => {
    if (e.target.id === 'stnr-drawer-backdrop') closeDrawer();
  });
  el.querySelector('#stnr-btn-close-drawer').addEventListener('click', closeDrawer);

  // Canvas single-tap / left-right tap / touch swipe / scroll progress
  const canvas = el.querySelector('#stnr-canvas');
  canvas.addEventListener('click', (e) => {
    if (e.target.closest('button, input, select, textarea, a, figure, .stnr-empty-state')) return;
    if ((window.getSelection()?.toString().trim() || '').length > 0) return;

    if (state.singleTapTimer) {
      clearTimeout(state.singleTapTimer);
      state.singleTapTimer = null;
      return; // second click of dblclick
    }
    const clientX = e.clientX;
    state.singleTapTimer = setTimeout(() => {
      state.singleTapTimer = null;
      if ((window.getSelection()?.toString().trim() || '').length > 0) return;
      const settings = ensureExtensionSettings();
      if (state.menuVisible) {
        setMenuVisible(false);
        return;
      }
      if (settings.reader.pageTurnMode === 'slide') {
        const ratio = clientX / Math.max(1, window.innerWidth);
        if (ratio < 0.25) { flipSlidePage(-1); return; }
        if (ratio > 0.75) { flipSlidePage(1); return; }
      }
      setMenuVisible(true);
    }, 220);
  });

  // Mobile double-tap & horizontal swipe
  canvas.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || e.target.closest('button, input, select, textarea, figure')) return;
    const t = e.touches[0];
    const paraEl = e.target.closest('[data-para-index]');
    state.touchStart = {
      x: t.clientX,
      y: t.clientY,
      time: Date.now(),
      paraIdx: paraEl ? Number(paraEl.dataset.paraIndex) : null,
      locked: null,
    };
  }, { passive: true });

  canvas.addEventListener('touchmove', (e) => {
    const ts = state.touchStart;
    if (!ts || e.touches.length !== 1) return;
    if (ensureExtensionSettings().reader.pageTurnMode !== 'slide') return;
    const dx = e.touches[0].clientX - ts.x;
    const dy = e.touches[0].clientY - ts.y;
    if (!ts.locked && Math.hypot(dx, dy) > 10) {
      ts.locked = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
    }
    if (ts.locked === 'x') {
      applySlideOffset(dx, true);
    }
  }, { passive: true });

  canvas.addEventListener('touchend', (e) => {
    const ts = state.touchStart;
    state.touchStart = null;
    if (!ts || !e.changedTouches[0]) return;
    const dx = e.changedTouches[0].clientX - ts.x;
    const dy = e.changedTouches[0].clientY - ts.y;
    const isSlide = ensureExtensionSettings().reader.pageTurnMode === 'slide';

    if (isSlide && ts.locked === 'x') {
      if (Math.abs(dx) >= 48) {
        flipSlidePage(dx < 0 ? 1 : -1);
      } else {
        applySlideOffset(0, false);
      }
      return;
    }

    if (Math.hypot(dx, dy) > 10) return;
    if ((window.getSelection()?.toString().trim() || '').length > 0) return;

    const now = Date.now();
    if (state.lastTap && now - state.lastTap.time < 280 && Math.hypot(dx, dy) < 28) {
      state.lastTap = null;
      if (state.singleTapTimer) {
        clearTimeout(state.singleTapTimer);
        state.singleTapTimer = null;
      }
      if (ts.paraIdx !== null && Number.isFinite(ts.paraIdx)) {
        openSelectionModal(ts.paraIdx);
      }
      return;
    }
    state.lastTap = { time: now, x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY };
  }, { passive: true });

  // Scroll progress tracking
  const scrollVp = el.querySelector('#stnr-scroll-viewport');
  let raf = 0;
  scrollVp.addEventListener('scroll', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      updateStatusDisplay();
      const ch = state.chapters[state.currentIndex];
      if (ch) {
        const max = Math.max(0, scrollVp.scrollHeight - scrollVp.clientHeight);
        scheduleProgressSave({
          chapterIndex: state.currentIndex,
          chapterId: ch.chapterId,
          scrollTop: Math.round(scrollVp.scrollTop),
          scrollRatio: max > 0 ? scrollVp.scrollTop / max : 0,
        });
      }
    });
  });

  // Bottom bar slider
  el.querySelector('#stnr-progress-slider').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    if (ensureExtensionSettings().reader.pageTurnMode === 'slide') {
      setSlidePage(val - 1);
    } else {
      const max = Math.max(0, scrollVp.scrollHeight - scrollVp.clientHeight);
      scrollVp.scrollTop = (max * val) / 100;
      updateStatusDisplay();
    }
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

  // Settings handlers
  const applyAndRefresh = (patch, rerender = false) => {
    const next = updateReaderSettings(patch);
    applyReaderThemeVariables(rootEl, next);
    syncSettingsUI(next);
    if (rerender && state.chapters[state.currentIndex]) {
      showChapter(state.currentIndex);
    } else if (next.pageTurnMode === 'slide') {
      requestAnimationFrame(recomputeSlidePages);
    }
  };

  el.querySelectorAll('.stnr-mode-card').forEach((btn) => {
    btn.addEventListener('click', () => applyAndRefresh({ pageTurnMode: btn.dataset.mode }, true));
  });
  el.querySelectorAll('.stnr-theme-chip').forEach((btn) => {
    btn.addEventListener('click', () => applyAndRefresh({ theme: btn.dataset.theme, useCustomColors: false }));
  });
  el.querySelectorAll('.stnr-font-chip').forEach((btn) => {
    btn.addEventListener('click', () => applyAndRefresh({ fontFamily: btn.dataset.font }));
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
      applyAndRefresh({ [key]: nextVal });
    });
  });

  el.querySelector('#stnr-set-indent').addEventListener('change', (e) => applyAndRefresh({ textIndent: e.target.checked }));
  el.querySelector('#stnr-set-show-illustrate').addEventListener('change', (e) => applyAndRefresh({ showIllustrations: e.target.checked }, true));
  el.querySelector('#stnr-set-collapse-images').addEventListener('change', (e) => {
    state.collapsedParas.clear();
    applyAndRefresh({ collapseImages: e.target.checked }, true);
  });
  el.querySelector('#stnr-set-custom-colors').addEventListener('change', (e) => applyAndRefresh({ useCustomColors: e.target.checked }));
  el.querySelector('#stnr-set-bg').addEventListener('input', (e) => applyAndRefresh({ customBg: e.target.value, useCustomColors: true }));
  el.querySelector('#stnr-set-text').addEventListener('input', (e) => applyAndRefresh({ customText: e.target.value, useCustomColors: true }));

  // Bookmarks add
  el.querySelector('#stnr-btn-pane-add-bm').addEventListener('click', async () => {
    const ch = state.chapters[state.currentIndex];
    if (!ch) return;
    const max = Math.max(0, scrollVp.scrollHeight - scrollVp.clientHeight);
    await addBookmark({
      chapterId: ch.chapterId,
      chapterIndex: state.currentIndex,
      chapterTitle: ch.title,
      scrollTop: scrollVp.scrollTop,
      scrollRatio: max > 0 ? scrollVp.scrollTop / max : 0,
      excerpt: state.currentParagraphs.find((l) => l.trim().length > 0)?.slice(0, 88) || '',
    });
    renderBookmarksPane();
    showToast('已添加书签');
  });

  // Selection modal ("选取正文")
  el.querySelector('#stnr-select-modal').addEventListener('click', (e) => {
    if (e.target.id === 'stnr-select-modal') closeSelectionModal();
  });
  el.querySelector('#stnr-select-close').addEventListener('click', closeSelectionModal);
  el.querySelector('#stnr-sel-preset-context').addEventListener('click', () => buildSelectionUnits('context'));
  el.querySelector('#stnr-sel-preset-current').addEventListener('click', () => buildSelectionUnits('current'));
  el.querySelector('#stnr-sel-preset-chapter').addEventListener('click', () => buildSelectionUnits('chapter'));

  el.querySelector('#stnr-sel-copy').addEventListener('click', async () => {
    const text = el.querySelector('#stnr-baibai-prompt').value;
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制选中正文');
    } catch {
      showToast('复制失败，请手动选中复制');
    }
  });

  el.querySelector('#stnr-sel-bookmark').addEventListener('click', async () => {
    const ch = state.chapters[state.currentIndex];
    if (!ch) return;
    const excerpt = el.querySelector('#stnr-baibai-prompt').value.slice(0, 100);
    await addBookmark({
      chapterId: ch.chapterId,
      chapterIndex: state.currentIndex,
      chapterTitle: ch.title,
      scrollTop: scrollVp.scrollTop,
      scrollRatio: 0,
      excerpt,
    });
    updateBookmarkCount();
    showToast('已为选中段落添加书签');
  });

  el.querySelector('#stnr-btn-baibai-generate').addEventListener('click', async () => {
    const ch = state.chapters[state.currentIndex];
    if (!ch) return;
    const msgEl = el.querySelector('#stnr-baibai-msg');
    const prompt = el.querySelector('#stnr-baibai-prompt').value.trim();
    const charId = el.querySelector('#stnr-baibai-character').value;
    const min = Math.min(state.selStart, state.selEnd);
    const anchorParaIdx = state.selUnits[min]?.paraIdx ?? state.selAnchorIdx;
    const btn = el.querySelector('#stnr-btn-baibai-generate');
    btn.disabled = true;
    msgEl.textContent = '正在调用柏宝绘生成配图…';
    try {
      await generateChapterIllustration(
        {
          chapterId: ch.chapterId,
          chapterIndex: state.currentIndex,
          chapterTitle: ch.title,
          paragraphIndex: anchorParaIdx,
          rawSelection: getSelectedExcerptText() || prompt,
          prompt,
          characterIds: charId ? [charId] : [],
        },
        {
          onProgress: (info) => {
            msgEl.textContent = `生成进度：${typeof info === 'string' ? info : JSON.stringify(info)}`;
          },
        },
      );
      state.bookIllustrations = await getAllBookIllustrations();
      el.querySelector('#stnr-gallery-btn-label').textContent =
        `图库 (${state.bookIllustrations.filter((i) => i.dataUrl).length})`;
      msgEl.textContent = '配图已生成并挂载在对应段落下方。';
      await showChapter(state.currentIndex, { paragraphIndex: anchorParaIdx });
      showToast('配图已生成');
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
    state.bookIllustrations = await getAllBookIllustrations();
    el.querySelector('#stnr-gallery-btn-label').textContent =
      `图库 (${state.bookIllustrations.filter((i) => i.dataUrl).length})`;
    if (state.activeDrawer === 'gallery') renderGalleryPane();
    await showChapter(state.currentIndex);
    showToast('已删除配图');
  });

  // TXT Import modal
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
      const reloaded = await loadTxtSource(state.importSession.bytes, encoding, state.importSession.fileName);
      const parsed = buildImportPreview(reloaded.text, { patterns: DEFAULT_CHAPTER_PATTERNS, customRegex });
      state.importSession = { ...reloaded, chapters: parsed.chapters, parseError: parsed.error };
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
    try {
      const loaded = await loadTxtSource(file, el.querySelector('#stnr-import-encoding').value);
      const parsed = buildImportPreview(loaded.text, {
        patterns: DEFAULT_CHAPTER_PATTERNS,
        customRegex: el.querySelector('#stnr-import-regex').value,
      });
      state.importSession = { ...loaded, chapters: parsed.chapters, parseError: parsed.error };
      el.querySelector('#stnr-import-book-title').value = loaded.suggestedTitle;
      renderImportPreview();
    } catch (err) {
      const errEl = el.querySelector('#stnr-import-error');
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
      showToast(`导入完成：写入 ${res.importedCount} 章，跳过 ${res.skippedCount} 章`);
      closeImportModal();
      state.importSession = null;
      await reloadBookAndRestore();
    } catch (err) {
      errEl.textContent = err?.message || String(err);
      errEl.hidden = false;
      confirmBtn.disabled = false;
    }
  });

  // Resize listener for slide mode
  window.addEventListener('resize', () => {
    if (state.isOpen && ensureExtensionSettings().reader.pageTurnMode === 'slide') {
      recomputeSlidePages();
    }
  });

  // Keyboard navigation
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
      else closeReader();
    } else if (e.key === 'ArrowLeft') {
      if (ensureExtensionSettings().reader.pageTurnMode === 'slide') flipSlidePage(-1);
      else showChapter(state.currentIndex - 1);
    } else if (e.key === 'ArrowRight') {
      if (ensureExtensionSettings().reader.pageTurnMode === 'slide') flipSlidePage(1);
      else showChapter(state.currentIndex + 1);
    }
  });
}

function refreshExternalToolbarActions() {
  if (!rootEl) return;
  const host = rootEl.querySelector('#stnr-ext-actions');
  host.textContent = '';
  for (const action of listToolbarActions()) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stnr-ghost-btn stnr-sm-btn';
    btn.textContent = action.label;
    btn.title = action.title || action.label;
    btn.addEventListener('click', () => {
      action.onClick({
        bookMeta: ensureBookMetadata(),
        chapter: state.chapters[state.currentIndex] || null,
        chapterIndex: state.currentIndex,
        totalChapters: state.chapters.length,
      });
    });
    host.appendChild(btn);
  }
}

function showToast(message) {
  if (!rootEl) return;
  const toast = rootEl.querySelector('#stnr-toast');
  toast.textContent = message;
  toast.hidden = false;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 2400);
}

/* -------------------------------------------------------------------------- */
/* Public API for other SillyTavern extensions                                */
/* -------------------------------------------------------------------------- */

globalThis.STNovelReader = {
  version: '1.1.0',
  open: openReader,
  close: closeReader,
  openImportModal,
  openSelectionModal,
  getSnapshot: () => ({
    isOpen: state.isOpen,
    chatKey: getCurrentChatKey(),
    bookMeta: ensureBookMetadata(),
    currentIndex: state.currentIndex,
    currentChapter: state.chapters[state.currentIndex] || null,
    chapterCount: state.chapters.length,
  }),
  getChapters: () => extractChaptersFromChat(),
  goToChapter: (index) => showChapter(index),
  listBookmarks: () => listBookmarks(),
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
};

function init() {
  registerAdapter(createBaiBaiAdapter());
  const ctx = getSTContext();
  if (!ctx) return;

  mountFloatingEntry();
  mountSettingsPanel({
    onOpenReader: () => openReader(),
    onOpenImport: () => openImportModal(),
  });

  const events = getEventTypes(ctx);
  if (ctx.eventSource && typeof ctx.eventSource.on === 'function') {
    if (events.CHAT_CHANGED) {
      ctx.eventSource.on(events.CHAT_CHANGED, () => {
        emit('chat:changed', { chatKey: getCurrentChatKey() });
        if (state.isOpen) reloadBookAndRestore();
      });
    }
    const refresh = () => {
      if (state.isOpen) reloadBookAndRestore();
    };
    if (events.MESSAGE_DELETED) ctx.eventSource.on(events.MESSAGE_DELETED, refresh);
    if (events.MESSAGE_EDITED) ctx.eventSource.on(events.MESSAGE_EDITED, refresh);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => setTimeout(init, 200));
} else {
  setTimeout(init, 200);
}
