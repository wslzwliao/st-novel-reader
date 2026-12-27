/**
 * st-novel-reader — SillyTavern Third-Party UI Extension Entry Point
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
  buildPromptSuggestion,
  createBaiBaiAdapter,
  generateChapterIllustration,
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
  getVisibleExcerpt,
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
  chapters: [],
  currentIndex: 0,
  tocFilter: '',
  activeRightPane: null, // 'settings' | 'bookmarks' | 'illustrate' | null
  importSession: null, // { fileName, suggestedTitle, bytes, text, encoding, sourceHash, chapters }
  splitTargetIndex: null,
  lastPromptChapterId: null,
  toastTimer: null,
};

let rootEl = null;

/* -------------------------------------------------------------------------- */
/* Template mounting & initialization                                         */
/* -------------------------------------------------------------------------- */

async function ensureReaderDom() {
  if (rootEl && document.body.contains(rootEl)) return rootEl;

  const existing = document.getElementById('stnr-root');
  if (existing) {
    rootEl = existing;
    return rootEl;
  }

  const htmlRes = await fetch(`${EXTENSION_BASE_URL}ui/reader.html`);
  if (!htmlRes.ok) {
    throw new Error(`无法加载阅读器界面模板 (${htmlRes.status})`);
  }
  const htmlText = await htmlRes.text();
  const wrapper = document.createElement('div');
  wrapper.innerHTML = htmlText;
  rootEl = wrapper.firstElementChild;
  document.body.appendChild(rootEl);

  bindReaderEvents(rootEl);
  if (window.innerWidth <= 820) {
    const toc = rootEl.querySelector('#stnr-toc-drawer');
    if (toc) toc.hidden = true;
  }
  return rootEl;
}

function mountFloatingEntry() {
  if (document.getElementById('stnr-floating-entry')) return;
  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);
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
/* Core UI actions                                                            */
/* -------------------------------------------------------------------------- */

export async function openReader() {
  await ensureReaderDom();
  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);

  state.isOpen = true;
  rootEl.hidden = false;
  applyReaderThemeVariables(rootEl, settings.reader);
  syncSettingsControls(settings.reader);
  refreshExternalToolbarActions();

  reloadChaptersAndRestore(ctx);
  emit('reader:opened', {
    bookMeta: ensureBookMetadata(ctx),
    chapterCount: state.chapters.length,
  });
}

export function closeReader() {
  if (!rootEl) return;
  state.isOpen = false;
  rootEl.hidden = true;
  emit('reader:closed', {});
}

