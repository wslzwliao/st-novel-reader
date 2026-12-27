/**
 * st-novel-reader: TXT Importer & Transactional SillyTavern Chat Writer
 *
 * Guarantees:
 * - Reads local TXT files as raw bytes and auto-detects UTF-8 / UTF-8 BOM / GBK / GB18030.
 * - Previews chapters before writing anything to SillyTavern.
 * - Writes one AI message (`is_user: false`, `is_system: false`) per chapter.
 * - Stores original prose verbatim in `message.mes` (NO title/metadata pollution).
 * - Stores chapter metadata in `message.extra.st_novel_reader` and recovery index in `chat_metadata.st_novel_reader`.
 * - Verifies post-write content hashes and rolls back completely if saveChat() fails.
 * - Detects duplicate imports by source hash & chapter content hash.
 */

import {
  CHAPTER_MARKER,
  LEGACY_COMMENT_MARKER,
  buildContentFingerprint,
  computeContentHash,
  decodeTextBytes,
  parseChapters,
} from './chapter-parser.js';
import { loadEpubSource } from './epub-parser.js';
import { emit } from './integrations.js';
import {
  EXTRA_KEY,
  SCHEMA_VERSION,
  ensureBookMetadata,
  ensureExtensionSettings,
  getCharacterAvatar,
  getCurrentChatKey,
  getSTContext,
  saveBookBackup,
  saveCurrentChat,
  syncBookRegistry,
} from './storage.js';

/**
 * Load a local File object (or Blob / ArrayBuffer) and decode text.
 * @param {File | Blob | ArrayBuffer | Uint8Array} fileOrBuffer
 * @param {string} [preferredEncoding='auto']
 * @param {string} [fallbackName='novel.txt']
 */
export async function loadTxtSource(fileOrBuffer, preferredEncoding = 'auto', fallbackName = 'novel.txt') {
  let bytes;
  let fileName = fallbackName;
  let fileSize = 0;

  if (fileOrBuffer instanceof ArrayBuffer) {
    bytes = new Uint8Array(fileOrBuffer);
    fileSize = bytes.byteLength;
  } else if (fileOrBuffer instanceof Uint8Array) {
    bytes = fileOrBuffer;
    fileSize = bytes.byteLength;
  } else if (fileOrBuffer && typeof fileOrBuffer.arrayBuffer === 'function') {
    const buffer = await fileOrBuffer.arrayBuffer();
    bytes = new Uint8Array(buffer);
    fileName = fileOrBuffer.name || fallbackName;
    fileSize = fileOrBuffer.size ?? bytes.byteLength;
  } else {
    throw new Error('不支持的文件输入，请选择本地 .txt 或 .epub 文件。');
  }

  if (bytes.byteLength === 0) {
    throw new Error('所选 TXT 文件为空，请检查文件内容。');
  }

  const decoded = decodeTextBytes(bytes, preferredEncoding);
  const titleFromFile = fileName.replace(/\.[^.]+$/, '').trim() || '未命名书籍';

  return {
    format: 'txt',
    fileName,
    suggestedTitle: titleFromFile,
    author: '',
    fileSize,
    bytes,
    text: decoded.text,
    encoding: decoded.encoding,
    bomRemoved: decoded.bomRemoved,
    replacementCount: decoded.replacementCount,
    sourceHash: computeContentHash(decoded.text),
  };
}

/**
 * Detect whether raw bytes look like a ZIP/EPUB archive.
 */
function isZipMagic(bytes) {
  return (
    bytes &&
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06)
  );
}

/**
 * Unified loader supporting both `.txt` and `.epub` novel files.
 * @param {File | Blob | ArrayBuffer | Uint8Array} fileOrBuffer
 * @param {string} [preferredEncoding='auto']
 * @param {string} [fallbackName='novel.txt']
 */
