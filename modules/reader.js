/**
 * st-novel-reader: Chapter Extractor, Progress Tracker & Safe DOM Renderer
 *
 * Extraction priority (guarantees recovery even if metadata is partially stripped):
 *  1. `message.extra.st_novel_reader` with `marker === 'ST-NOVEL-READER:CHAPTER'`
 *  2. `chat_metadata.st_novel_reader.recoveryIndex` matched by exact contentHash
 *     or length + head/tail fingerprint
 *  3. Optional legacy HTML comment marker (`<!-- ST-NOVEL-READER:CHAPTER -->`)
 *     stripped strictly at display time without altering `message.mes`
 */

import {
  CHAPTER_MARKER,
  LEGACY_COMMENT_REGEX,
  computeContentHash,
  stripInlineIllustrationBlocks,
  stripLegacyCommentMarker,
} from './chapter-parser.js';
import {
  EXTRA_KEY,
  THEME_PRESETS,
  ensureBookMetadata,
  getSTContext,
  saveCurrentChat,
  saveReadingProgress,
  syncBookRegistry,
} from './storage.js';

/**
 * Extract all novel chapters from the active SillyTavern chat array.
 * Leaves non-novel messages untouched and ignores them cleanly.
 *
 * @param {object | null} [ctx]
 * @returns {Array<object>}
 */
export function extractChaptersFromChat(ctx = getSTContext()) {
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const bookMeta = ensureBookMetadata(ctx);
  const recoveryList = Array.isArray(bookMeta.recoveryIndex) ? bookMeta.recoveryIndex : [];

  const recoveryByHash = new Map();
  for (const entry of recoveryList) {
    if (entry?.hash) {
      recoveryByHash.set(entry.hash, entry);
    }
  }

  const chapters = [];

  for (let messageIndex = 0; messageIndex < chat.length; messageIndex++) {
    const msg = chat[messageIndex];
    if (!msg || typeof msg.mes !== 'string') continue;
    // Skip user messages unless explicitly marked as imported chapter
    const extra = msg.extra?.[EXTRA_KEY];

    if (extra?.marker === CHAPTER_MARKER) {
      const displayContent = stripInlineIllustrationBlocks(
        extra.legacyMarkerPrepended
          ? stripLegacyCommentMarker(msg.mes)
          : msg.mes,
      );
      const computedHash = computeContentHash(displayContent);
      chapters.push({
        messageIndex,
        bookId: extra.bookId || bookMeta.bookId,
        chapterId: extra.chapterId || `ch_msg_${messageIndex}`,
        chapterIndex: typeof extra.chapterIndex === 'number' ? extra.chapterIndex : chapters.length,
        title: extra.title || `第 ${chapters.length + 1} 章`,
        chapterType: extra.chapterType || 'chapter',
        content: displayContent,
        rawMessageLength: msg.mes.length,
        charCount: displayContent.length,
        contentHash: extra.contentHash || computedHash,
        integrityOk: !extra.contentHash || extra.contentHash === computedHash,
        importedAt: extra.importedAt || msg.send_date || null,
        recoveredFrom: 'extra',
      });
      continue;
    }

    // Recovery tier 2: check chat_metadata recoveryIndex (handles stripped message.extra)
    if (!msg.is_user && recoveryList.length > 0) {
      const rawStripped = stripInlineIllustrationBlocks(
        LEGACY_COMMENT_REGEX.test(msg.mes)
          ? stripLegacyCommentMarker(msg.mes)
          : msg.mes,
      );
      const hash = computeContentHash(rawStripped);
      let recovered = recoveryByHash.get(hash);

      if (!recovered) {
        recovered = recoveryList.find(
          (entry) =>
            entry.length === rawStripped.length &&
            entry.head === rawStripped.slice(0, 64) &&
            entry.tail === rawStripped.slice(Math.max(0, rawStripped.length - 64)),
        );
      }

      if (recovered) {
        chapters.push({
          messageIndex,
          bookId: bookMeta.bookId,
          chapterId: recovered.chapterId || `ch_rec_${messageIndex}`,
          chapterIndex: typeof recovered.chapterIndex === 'number' ? recovered.chapterIndex : chapters.length,
          title: recovered.title || `第 ${chapters.length + 1} 章`,
          chapterType: recovered.chapterType || 'chapter',
          content: rawStripped,
          rawMessageLength: msg.mes.length,
          charCount: rawStripped.length,
          contentHash: hash,
          integrityOk: recovered.hash === hash,
          importedAt: recovered.importedAt || msg.send_date || null,
          recoveredFrom: 'recoveryIndex',
        });
        continue;
      }
    }

    // Recovery tier 3: legacy comment marker fallback
    if (!msg.is_user && LEGACY_COMMENT_REGEX.test(msg.mes)) {
      const stripped = stripInlineIllustrationBlocks(stripLegacyCommentMarker(msg.mes));
      const firstLine = stripped.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() || '';
      chapters.push({
        messageIndex,
        bookId: bookMeta.bookId,
        chapterId: `ch_legacy_${messageIndex}`,
        chapterIndex: chapters.length,
        title: firstLine && firstLine.length <= 40 ? firstLine : `恢复章节 ${chapters.length + 1}`,
        chapterType: 'chapter',
        content: stripped,
        rawMessageLength: msg.mes.length,
        charCount: stripped.length,
        contentHash: computeContentHash(stripped),
        integrityOk: true,
        importedAt: msg.send_date || null,
        recoveredFrom: 'legacyMarker',
      });
    }
  }

  // Sort strictly by chapterIndex, falling back to messageIndex
  chapters.sort((a, b) => {
    if (a.chapterIndex !== b.chapterIndex) return a.chapterIndex - b.chapterIndex;
    return a.messageIndex - b.messageIndex;
  });

  syncBookRegistry(bookMeta, chapters.length, ctx);
  return chapters;
}