function reloadChaptersAndRestore(ctx = getSTContext()) {
  const settings = ensureExtensionSettings(ctx);
  const bookMeta = ensureBookMetadata(ctx);
  state.chapters = extractChaptersFromChat(ctx);

  const titleEl = rootEl.querySelector('#stnr-book-title');
  if (titleEl) titleEl.textContent = bookMeta.title || '未命名书籍';

  if (state.chapters.length === 0) {
    renderEmptyState();
    renderToc();
    renderBookmarksPane();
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

  showChapter(targetIdx, { scrollTop: restoreScrollTop });
  renderToc();
  renderBookmarksPane();
}

function renderEmptyState() {
  rootEl.querySelector('#stnr-chapter-header').hidden = true;
  rootEl.querySelector('#stnr-chapter-content').hidden = true;
  rootEl.querySelector('#stnr-illustrations').hidden = true;
  rootEl.querySelector('#stnr-chapter-nav').hidden = true;
  rootEl.querySelector('#stnr-empty-state').hidden = false;
  rootEl.querySelector('#stnr-current-chapter-indicator').textContent = '0 / 0 章';
  rootEl.querySelector('#stnr-progress-fill').style.width = '0%';
}

export function showChapter(index, { scrollTop = 0, scrollRatio = null } = {}) {
  if (!rootEl || state.chapters.length === 0) return;
  const clamped = Math.max(0, Math.min(state.chapters.length - 1, index));
  state.currentIndex = clamped;
  const chapter = state.chapters[clamped];
  const ctx = getSTContext();
  const bookMeta = ensureBookMetadata(ctx);

  rootEl.querySelector('#stnr-empty-state').hidden = true;
  rootEl.querySelector('#stnr-chapter-header').hidden = false;
  rootEl.querySelector('#stnr-chapter-content').hidden = false;
  rootEl.querySelector('#stnr-chapter-nav').hidden = false;

  rootEl.querySelector('#stnr-chapter-title').textContent = chapter.title;
  const sourceLabel =
    chapter.recoveredFrom === 'extra'
      ? 'message.extra'
      : chapter.recoveredFrom === 'recoveryIndex'
        ? '恢复索引'
        : '兼容标记';
  rootEl.querySelector('#stnr-chapter-meta').textContent =
    `第 ${clamped + 1} / ${state.chapters.length} 章 · ${chapter.charCount.toLocaleString()} 字 · 来源：${sourceLabel} · ${chapter.integrityOk ? '完整性一致' : '校验差异提示'}`;

  rootEl.querySelector('#stnr-current-chapter-indicator').textContent =
    `第 ${clamped + 1} / ${state.chapters.length} 章 · 0%`;

  renderChapterTextSafely(rootEl.querySelector('#stnr-chapter-content'), chapter.content);

  const prevBtn = rootEl.querySelector('#stnr-btn-prev');
  const nextBtn = rootEl.querySelector('#stnr-btn-next');
  prevBtn.disabled = clamped <= 0;
  nextBtn.disabled = clamped >= state.chapters.length - 1;

  const viewport = rootEl.querySelector('#stnr-scroll-viewport');
  requestAnimationFrame(() => {
    if (scrollRatio !== null && viewport.scrollHeight > viewport.clientHeight) {
      viewport.scrollTop = Math.round(scrollRatio * (viewport.scrollHeight - viewport.clientHeight));
    } else {
      viewport.scrollTop = Math.max(0, scrollTop);
    }
    updateProgressBar();
  });

  scheduleProgressSave({
    chapterIndex: clamped,
    chapterId: chapter.chapterId,
    scrollTop: Math.max(0, scrollTop),
  }, ctx);

  renderToc();
  renderChapterIllustrations(chapter);
  if (state.activeRightPane === 'illustrate') {
    refreshBaiBaiPane(chapter);
  }

  emit('chapter:changed', { chapter, index: clamped, bookMeta });
}

function renderToc() {
  const listEl = rootEl.querySelector('#stnr-toc-list');
  const headerTitle = rootEl.querySelector('#stnr-toc-header-title');
  if (headerTitle) headerTitle.textContent = `章节目录（${state.chapters.length}）`;
  if (!listEl) return;
  listEl.textContent = '';

  const filter = state.tocFilter.trim().toLowerCase();
  const fragment = document.createDocumentFragment();

  state.chapters.forEach((chapter, idx) => {
    if (filter && !chapter.title.toLowerCase().includes(filter)) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'stnr-toc-item';
    if (idx === state.currentIndex) btn.classList.add('is-active');
    if (chapter.chapterType === 'volume') btn.classList.add('is-volume');
    btn.title = chapter.title;

    const label = document.createElement('span');
    label.className = 'stnr-toc-item-label';
    label.textContent = `${String(idx + 1).padStart(2, '0')}. ${chapter.title}`;

    const count = document.createElement('span');
    count.className = 'stnr-toc-item-count';
    count.textContent = `${chapter.charCount.toLocaleString()}`;

    btn.append(label, count);
    btn.addEventListener('click', () => {
      showChapter(idx);
      if (window.innerWidth <= 820) {
        rootEl.querySelector('#stnr-toc-drawer').hidden = true;
      }
    });
    fragment.appendChild(btn);
  });

  listEl.appendChild(fragment);
}

function updateProgressBar() {
  const viewport = rootEl.querySelector('#stnr-scroll-viewport');
  const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  const ratio = maxScroll > 0 ? Math.min(1, viewport.scrollTop / maxScroll) : 1;
  const pct = Math.round(ratio * 100);
  rootEl.querySelector('#stnr-progress-fill').style.width = `${pct}%`;
  rootEl.querySelector('#stnr-progress-text').textContent = `阅读进度 ${pct}%`;
  if (state.chapters.length > 0) {
    rootEl.querySelector('#stnr-current-chapter-indicator').textContent =
      `第 ${state.currentIndex + 1} / ${state.chapters.length} 章 · ${pct}%`;
  }
  return ratio;
}

/* -------------------------------------------------------------------------- */
/* Right Drawer (Settings / Bookmarks / ST-BaiBai-Image)                      */
/* -------------------------------------------------------------------------- */

function openRightPane(paneName) {
  const drawer = rootEl.querySelector('#stnr-right-drawer');
  const toggleBtnMap = {
    settings: '#stnr-btn-toggle-settings',
    bookmarks: '#stnr-btn-open-bookmarks',
    illustrate: '#stnr-btn-open-illustrate',
  };
  Object.values(toggleBtnMap).forEach((sel) => rootEl.querySelector(sel)?.classList.remove('is-active'));

  if (state.activeRightPane === paneName && !drawer.hidden) {
    drawer.hidden = true;
    state.activeRightPane = null;
    return;
  }

  state.activeRightPane = paneName;
  drawer.hidden = false;
  if (toggleBtnMap[paneName]) rootEl.querySelector(toggleBtnMap[paneName])?.classList.add('is-active');

  const titles = {
    settings: '阅读排版设置',
    bookmarks: '书签管理',
    illustrate: '章节配图（柏宝绘）',
  };
  rootEl.querySelector('#stnr-right-title').textContent = titles[paneName] || '面板';
  rootEl.querySelector('#stnr-pane-settings').hidden = paneName !== 'settings';
  rootEl.querySelector('#stnr-pane-bookmarks').hidden = paneName !== 'bookmarks';
  rootEl.querySelector('#stnr-pane-illustrate').hidden = paneName !== 'illustrate';

  if (paneName === 'bookmarks') renderBookmarksPane();
  if (paneName === 'illustrate') refreshBaiBaiPane(state.chapters[state.currentIndex]);
}

function syncSettingsControls(reader) {
  rootEl.querySelector('#stnr-set-font').value = reader.fontFamily;
  rootEl.querySelector('#stnr-set-font-size').value = reader.fontSize;
  rootEl.querySelector('#stnr-val-font-size').textContent = `${reader.fontSize}px`;
  rootEl.querySelector('#stnr-set-line-height').value = reader.lineHeight;
  rootEl.querySelector('#stnr-val-line-height').textContent = String(reader.lineHeight);
  rootEl.querySelector('#stnr-set-para-gap').value = reader.paragraphSpacing;
  rootEl.querySelector('#stnr-val-para-gap').textContent = `${reader.paragraphSpacing}px`;
  rootEl.querySelector('#stnr-set-width').value = reader.contentWidth;
  rootEl.querySelector('#stnr-val-width').textContent = `${reader.contentWidth}px`;
  rootEl.querySelector('#stnr-set-custom-colors').checked = Boolean(reader.useCustomColors);
  rootEl.querySelector('#stnr-set-bg').value = reader.customBg;
  rootEl.querySelector('#stnr-set-text').value = reader.customText;
  rootEl.querySelector('#stnr-set-indent').checked = Boolean(reader.textIndent);
  rootEl.querySelector('#stnr-set-show-illustrate').checked = Boolean(reader.showIllustrations);

  rootEl.querySelectorAll('.stnr-theme-chip').forEach((chip) => {
    chip.classList.toggle('is-active', chip.dataset.theme === reader.theme);
  });
}

async function handleAddBookmark() {
  const chapter = state.chapters[state.currentIndex];
  if (!chapter) return;
  const viewport = rootEl.querySelector('#stnr-scroll-viewport');
  const ratio = updateProgressBar();
  const excerpt = getVisibleExcerpt(rootEl.querySelector('#stnr-chapter-content'));
  try {
    const bm = await addBookmark({
      chapterId: chapter.chapterId,
      chapterIndex: state.currentIndex,
      chapterTitle: chapter.title,
      scrollTop: viewport.scrollTop,
      scrollRatio: ratio,
      excerpt,
    });
    showToast(`已添加书签：${chapter.title}`);
    renderBookmarksPane();
    emit('bookmark:changed', { action: 'add', bookmark: bm, bookMeta: ensureBookMetadata() });
  } catch (err) {
    showToast(`添加书签失败：${err?.message || err}`);
  }
}

function renderBookmarksPane() {
  const listEl = rootEl.querySelector('#stnr-bookmark-list');
  const countLabel = rootEl.querySelector('#stnr-bookmark-count-label');
  const bookmarks = listBookmarks();
  if (countLabel) countLabel.textContent = `列表(${bookmarks.length})`;
  if (!listEl) return;
  listEl.textContent = '';

  if (bookmarks.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'stnr-integration-status';
    empty.textContent = '暂无书签。阅读时点击顶部“书签”即可记录当前位置。';
    listEl.appendChild(empty);
    return;
  }

  for (const bm of bookmarks) {
    const card = document.createElement('div');
    card.className = 'stnr-bookmark-item';

    const title = document.createElement('button');
    title.type = 'button';
    title.className = 'stnr-bookmark-title';
    title.textContent = bm.chapterTitle || `第 ${(bm.chapterIndex ?? 0) + 1} 章`;
    title.addEventListener('click', () => {
      const idx = state.chapters.findIndex((c) => c.chapterId === bm.chapterId);
      showChapter(idx >= 0 ? idx : bm.chapterIndex || 0, {
        scrollTop: bm.scrollTop || 0,
        scrollRatio: typeof bm.scrollRatio === 'number' ? bm.scrollRatio : null,
      });
    });

    const excerpt = document.createElement('div');
    excerpt.className = 'stnr-bookmark-excerpt';
    excerpt.textContent = bm.excerpt || '（无正文摘录）';

    const meta = document.createElement('div');
    meta.className = 'stnr-bookmark-meta';
    const pct = document.createElement('span');
    pct.textContent = `位置 ${Math.round((bm.scrollRatio || 0) * 100)}%`;
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'stnr-text-btn';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', async () => {
      await removeBookmark(bm.id);
      renderBookmarksPane();
      showToast('书签已删除');
    });
    meta.append(pct, delBtn);

    card.append(title, excerpt, meta);
    listEl.appendChild(card);
  }
}