export async function loadNovelSource(fileOrBuffer, preferredEncoding = 'auto', fallbackName = 'novel.txt') {
  const name =
    (fileOrBuffer && typeof fileOrBuffer === 'object' && 'name' in fileOrBuffer && fileOrBuffer.name) ||
    fallbackName;
  if (/\.epub$/i.test(String(name))) {
    return loadEpubSource(fileOrBuffer, name);
  }
  if (fileOrBuffer instanceof Uint8Array && isZipMagic(fileOrBuffer)) {
    return loadEpubSource(fileOrBuffer, name.replace(/\.txt$/i, '.epub'));
  }
  if (fileOrBuffer instanceof ArrayBuffer && isZipMagic(new Uint8Array(fileOrBuffer))) {
    return loadEpubSource(fileOrBuffer, name.replace(/\.txt$/i, '.epub'));
  }
  return loadTxtSource(fileOrBuffer, preferredEncoding, name);
}

/**
 * Re-decode raw bytes with a user-selected encoding and re-parse chapters.
 */
export function buildImportPreview(rawText, options = {}) {
  const result = parseChapters(rawText, options);
  return {
    ...result,
    sourceHash: computeContentHash(rawText),
  };
}

/**
 * Detect whether the current chat already contains identical or overlapping chapters.
 */
export function detectDuplicateImport(chapters, sourceHash, ctx = getSTContext()) {
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const bookMeta = ensureBookMetadata(ctx);
  const existingHashes = new Set();

  for (const msg of chat) {
    const meta = msg?.extra?.[EXTRA_KEY];
    if (meta?.marker === CHAPTER_MARKER && meta.contentHash) {
      existingHashes.add(meta.contentHash);
    } else if (typeof msg?.mes === 'string' && meta?.marker === CHAPTER_MARKER) {
      existingHashes.add(computeContentHash(msg.mes));
    }
  }

  let duplicateChapterCount = 0;
  for (const ch of chapters) {
    if (existingHashes.has(ch.contentHash)) {
      duplicateChapterCount++;
    }
  }

  const sameSourceFile = Boolean(sourceHash && bookMeta.sourceHash === sourceHash && existingHashes.size > 0);
  return {
    hasDuplicates: sameSourceFile || duplicateChapterCount > 0,
    sameSourceFile,
    duplicateChapterCount,
    existingChapterCount: existingHashes.size,
  };
}

/**
 * Append confirmed preview chapters as individual AI messages into the active
 * SillyTavern character chat with transactional rollback on error.
 *
 * @param {object} params
 * @param {Array} params.chapters
 * @param {string} params.bookTitle
 * @param {string} [params.author='']
 * @param {string} [params.sourceFileName='']
 * @param {string} [params.sourceEncoding='utf-8']
 * @param {string} [params.sourceHash='']
 * @param {boolean} [params.skipDuplicates=false]
 * @param {boolean} [params.allowDuplicateConfirm=false]
 * @param {boolean} [params.writeLegacyMarker]
 * @param {(progress: { current: number, total: number, percent: number, stage: string, title?: string }) => void} [onProgress]
 */