/**
 * Resolve CSS variables onto the isolated `.stnr-root` container.
 */
export function applyReaderThemeVariables(rootEl, readerSettings) {
  if (!rootEl || !readerSettings) return;
  const preset = THEME_PRESETS[readerSettings.theme] || THEME_PRESETS.parchment || THEME_PRESETS.paper;
  const bg = readerSettings.useCustomColors ? readerSettings.customBg : preset.bg;
  const text = readerSettings.useCustomColors ? readerSettings.customText : preset.text;
  const isDark = Boolean(preset.dark);

  const fontMap = {
    'serif-cn': '"Source Serif 4", "Noto Serif SC", "Songti SC", "STSong", Georgia, serif',
    'kai-cn': '"LXGW WenKai", "Kaiti SC", "STKaiti", "KaiTi", "DFKai-SB", Georgia, serif',
    'sans-cn': '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
    system: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
    mono: '"IBM Plex Mono", "JetBrains Mono", ui-monospace, monospace',
  };

  rootEl.dataset.stnrTheme = isDark ? 'dark' : 'light';
  rootEl.style.setProperty('--stnr-bg', bg);
  rootEl.style.setProperty('--stnr-surface', preset.surface);
  rootEl.style.setProperty('--stnr-text', text);
  rootEl.style.setProperty('--stnr-muted', preset.muted);
  rootEl.style.setProperty('--stnr-border', preset.border);
  rootEl.style.setProperty('--stnr-accent', preset.accent);
  rootEl.style.setProperty('--stnr-font', fontMap[readerSettings.fontFamily] || fontMap['serif-cn']);
  rootEl.style.setProperty('--stnr-font-size', `${Number(readerSettings.fontSize) || 18}px`);
  rootEl.style.setProperty('--stnr-line-height', String(Number(readerSettings.lineHeight) || 1.9));
  rootEl.style.setProperty('--stnr-para-gap', `${Number(readerSettings.paragraphSpacing) ?? 16}px`);
  rootEl.style.setProperty('--stnr-content-width', `${Number(readerSettings.contentWidth) || 740}px`);
  rootEl.style.setProperty('--stnr-h-pad', `${Number(readerSettings.horizontalPadding) || 24}px`);
  rootEl.style.setProperty('--stnr-indent', readerSettings.textIndent ? '2em' : '0');
}

/**
 * Safely render chapter body text into a DOM container using `textContent` only.
 * Preserves every single line break, blank line, space, and punctuation mark.
 */
export function renderChapterTextSafely(containerEl, content) {
  if (!containerEl) return;
  containerEl.textContent = '';

  const text = String(content ?? '');
  const lines = text.split(/\r?\n/);
  const fragment = document.createDocumentFragment();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const p = document.createElement('p');
    if (line.length === 0) {
      p.className = 'stnr-blank-line';
      p.setAttribute('aria-hidden', 'true');
      p.textContent = '\u00A0';
    } else {
      p.className = 'stnr-paragraph';
      p.textContent = line;
    }
    fragment.appendChild(p);
  }

  containerEl.appendChild(fragment);
}

/**
 * Grab a short excerpt near the current scroll position for bookmark labels.
 */
export function getVisibleExcerpt(contentContainerEl) {
  if (!contentContainerEl) return '';
  const containerRect = contentContainerEl.getBoundingClientRect();
  const paragraphs = contentContainerEl.querySelectorAll('.stnr-paragraph');
  for (const p of paragraphs) {
    const rect = p.getBoundingClientRect();
    if (rect.bottom >= containerRect.top + 48) {
      const text = (p.textContent || '').trim();
      if (text) return text.slice(0, 96);
    }
  }
  return '';
}

/**
 * Debounced reading progress persister (writes metadata to chat_metadata + extensionSettings).
 */
let progressSaveTimer = null;
let lastProgressFlushCtx = null;
let lastProgressIsLocal = false;

export function scheduleProgressSave(progressPatch, ctx = getSTContext(), immediate = false, explicitKey = null, chapterCount = null) {
  const isLocal = Boolean(explicitKey && String(explicitKey).startsWith('local:'));
  saveReadingProgress(progressPatch, ctx, immediate, explicitKey, chapterCount);
  lastProgressFlushCtx = ctx;
  lastProgressIsLocal = isLocal;

  if (progressSaveTimer) {
    clearTimeout(progressSaveTimer);
    progressSaveTimer = null;
  }
  if (isLocal) return;

  const flush = async () => {
    progressSaveTimer = null;
    try {
      await saveCurrentChat(ctx);
    } catch {
      // Non-fatal while scrolling; extensionSettings & localStorage mirror already hold progress
    }
  };
  if (immediate) {
    flush();
  } else {
    progressSaveTimer = setTimeout(flush, 700);
  }
}

export function flushPendingProgressSave(ctx = lastProgressFlushCtx || getSTContext()) {
  if (progressSaveTimer) {
    clearTimeout(progressSaveTimer);
    progressSaveTimer = null;
  }
  if (lastProgressIsLocal || !ctx) return;
  try {
    saveCurrentChat(ctx).catch(() => {});
  } catch {
    // Non-fatal
  }
}