/* -------------------------------------------------------------------------- */
/* ST-BaiBai-Image Integration Pane                                           */
/* -------------------------------------------------------------------------- */

async function renderChapterIllustrations(chapter) {
  const section = rootEl.querySelector('#stnr-illustrations');
  const settings = ensureExtensionSettings();
  if (!chapter || !settings.reader.showIllustrations) {
    section.hidden = true;
    return;
  }
  const items = await getChapterIllustrations(chapter.chapterId);
  const valid = items.filter((i) => Boolean(i.dataUrl));
  if (valid.length === 0) {
    section.hidden = true;
    return;
  }

  section.textContent = '';
  for (const item of valid) {
    const fig = document.createElement('figure');
    fig.className = 'stnr-ill-card';
    const img = document.createElement('img');
    img.src = item.dataUrl;
    img.alt = item.prompt || chapter.title;
    const cap = document.createElement('figcaption');
    const txt = document.createElement('span');
    txt.textContent = (item.prompt || '章节配图').slice(0, 48);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'stnr-text-btn';
    del.textContent = '移除';
    del.addEventListener('click', async () => {
      await removeChapterIllustration(chapter.chapterId, item.id);
      renderChapterIllustrations(chapter);
      if (state.activeRightPane === 'illustrate') refreshBaiBaiPane(chapter);
    });
    cap.append(txt, del);
    fig.append(img, cap);
    section.appendChild(fig);
  }
  section.hidden = false;
}

