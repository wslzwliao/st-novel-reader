/**
 * st-novel-reader: TXT Encoding Detection & Chapter Parser
 * Pure JavaScript ES module with zero external dependencies.
 * Works in desktop browsers and Android Termux mobile browsers.
 */

export const CHAPTER_MARKER = 'ST-NOVEL-READER:CHAPTER';
export const LEGACY_COMMENT_MARKER = '<!-- ST-NOVEL-READER:CHAPTER -->';
export const LEGACY_COMMENT_REGEX = /^\s*<!--\s*ST-NOVEL-READER:CHAPTER(?:\s+[^>]*)?-->\r?\n?/;

export const DEFAULT_CHAPTER_PATTERNS = [
  {
    id: 'volume',
    label: '卷 / 部 / 篇 / 辑',
    type: 'volume',
    source: '^\\s*(?:第[零一二三四五六七八九十百千万〇两\\d]{1,9}[卷部篇辑]|卷[零一二三四五六七八九十百千万〇两\\d]{1,5})(?:[\\s:：·—\\-]+[^\\r\\n]{0,40})?\\s*$',
    enabled: true,
  },
  {
    id: 'chapter_zh',
    label: '第X章 / 节 / 回 / 话 / 集',
    type: 'chapter',
    source: '^\\s*第[零一二三四五六七八九十百千万〇两\\d]{1,9}[章节回话集折幕](?:[\\s:：·—\\-]+[^\\r\\n]{0,50})?\\s*$',
    enabled: true,
  },
  {
    id: 'special_zh',
    label: '序章 / 楔子 / 前言 / 后记 / 番外 / 尾声',
    type: 'extra',
    source: '^\\s*(?:序章|序言|序幕|楔子|引子|前言|自序|导读|后记|跋|尾声|终章|完结感言|大结局|番外(?:[一二三四五六七八九十百千\\d]+)?|外传(?:[一二三四五六七八九十百千\\d]+)?)(?:[\\s:：·—\\-]+[^\\r\\n]{0,40})?\\s*$',
    enabled: true,
  },
  {
    id: 'chapter_en',
    label: 'Chapter / Prologue / Epilogue',
    type: 'chapter',
    source: '^\\s*(?:Chapter|Part|Book|Prologue|Epilogue|Interlude)\\s*(?:[IVXLCDM]+|\\d+)?(?:[\\s:：·—\\-]+[^\\r\\n]{0,50})?\\s*$',
    enabled: true,
    flags: 'i',
  },
  {
    id: 'numeric_prefix',
    label: '数字序号标题（如 001 标题）',
    type: 'chapter',
    source: '^\\s*\\d{1,4}[\\.、\\s]+[^\\r\\n]{1,36}\\s*$',
    enabled: false,
  },
];

/**
 * Deterministic 64-bit-ish hash pair encoded in hex for fast integrity checks
 * without requiring Web Crypto (works on http://127.0.0.1 and Termux LAN HTTP).
 * @param {string} text
 * @returns {string}
 */