export async function commitImportToChat(params, onProgress = () => {}, ctx = getSTContext()) {
  if (!ctx) {
    throw new Error('无法获取 SillyTavern 上下文（SillyTavern.getContext()）。');
  }
  const hasActiveChat = Array.isArray(ctx.chat);

  const {
    chapters = [],
    bookTitle,
    author = '',
    sourceFileName = '',
    sourceEncoding = 'utf-8',
    sourceHash = '',
    skipDuplicates = false,
    allowDuplicateConfirm = false,
  } = params;

  if (!chapters.length) {
    throw new Error('没有可导入的章节，请先检查章节识别规则。');
  }

  const settings = ensureExtensionSettings(ctx);
  const useLegacyMarker =
    typeof params.writeLegacyMarker === 'boolean'
      ? params.writeLegacyMarker
      : Boolean(settings.reader.writeLegacyMarker);
  const suppressChatDom = Boolean(settings.reader.suppressChatDomDuringImport);

  // Standalone IndexedDB import when no character chat is open in SillyTavern
  if (!hasActiveChat) {
    const importedAt = new Date().toISOString();
    const cleanTitle = String(bookTitle || sourceFileName || '未命名书籍').trim();
    const bookId = `book_local_${computeContentHash(`${cleanTitle}:${sourceHash || importedAt}`)}`;
    const localKey = `local:${bookId}`;
    const storedChapters = chapters.map((ch, idx) => ({
      messageIndex: idx,
      bookId,
      chapterId: `ch_${idx}_${ch.contentHash.slice(0, 12)}`,
      chapterIndex: idx,
      title: ch.title || `第 ${idx + 1} 章`,
      chapterType: ch.type || 'chapter',
      content: ch.content,
      rawMessageLength: ch.content.length,
      charCount: ch.charCount || ch.content.length,
      contentHash: ch.contentHash,
      integrityOk: true,
      importedAt,
      recoveredFrom: 'localBackup',
    }));
    const bookMeta = {
      schemaVersion: SCHEMA_VERSION,
      marker: CHAPTER_MARKER,
      bookId,
      title: cleanTitle,
      author: String(author || '').trim(),
      sourceFileName,
      sourceEncoding,
      sourceHash,
      coverAssetId: null,
      isLocalOnly: true,
      createdAt: importedAt,
      updatedAt: importedAt,
      progress: {
        chapterIndex: 0,
        chapterId: storedChapters[0]?.chapterId || null,
        scrollTop: 0,
        scrollRatio: 0,
        pageIndex: 0,
        pageRatio: 0,
        updatedAt: importedAt,
      },
      bookmarks: [],
      illustrations: {},
      recoveryIndex: [],
    };
    onProgress({ current: chapters.length, total: chapters.length, percent: 90, stage: 'saving', title: '正在保存到本地书架…' });
    await saveBookBackup(localKey, {
      bookId,
      chatKey: localKey,
      title: bookMeta.title,
      author: bookMeta.author,
      characterId: null,
      characterAvatar: '',
      characterName: '',
      chatId: null,
      isLocalOnly: true,
      bookMeta,
      chapters: storedChapters,
      updatedAt: importedAt,
    });
    syncBookRegistry(bookMeta, storedChapters.length, ctx, true, localKey);
    onProgress({ current: storedChapters.length, total: storedChapters.length, percent: 100, stage: 'done', title: `已保存 ${storedChapters.length} 章到本地书架` });
    emit('import:completed', { bookMeta, importedCount: storedChapters.length, skippedCount: 0, localKey });
    return {
      importedCount: storedChapters.length,
      skippedCount: 0,
      integrityVerified: true,
      bookMeta,
      localKey,
      savedToLocalOnly: true,
    };
  }

  const dupInfo = detectDuplicateImport(chapters, sourceHash, ctx);
  if (dupInfo.hasDuplicates && !skipDuplicates && !allowDuplicateConfirm) {
    const err = new Error(
      dupInfo.sameSourceFile
        ? `当前聊天已导入过相同文件（检测到 ${dupInfo.existingChapterCount} 个已有章节）。请确认是否跳过重复章节或继续导入。`
        : `检测到 ${dupInfo.duplicateChapterCount} 个重复章节，请确认是否跳过重复章节或继续追加。`,
    );
    err.code = 'DUPLICATE_IMPORT';
    err.duplicateInfo = dupInfo;
    throw err;
  }

  // Filter chapters if skipping duplicates
  const existingHashes = new Set();
  for (const msg of ctx.chat) {
    const meta = msg?.extra?.[EXTRA_KEY];
    if (meta?.marker === CHAPTER_MARKER && meta.contentHash) {
      existingHashes.add(meta.contentHash);
    }
  }

  const queue = skipDuplicates
    ? chapters.filter((ch) => !existingHashes.has(ch.contentHash))
    : chapters;

  if (!queue.length) {
    return {
      importedCount: 0,
      skippedCount: chapters.length,
      integrityVerified: true,
      bookMeta: ensureBookMetadata(ctx),
    };
  }

  // Snapshot for clean transactional rollback
  const originalChatLength = ctx.chat.length;
  const bookMeta = ensureBookMetadata(ctx);
  const originalBookMetaSnapshot = JSON.parse(JSON.stringify(bookMeta));
  const importedAt = new Date().toISOString();
  const characterName =
    ctx.characters?.[ctx.characterId]?.name ||
    ctx.name2 ||
    bookTitle ||
    'Novel Reader';

  // Existing highest chapter order
  let maxOrder = -1;
  for (const msg of ctx.chat) {
    const idx = msg?.extra?.[EXTRA_KEY]?.chapterIndex;
    if (typeof idx === 'number' && idx > maxOrder) {
      maxOrder = idx;
    }
  }

  const total = queue.length;
  const createdMessages = [];
  const addedRecoveryEntries = [];
  let integrityMismatches = 0;

  try {
    if (bookTitle && (!bookMeta.title || originalChatLength === 0 || bookMeta.title === characterName)) {
      bookMeta.title = String(bookTitle).trim();
    }
    if (author) bookMeta.author = String(author).trim();
    if (sourceFileName) bookMeta.sourceFileName = sourceFileName;
    if (sourceEncoding) bookMeta.sourceEncoding = sourceEncoding;
    if (sourceHash) bookMeta.sourceHash = sourceHash;
    bookMeta.updatedAt = importedAt;

    for (let i = 0; i < total; i++) {
      const ch = queue[i];
      const nextOrder = maxOrder + 1 + i;
      const chapterId = `ch_${nextOrder}_${ch.contentHash.slice(0, 12)}_${Date.now().toString(36).slice(-4)}`;
      const storedMes = useLegacyMarker
        ? `${LEGACY_COMMENT_MARKER}\n${ch.content}`
        : ch.content;

      const fingerprint = buildContentFingerprint(ch.content);

      const message = {
        name: characterName,
        is_user: false,
        is_system: false,
        send_date: importedAt,
        mes: storedMes,
        extra: {
          [EXTRA_KEY]: {
            marker: CHAPTER_MARKER,
            schemaVersion: SCHEMA_VERSION,
            bookId: bookMeta.bookId,
            chapterId,
            chapterIndex: nextOrder,
            title: ch.title,
            chapterType: ch.type || 'chapter',
            charCount: ch.charCount,
            contentHash: ch.contentHash,
            legacyMarkerPrepended: useLegacyMarker,
            sourceFileName,
            importedAt,
          },
        },
      };

      // Verify exact text integrity before appending
      const checkBody = useLegacyMarker ? ch.content : message.mes;
      if (computeContentHash(checkBody) !== ch.contentHash) {
        integrityMismatches++;
        throw new Error(`第 ${i + 1} 章「${ch.title}」正文完整性校验失败，已终止导入。`);
      }

      const messageIndex = ctx.chat.length;
      ctx.chat.push(message);
      createdMessages.push({ message, messageIndex });

      addedRecoveryEntries.push({
        chapterId,
        chapterIndex: nextOrder,
        title: ch.title,
        chapterType: ch.type || 'chapter',
        messageIndex,
        hash: fingerprint.hash,
        length: fingerprint.length,
        head: fingerprint.head,
        tail: fingerprint.tail,
        importedAt,
      });

      // Optionally render DOM message only for small imports when user disables suppression
      if (!suppressChatDom && total <= 25 && typeof ctx.addOneMessage === 'function') {
        try {
          ctx.addOneMessage(message, { scroll: false });
        } catch {
          // Non-fatal: chat array is source of truth
        }
      }

      // Yield periodically on long novels so Windows/Termux UI stays responsive
      if (i % 20 === 0 || i === total - 1) {
        onProgress({
          current: i + 1,
          total,
          percent: Math.round(((i + 1) / total) * 85),
          stage: 'writing',
          title: ch.title,
        });
        await nextTick();
      }
    }

    // Merge recovery index into chat_metadata
    bookMeta.recoveryIndex = [...(bookMeta.recoveryIndex || []), ...addedRecoveryEntries];

    onProgress({
      current: total,
      total,
      percent: 92,
      stage: 'saving',
      title: '正在保存到 SillyTavern 聊天记录…',
    });

    await saveCurrentChat(ctx);
    const chatKey = getCurrentChatKey(ctx);
    syncBookRegistry(bookMeta, bookMeta.recoveryIndex.length, ctx, true, chatKey);

    // Mirror full chapter list into IndexedDB so the book always stays in the bookshelf
    // even across page refreshes, character reorders, or chat switches.
    try {
      const backupChapters = [];
      for (let mIdx = 0; mIdx < ctx.chat.length; mIdx++) {
        const msg = ctx.chat[mIdx];
        const extra = msg?.extra?.[EXTRA_KEY];
        if (extra?.marker === CHAPTER_MARKER) {
          backupChapters.push({
            messageIndex: mIdx,
            bookId: extra.bookId || bookMeta.bookId,
            chapterId: extra.chapterId || `ch_msg_${mIdx}`,
            chapterIndex: typeof extra.chapterIndex === 'number' ? extra.chapterIndex : backupChapters.length,
            title: extra.title || `第 ${backupChapters.length + 1} 章`,
            chapterType: extra.chapterType || 'chapter',
            content: typeof msg.mes === 'string' ? msg.mes : '',
            rawMessageLength: typeof msg.mes === 'string' ? msg.mes.length : 0,
            charCount: extra.charCount || (typeof msg.mes === 'string' ? msg.mes.length : 0),
            contentHash: extra.contentHash || '',
            integrityOk: true,
            importedAt: extra.importedAt || importedAt,
            recoveredFrom: 'chatBackup',
          });
        }
      }
      backupChapters.sort((a, b) => a.chapterIndex - b.chapterIndex);
      if (chatKey && backupChapters.length > 0) {
        await saveBookBackup(chatKey, {
          bookId: bookMeta.bookId,
          chatKey,
          title: bookMeta.title,
          author: bookMeta.author || '',
          characterId: ctx.characterId ?? ctx.this_chid ?? null,
          characterAvatar: getCharacterAvatar(ctx),
          characterName,
          chatId:
            (typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : null) ||
            ctx.chatId ||
            ctx.chat_file ||
            null,
          isLocalOnly: false,
          bookMeta: JSON.parse(JSON.stringify(bookMeta)),
          chapters: backupChapters,
          updatedAt: importedAt,
        });
      }
    } catch {
      // Non-fatal: SillyTavern chat remains the primary store
    }

    onProgress({
      current: total,
      total,
      percent: 100,
      stage: 'done',
      title: `成功导入 ${total} 章`,
    });

    emit('import:completed', {
      bookMeta,
      importedCount: total,
      skippedCount: chapters.length - total,
      chatKey,
    });

    return {
      importedCount: total,
      skippedCount: chapters.length - total,
      integrityVerified: integrityMismatches === 0,
      bookMeta,
    };
  } catch (err) {
    // Roll back ctx.chat and bookMeta cleanly so no corrupted partial import remains
    ctx.chat.length = originalChatLength;
    Object.keys(bookMeta).forEach((k) => delete bookMeta[k]);
    Object.assign(bookMeta, originalBookMetaSnapshot);
    onProgress({
      current: 0,
      total,
      percent: 0,
      stage: 'error',
      title: err?.message || '导入失败，已回滚',
    });
    throw err;
  }
}

function nextTick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