async function refreshBaiBaiPane(chapter) {
  const statusEl = rootEl.querySelector('#stnr-baibai-status');
  const promptEl = rootEl.querySelector('#stnr-baibai-prompt');
  const charSelect = rootEl.querySelector('#stnr-baibai-character');
  const genBtn = rootEl.querySelector('#stnr-btn-baibai-generate');
  const galleryEl = rootEl.querySelector('#stnr-baibai-gallery');

  const status = await getBaiBaiBackendStatus();
  statusEl.textContent = status.label;
  genBtn.disabled = !status.available || !chapter;

  if (chapter && state.lastPromptChapterId !== chapter.chapterId) {
    promptEl.value = buildPromptSuggestion(chapter).prompt;
    state.lastPromptChapterId = chapter.chapterId;
  }

  const chars = await getBaiBaiCharacters();
  charSelect.textContent = '';
  const noneOpt = document.createElement('option');
  noneOpt.value = '';
  noneOpt.textContent = '不指定角色';
  charSelect.appendChild(noneOpt);
  for (const ch of chars) {
    const opt = document.createElement('option');
    opt.value = ch.id || ch.name || '';
    opt.textContent = ch.name || ch.title || ch.id;
    charSelect.appendChild(opt);
  }

  galleryEl.textContent = '';
  if (chapter) {
    const items = await getChapterIllustrations(chapter.chapterId);
    for (const item of items) {
      if (!item.dataUrl) continue;
      const fig = document.createElement('figure');
      fig.className = 'stnr-ill-card';
      const img = document.createElement('img');
      img.src = item.dataUrl;
      img.alt = item.prompt || chapter.title;
      fig.appendChild(img);
      galleryEl.appendChild(fig);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* TXT Import Modal                                                           */
/* -------------------------------------------------------------------------- */

export async function openImportModal() {
  await ensureReaderDom();
  if (!state.isOpen) await openReader();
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
    `文件：${session.fileName} · 编码：${session.encoding} · 识别 ${session.chapters.length} 章 · 正文共 ${totalChars.toLocaleString()} 字` +
    (dup.hasDuplicates ? ` · 提示：检测到 ${dup.duplicateChapterCount} 个重复章节` : '');

  previewEl.textContent = '';
  const fragment = document.createDocumentFragment();
  session.chapters.forEach((ch, idx) => {
    const row = document.createElement('div');
    row.className = 'stnr-preview-row';

    const num = document.createElement('span');
    num.className = 'stnr-preview-idx';
    num.textContent = `#${idx + 1}`;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'stnr-input stnr-preview-title';
    input.value = ch.title;
    input.addEventListener('change', () => {
      session.chapters = renameChapter(session.chapters, idx, input.value);
    });

    const count = document.createElement('span');
    count.className = 'stnr-preview-count';
    count.textContent = `${ch.charCount.toLocaleString()} 字`;

    const splitBtn = document.createElement('button');
    splitBtn.type = 'button';
    splitBtn.className = 'stnr-text-btn';
    splitBtn.textContent = '拆分';
    splitBtn.title = '手动选择位置拆分本章';
    splitBtn.disabled = ch.charCount < 2;
    splitBtn.addEventListener('click', () => {
      openSplitEditor(idx);
    });

    const mergeBtn = document.createElement('button');
    mergeBtn.type = 'button';
    mergeBtn.className = 'stnr-text-btn';
    mergeBtn.textContent = '合并下章';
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
    fragment.appendChild(row);
  });

  previewEl.appendChild(fragment);
  confirmBtn.disabled = session.chapters.length === 0;
}

function openSplitEditor(chapterIndex) {
  const ch = state.importSession?.chapters?.[chapterIndex];
  if (!ch) return;
  state.splitTargetIndex = chapterIndex;
  const panel = rootEl.querySelector('#stnr-split-editor');
  const label = rootEl.querySelector('#stnr-split-editor-label');
  const textarea = rootEl.querySelector('#stnr-split-textarea');
  const titleInput = rootEl.querySelector('#stnr-split-new-title');
  const offsetLabel = rootEl.querySelector('#stnr-split-offset-label');
  const midpoint = Math.floor(ch.content.length / 2);

  label.textContent = `拆分章节 #${chapterIndex + 1}：${ch.title}`;
  titleInput.value = '';
  textarea.value = ch.content;
  panel.hidden = false;
  textarea.focus();
  textarea.setSelectionRange(midpoint, midpoint);
  offsetLabel.textContent = `光标位置：${midpoint} / ${ch.content.length}`;
}

function closeSplitEditor() {
  state.splitTargetIndex = null;
  if (rootEl) rootEl.querySelector('#stnr-split-editor').hidden = true;
}

/* -------------------------------------------------------------------------- */
/* Event Wiring                                                               */
/* -------------------------------------------------------------------------- */

function bindReaderEvents(el) {
  el.querySelector('#stnr-btn-close').addEventListener('click', closeReader);
  el.querySelector('#stnr-btn-toggle-toc').addEventListener('click', () => {
    const toc = el.querySelector('#stnr-toc-drawer');
    toc.hidden = !toc.hidden;
  });
  el.querySelector('#stnr-btn-close-toc').addEventListener('click', () => {
    el.querySelector('#stnr-toc-drawer').hidden = true;
  });
  el.querySelector('#stnr-btn-close-right').addEventListener('click', () => {
    el.querySelector('#stnr-right-drawer').hidden = true;
    state.activeRightPane = null;
  });

  el.querySelector('#stnr-toc-search').addEventListener('input', (e) => {
    state.tocFilter = e.target.value;
    renderToc();
  });

  el.querySelector('#stnr-btn-jump').addEventListener('click', () => {
    const val = Number(el.querySelector('#stnr-jump-input').value);
    if (Number.isFinite(val) && val >= 1) {
      showChapter(val - 1);
    }
  });

  el.querySelector('#stnr-btn-prev').addEventListener('click', () => showChapter(state.currentIndex - 1));
  el.querySelector('#stnr-btn-next').addEventListener('click', () => showChapter(state.currentIndex + 1));

  el.querySelector('#stnr-btn-toggle-settings').addEventListener('click', () => openRightPane('settings'));
  el.querySelector('#stnr-btn-open-bookmarks').addEventListener('click', () => openRightPane('bookmarks'));
  el.querySelector('#stnr-btn-open-illustrate').addEventListener('click', () => openRightPane('illustrate'));
  el.querySelector('#stnr-btn-add-bookmark').addEventListener('click', handleAddBookmark);
  el.querySelector('#stnr-btn-pane-add-bm').addEventListener('click', handleAddBookmark);

  el.querySelector('#stnr-btn-import').addEventListener('click', openImportModal);
  el.querySelector('#stnr-btn-empty-import').addEventListener('click', openImportModal);

  // Scroll progress tracking
  let scrollRaf = 0;
  const viewport = el.querySelector('#stnr-scroll-viewport');
  viewport.addEventListener('scroll', () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      const ratio = updateProgressBar();
      const ch = state.chapters[state.currentIndex];
      if (ch) {
        scheduleProgressSave({
          chapterIndex: state.currentIndex,
          chapterId: ch.chapterId,
          scrollTop: Math.round(viewport.scrollTop),
          scrollRatio: ratio,
        });
      }
    });
  });

  // Reading settings controls
  el.querySelectorAll('.stnr-theme-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const reader = updateReaderSettings({ theme: chip.dataset.theme, useCustomColors: false });
      applyReaderThemeVariables(rootEl, reader);
      syncSettingsControls(reader);
    });
  });

  const bindSetting = (selector, eventName, getter) => {
    el.querySelector(selector).addEventListener(eventName, (e) => {
      const reader = updateReaderSettings(getter(e.target));
      applyReaderThemeVariables(rootEl, reader);
      syncSettingsControls(reader);
      if (selector === '#stnr-set-show-illustrate') {
        renderChapterIllustrations(state.chapters[state.currentIndex]);
      }
    });
  };

  bindSetting('#stnr-set-font', 'change', (t) => ({ fontFamily: t.value }));
  bindSetting('#stnr-set-font-size', 'input', (t) => ({ fontSize: Number(t.value) }));
  bindSetting('#stnr-set-line-height', 'input', (t) => ({ lineHeight: Number(t.value) }));
  bindSetting('#stnr-set-para-gap', 'input', (t) => ({ paragraphSpacing: Number(t.value) }));
  bindSetting('#stnr-set-width', 'input', (t) => ({ contentWidth: Number(t.value) }));
  bindSetting('#stnr-set-custom-colors', 'change', (t) => ({ useCustomColors: t.checked }));
  bindSetting('#stnr-set-bg', 'input', (t) => ({ customBg: t.value, useCustomColors: true }));
  bindSetting('#stnr-set-text', 'input', (t) => ({ customText: t.value, useCustomColors: true }));
  bindSetting('#stnr-set-indent', 'change', (t) => ({ textIndent: t.checked }));
  bindSetting('#stnr-set-show-illustrate', 'change', (t) => ({ showIllustrations: t.checked }));

  // BaiBai-Image generation
  el.querySelector('#stnr-btn-baibai-generate').addEventListener('click', async () => {
    const ch = state.chapters[state.currentIndex];
    if (!ch) return;
    const msgEl = el.querySelector('#stnr-baibai-msg');
    const prompt = el.querySelector('#stnr-baibai-prompt').value;
    const charId = el.querySelector('#stnr-baibai-character').value;
    msgEl.textContent = '正在调用柏宝绘生成配图…';
    try {
      await generateChapterIllustration(
        {
          chapterId: ch.chapterId,
          chapterIndex: state.currentIndex,
          chapterTitle: ch.title,
          prompt,
          characterIds: charId ? [charId] : [],
        },
        {
          onProgress: (info) => {
            msgEl.textContent = `生成进度：${typeof info === 'string' ? info : JSON.stringify(info)}`;
          },
        },
      );
      msgEl.textContent = '配图已生成并关联到当前章节。';
      renderChapterIllustrations(ch);
      refreshBaiBaiPane(ch);
    } catch (err) {
      msgEl.textContent = `生成失败：${err?.message || String(err)}`;
    }
  });

  // TXT Import modal controls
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
    const newTitle = el.querySelector('#stnr-split-new-title').value;
    state.importSession.chapters = splitChapterAtOffset(
      state.importSession.chapters,
      state.splitTargetIndex,
      offset,
      newTitle,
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
      const parsed = buildImportPreview(reloaded.text, {
        patterns: DEFAULT_CHAPTER_PATTERNS,
        customRegex,
      });
      state.importSession = {
        ...reloaded,
        chapters: parsed.chapters,
        parseError: parsed.error,
      };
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
      const encoding = el.querySelector('#stnr-import-encoding').value;
      const customRegex = el.querySelector('#stnr-import-regex').value;
      const loaded = await loadTxtSource(file, encoding);
      const parsed = buildImportPreview(loaded.text, {
        patterns: DEFAULT_CHAPTER_PATTERNS,
        customRegex,
      });
      state.importSession = {
        ...loaded,
        chapters: parsed.chapters,
        parseError: parsed.error,
      };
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
      const result = await commitImportToChat(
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
      showToast(`导入完成：写入 ${result.importedCount} 章，跳过 ${result.skippedCount} 章`);
      closeImportModal();
      state.importSession = null;
      reloadChaptersAndRestore();
    } catch (err) {
      errEl.textContent = err?.message || String(err);
      errEl.hidden = false;
      confirmBtn.disabled = false;
    }
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (!state.isOpen) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) {
      return;
    }
    if (e.key === 'Escape') {
      if (!el.querySelector('#stnr-import-modal').hidden) {
        closeImportModal();
      } else {
        closeReader();
      }
    } else if (e.key === 'ArrowLeft') {
      showChapter(state.currentIndex - 1);
    } else if (e.key === 'ArrowRight') {
      showChapter(state.currentIndex + 1);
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
    btn.className = 'stnr-icon-btn';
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
  }, 2800);
}

/* -------------------------------------------------------------------------- */
/* Public API for other SillyTavern extensions                                */
/* -------------------------------------------------------------------------- */

globalThis.STNovelReader = {
  version: '1.0.0',
  open: openReader,
  close: closeReader,
  openImportModal,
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

/* -------------------------------------------------------------------------- */
/* SillyTavern Bootstrapping                                                  */
/* -------------------------------------------------------------------------- */

function init() {
  registerAdapter(createBaiBaiAdapter());

  const ctx = getSTContext();
  if (!ctx) {
    console.warn('[st-novel-reader] SillyTavern context not ready yet.');
    return;
  }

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
        if (state.isOpen) {
          reloadChaptersAndRestore();
        }
      });
    }
    if (events.MESSAGE_DELETED || events.MESSAGE_EDITED) {
      const refresh = () => {
        if (state.isOpen) reloadChaptersAndRestore();
      };
      if (events.MESSAGE_DELETED) ctx.eventSource.on(events.MESSAGE_DELETED, refresh);
      if (events.MESSAGE_EDITED) ctx.eventSource.on(events.MESSAGE_EDITED, refresh);
    }
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => setTimeout(init, 200));
} else {
  setTimeout(init, 200);
}