export function computeContentHash(text) {
  const str = String(text ?? '');
  let h1 = 0xdeadbeef ^ str.length;
  let h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}-${str.length}`;
}

/**
 * Short prefix/suffix fingerprint to help recover metadata if chat extra fields are stripped.
 * @param {string} text
 * @returns {{ hash: string, length: number, head: string, tail: string }}
 */
export function buildContentFingerprint(text) {
  const raw = String(text ?? '');
  return {
    hash: computeContentHash(raw),
    length: raw.length,
    head: raw.slice(0, 64),
    tail: raw.slice(Math.max(0, raw.length - 64)),
  };
}

/**
 * Detect encoding from raw bytes and decode text faithfully.
 * Supports UTF-8, UTF-8 BOM, UTF-16LE/BE BOM, GB18030, GBK, Big5.
 * @param {ArrayBuffer | Uint8Array} input
 * @param {string} [preferredEncoding='auto']
 * @returns {{ text: string, encoding: string, bomRemoved: boolean, replacementCount: number }}
 */
export function decodeTextBytes(input, preferredEncoding = 'auto') {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);

  if (preferredEncoding && preferredEncoding !== 'auto') {
    const decoder = new TextDecoder(preferredEncoding, { fatal: false });
    const raw = decoder.decode(bytes);
    const bomRemoved = raw.startsWith('\uFEFF');
    const text = bomRemoved ? raw.slice(1) : raw;
    return {
      text,
      encoding: preferredEncoding,
      bomRemoved,
      replacementCount: countReplacementChars(text),
    };
  }

  // 1. Check explicit BOM headers first
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(3));
    return {
      text,
      encoding: 'utf-8-bom',
      bomRemoved: true,
      replacementCount: countReplacementChars(text),
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = new TextDecoder('utf-16le', { fatal: false }).decode(bytes.subarray(2));
    return {
      text,
      encoding: 'utf-16le',
      bomRemoved: true,
      replacementCount: countReplacementChars(text),
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const text = new TextDecoder('utf-16be', { fatal: false }).decode(bytes.subarray(2));
    return {
      text,
      encoding: 'utf-16be',
      bomRemoved: true,
      replacementCount: countReplacementChars(text),
    };
  }

  // 2. Strict UTF-8 check
  try {
    const utf8Strict = new TextDecoder('utf-8', { fatal: true });
    const text = utf8Strict.decode(bytes);
    return {
      text,
      encoding: 'utf-8',
      bomRemoved: false,
      replacementCount: 0,
    };
  } catch {
    // Not valid UTF-8, probe CJK legacy encodings
  }

  // 3. Probe GB18030 / GBK / Big5
  const candidates = ['gb18030', 'gbk', 'big5'];
  let best = null;

  for (const encoding of candidates) {
    try {
      const decoder = new TextDecoder(encoding, { fatal: false });
      const text = decoder.decode(bytes);
      const replacements = countReplacementChars(text);
      const cjkScore = countCommonCjkChars(text);
      const candidate = {
        text,
        encoding,
        bomRemoved: false,
        replacementCount: replacements,
        score: cjkScore - replacements * 50,
      };
      if (!best || candidate.score > best.score) {
        best = candidate;
      }
    } catch {
      // Encoding label unsupported in this browser engine
    }
  }

  if (best) {
    return {
      text: best.text,
      encoding: best.encoding,
      bomRemoved: best.bomRemoved,
      replacementCount: best.replacementCount,
    };
  }

  // Last-resort UTF-8 lossy decode
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  return {
    text,
    encoding: 'utf-8',
    bomRemoved: false,
    replacementCount: countReplacementChars(text),
  };
}

function countReplacementChars(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0xfffd) count++;
  }
  return count;
}

function countCommonCjkChars(text) {
  const sample = text.length > 20000 ? text.slice(0, 20000) : text;
  let score = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) score++;
  }
  return score;
}

/**
 * Compile active regex patterns safely.
 * @param {Array<{id?: string, type?: string, source: string, flags?: string, enabled?: boolean}>} patterns
 * @param {string} [customRegex='']
 * @returns {{ matchers: Array<{type: string, regex: RegExp}>, error: string | null }}
 */
export function compileChapterMatchers(patterns = DEFAULT_CHAPTER_PATTERNS, customRegex = '') {
  const matchers = [];
  const trimmedCustom = String(customRegex ?? '').trim();

  if (trimmedCustom) {
    try {
      matchers.push({
        type: 'chapter',
        regex: new RegExp(trimmedCustom),
      });
      return { matchers, error: null };
    } catch (err) {
      return {
        matchers: [],
        error: `自定义章节正则无效：${err?.message || String(err)}`,
      };
    }
  }

  for (const item of patterns) {
    if (item.enabled === false) continue;
    try {
      matchers.push({
        type: item.type || 'chapter',
        regex: new RegExp(item.source, item.flags || ''),
      });
    } catch (err) {
      return {
        matchers: [],
        error: `规则 "${item.label || item.source}" 无效：${err?.message || String(err)}`,
      };
    }
  }

  return { matchers, error: null };
}

/**
 * Split full TXT novel content into chapters while preserving exact body text,
 * paragraphs, line breaks, indentation, and punctuation.
 *
 * Notice:
 * - Each heading line is extracted into `chapter.title` (metadata).
 * - `chapter.content` stores the complete body text verbatim without modification
 *   or metadata injection (except line-ending normalization option disabled by default).
 *
 * @param {string} fullText
 * @param {object} [options]
 * @param {Array} [options.patterns]
 * @param {string} [options.customRegex]
 * @param {number} [options.maxTitleLength=80]
 * @param {boolean} [options.includeHeadingInContent=false]
 * @param {string} [options.fallbackTitle='正文']
 * @returns {{ chapters: Array, error: string | null, stats: object }}
 */
export function parseChapters(fullText, options = {}) {
  const raw = String(fullText ?? '');
  if (!raw.length) {
    return {
      chapters: [],
      error: null,
      stats: { totalChars: 0, chapterCount: 0, volumeCount: 0, hasPreamble: false },
    };
  }

  const {
    patterns = DEFAULT_CHAPTER_PATTERNS,
    customRegex = '',
    maxTitleLength = 80,
    includeHeadingInContent = false,
    fallbackTitle = '正文',
    preambleTitle = '序言 / 前言',
  } = options;

  const { matchers, error } = compileChapterMatchers(patterns, customRegex);
  if (error) {
    return {
      chapters: [],
      error,
      stats: { totalChars: raw.length, chapterCount: 0, volumeCount: 0, hasPreamble: false },
    };
  }

  // Scan line by line with exact byte/char offsets so we slice raw verbatim.
  const headings = [];
  let cursor = 0;
  let lineIndex = 0;

  while (cursor < raw.length) {
    const lfIdx = raw.indexOf('\n', cursor);
    const lineEnd = lfIdx === -1 ? raw.length : lfIdx;
    const nextCursor = lfIdx === -1 ? raw.length : lfIdx + 1;
    const rawLine = raw.slice(cursor, lineEnd);
    const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = cleanLine.trim();

    if (trimmed.length > 0 && trimmed.length <= maxTitleLength) {
      for (const m of matchers) {
        if (m.regex.test(cleanLine)) {
          headings.push({
            title: trimmed,
            type: m.type,
            startOffset: cursor,
            bodyOffset: nextCursor,
            lineIndex,
          });
          break;
        }
      }
    }

    cursor = nextCursor;
    lineIndex++;
  }

  const chapters = [];
  let hasPreamble = false;

  if (headings.length === 0) {
    chapters.push(makeChapterRecord(0, fallbackTitle, 'chapter', raw, 0, raw.length));
  } else {
    // Preserve any text before the first heading (book intro / synopsis / prologue)
    if (headings[0].startOffset > 0) {
      const preambleText = raw.slice(0, headings[0].startOffset);
      if (preambleText.trim().length > 0) {
        hasPreamble = true;
        chapters.push(
          makeChapterRecord(0, preambleTitle, 'preamble', preambleText, 0, headings[0].startOffset),
        );
      }
    }

    for (let i = 0; i < headings.length; i++) {
      const current = headings[i];
      const next = headings[i + 1];
      const contentStart = includeHeadingInContent ? current.startOffset : current.bodyOffset;
      const contentEnd = next ? next.startOffset : raw.length;
      const body = raw.slice(contentStart, contentEnd);

      chapters.push(
        makeChapterRecord(
          chapters.length,
          current.title,
          current.type,
          body,
          current.startOffset,
          contentEnd,
        ),
      );
    }
  }

  const volumeCount = chapters.filter((c) => c.type === 'volume').length;
  const totalBodyChars = chapters.reduce((sum, c) => sum + c.charCount, 0);

  return {
    chapters,
    error: null,
    stats: {
      totalChars: raw.length,
      totalBodyChars,
      chapterCount: chapters.length,
      volumeCount,
      hasPreamble,
    },
  };
}

/**
 * Helper to create a normalized chapter preview record.
 */
export function makeChapterRecord(index, title, type, content, startOffset = 0, endOffset = content.length) {
  const safeContent = String(content ?? '');
  return {
    tempId: `tmp_${index}_${computeContentHash(title + safeContent.slice(0, 32))}`,
    index,
    title: String(title || `第 ${index + 1} 章`).trim(),
    type: type || 'chapter',
    content: safeContent,
    charCount: safeContent.length,
    contentHash: computeContentHash(safeContent),
    startOffset,
    endOffset,
  };
}

/**
 * Manually split a chapter at a specific character index inside `content`.
 * Preserves every character across the two resulting chapters.
 */
export function splitChapterAtOffset(chapters, chapterIndex, splitOffset, newTitle = '') {
  const target = chapters[chapterIndex];
  if (!target) return chapters;
  const clamped = Math.max(1, Math.min(target.content.length - 1, Math.floor(splitOffset)));
  const firstContent = target.content.slice(0, clamped);
  const secondContent = target.content.slice(clamped);

  const firstLine = secondContent.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() || '';
  const inferredTitle =
    String(newTitle || '').trim() || (firstLine.length <= 40 ? firstLine : `${target.title}（续）`);

  const updated = [...chapters];
  updated.splice(
    chapterIndex,
    1,
    makeChapterRecord(chapterIndex, target.title, target.type, firstContent, target.startOffset, target.startOffset + clamped),
    makeChapterRecord(chapterIndex + 1, inferredTitle, 'chapter', secondContent, target.startOffset + clamped, target.endOffset),
  );
  return reindexChapters(updated);
}

/**
 * Manually merge a chapter with the next chapter.
 * Restores the title line between them only if `keepNextTitleInBody` is true.
 */
export function mergeChapterWithNext(chapters, chapterIndex, keepNextTitleInBody = true) {
  if (chapterIndex < 0 || chapterIndex >= chapters.length - 1) return chapters;
  const current = chapters[chapterIndex];
  const next = chapters[chapterIndex + 1];
  const separator = keepNextTitleInBody ? `${next.title}\n` : '';
  const combined = `${current.content}${separator}${next.content}`;

  const updated = [...chapters];
  updated.splice(
    chapterIndex,
    2,
    makeChapterRecord(chapterIndex, current.title, current.type, combined, current.startOffset, next.endOffset),
  );
  return reindexChapters(updated);
}

/**
 * Rename a chapter heading without altering its body content.
 */
export function renameChapter(chapters, chapterIndex, newTitle) {
  const updated = chapters.map((ch, idx) =>
    idx === chapterIndex
      ? { ...ch, title: String(newTitle || '').trim() || ch.title }
      : ch,
  );
  return reindexChapters(updated);
}

/**
 * Remove a chapter from the import preview list (does not touch original file).
 */
export function removePreviewChapter(chapters, chapterIndex) {
  const updated = chapters.filter((_, idx) => idx !== chapterIndex);
  return reindexChapters(updated);
}

export function reindexChapters(chapters) {
  return chapters.map((ch, index) => ({
    ...ch,
    index,
  }));
}

/**
 * Strip optional legacy leading comment marker strictly at read/display time.
 * Never mutates stored message.mes.
 */
export function stripLegacyCommentMarker(text) {
  const raw = String(text ?? '');
  return raw.replace(LEGACY_COMMENT_REGEX, '');
}

/* -------------------------------------------------------------------------- */
/* Inline Illustration Markers for Chat Message Sync (`message.mes`)          */
/* -------------------------------------------------------------------------- */

const INLINE_ILL_START_RE = /^<!--\s*stnr-ill:([^\s>]+)\s*-->$/;
const INLINE_ILL_END_RE = /^<!--\s*\/stnr-ill\s*-->$/;

/**
 * Strip all `<!-- stnr-ill:<id> --> ... <!-- /stnr-ill -->` blocks so
 * displayed prose, content hashes, and paragraph indices remain stable.
 */
export function stripInlineIllustrationBlocks(text) {
  const raw = String(text ?? '');
  if (!raw.includes('<!-- stnr-ill:')) return raw;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const out = [];
  let insideBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!insideBlock && INLINE_ILL_START_RE.test(trimmed)) {
      insideBlock = true;
      continue;
    }
    if (insideBlock) {
      if (INLINE_ILL_END_RE.test(trimmed)) insideBlock = false;
      continue;
    }
    out.push(lines[i]);
  }
  return out.join(eol);
}

function escapeMarkdownAlt(text) {
  return String(text || '配图')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\[\]()]/g, ' ')
    .trim()
    .slice(0, 48) || '配图';
}

/**
 * Format an inline illustration block wrapped in invisible HTML comments so it
 * renders natively in SillyTavern chat and can be stripped/removed deterministically.
 */
export function formatInlineIllustrationBlock(record, imageUrl, format = 'markdown') {
  const id = String(record?.id || '').replace(/[^\w-]/g, '');
  if (!id) return '';

  if (format === 'bbi_image') {
    const rawPrompt = String(record?.prompt || '').trim();
    let inner = rawPrompt;
    try {
      const parsed = JSON.parse(rawPrompt);
      if (parsed && typeof parsed === 'object') {
        inner = JSON.stringify(parsed);
      }
    } catch {
      inner = JSON.stringify({ tag: rawPrompt });
    }
    return `<!-- stnr-ill:${id} -->\n<bbi_image>${inner}</bbi_image>\n<!-- /stnr-ill -->`;
  }

  const safeUrl = String(imageUrl || '').trim();
  if (!safeUrl) return '';
  const alt = escapeMarkdownAlt(record?.rawSelection || record?.chapterTitle || '配图');
  // Wrap path containing spaces/parens in angle brackets for CommonMark safety
  const wrappedUrl = /[\s()]/.test(safeUrl) ? `<${safeUrl}>` : safeUrl;
  return `<!-- stnr-ill:${id} -->\n![${alt}](${wrappedUrl})\n<!-- /stnr-ill -->`;
}

/**
 * Insert an inline illustration block directly after the given original prose
 * line (`paragraphIndex`), ignoring already-injected `stnr-ill` blocks so
 * line indices stay aligned with `reader.js`.
 */
export function insertInlineIllustrationIntoMessage(mes, paragraphIndex, blockText, { id = '' } = {}) {
  const raw = String(mes ?? '');
  const block = String(blockText || '').trim();
  if (!block) return raw;

  // Avoid duplicate insertion of the exact same illustration ID
  if (id && raw.includes(`<!-- stnr-ill:${id} -->`)) {
    return raw;
  }

  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const blockLines = block.split(/\r?\n/);

  if (typeof paragraphIndex !== 'number' || !Number.isFinite(paragraphIndex) || paragraphIndex < 0) {
    return raw ? `${blockLines.join(eol)}${eol}${raw}` : blockLines.join(eol);
  }

  const lines = raw.split(/\r?\n/);
  let proseLineIdx = -1;
  let insideBlock = false;
  let insertAt = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!insideBlock && INLINE_ILL_START_RE.test(trimmed)) {
      insideBlock = true;
      continue;
    }
    if (insideBlock) {
      if (INLINE_ILL_END_RE.test(trimmed)) {
        insideBlock = false;
        // Stack immediately after any existing block anchored to our target line
        if (proseLineIdx === paragraphIndex) {
          insertAt = i + 1;
        }
      }
      continue;
    }
    proseLineIdx += 1;
    if (proseLineIdx === paragraphIndex) {
      insertAt = i + 1;
      // Keep scanning to skip any existing stnr-ill block attached to this exact line
      let j = i + 1;
      while (j < lines.length && INLINE_ILL_START_RE.test(lines[j].trim())) {
        j += 1;
        while (j < lines.length && !INLINE_ILL_END_RE.test(lines[j].trim())) j += 1;
        if (j < lines.length) j += 1;
        insertAt = j;
      }
      break;
    }
  }

  const nextLines = [...lines.slice(0, insertAt), ...blockLines, ...lines.slice(insertAt)];
  return nextLines.join(eol);
}

/**
 * Remove a specific `<!-- stnr-ill:<id> --> ... <!-- /stnr-ill -->` block from `mes`.
 */
export function removeInlineIllustrationFromMessage(mes, illustrationId) {
  const raw = String(mes ?? '');
  const id = String(illustrationId || '').trim();
  if (!id || !raw.includes(`<!-- stnr-ill:${id} -->`)) {
    return { text: raw, removed: false };
  }
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const out = [];
  let removing = false;
  let removed = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const m = trimmed.match(INLINE_ILL_START_RE);
    if (!removing && m && m[1] === id) {
      removing = true;
      removed = true;
      continue;
    }
    if (removing) {
      if (INLINE_ILL_END_RE.test(trimmed)) removing = false;
      continue;
    }
    out.push(lines[i]);
  }
  return { text: out.join(eol), removed };
}

