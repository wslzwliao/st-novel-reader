/**
 * st-novel-reader: Zero-Dependency EPUB (ZIP + OPF + NCX/NAV + XHTML) Parser
 *
 * Uses native Web Standard `DecompressionStream('deflate-raw')` for DEFLATE
 * entries (supported on modern Chromium, Android WebView, TauriTavern, Termux
 * browsers, Safari 16.4+, Firefox 113+, and Node 18+).
 *
 * No external npm/CDN libraries required.
 */

import { computeContentHash } from './chapter-parser.js';

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Parse a ZIP archive into a map of normalized entry paths -> reader descriptors.
 * @param {Uint8Array} bytes
 */
function parseZipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = bytes.byteLength;

  // Locate End of Central Directory (max comment length = 65535)
  const searchStart = Math.max(0, len - 65557);
  let eocdOffset = -1;
  for (let i = len - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('无效的 EPUB 文件：未找到 ZIP 目录尾标识。');
  }

  const cdCount = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const entries = new Map();

  let offset = cdOffset;
  for (let i = 0; i < cdCount && offset + 46 <= len; i++) {
    if (view.getUint32(offset, true) !== ZIP_CD_SIG) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);

    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLen);
    const rawName = utf8Decoder.decode(nameBytes).replace(/\\/g, '/');

    entries.set(rawName, {
      name: rawName,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    // Also index lowercase key for case-insensitive EPUB lookups
    entries.set(rawName.toLowerCase(), entries.get(rawName));

    offset += 46 + nameLen + extraLen + commentLen;
  }

  async function readBytes(path) {
    const clean = normalizeZipPath(path);
    const entry = entries.get(clean) || entries.get(clean.toLowerCase());
    if (!entry) return null;

    const lfh = entry.localHeaderOffset;
    if (lfh + 30 > len || view.getUint32(lfh, true) !== ZIP_LFH_SIG) {
      throw new Error(`EPUB 条目头损坏：${entry.name}`);
    }
    const nameLen = view.getUint16(lfh + 26, true);
    const extraLen = view.getUint16(lfh + 28, true);
    const dataStart = lfh + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > len) {
      throw new Error(`EPUB 文件已截断：${entry.name}`);
    }
    const compressed = bytes.subarray(dataStart, dataEnd);

    if (entry.method === 0) {
      return compressed;
    }
    if (entry.method === 8) {
      if (typeof DecompressionStream !== 'function') {
        throw new Error('当前浏览器内核不支持 DecompressionStream，无法解压 EPUB。请升级浏览器或 Android WebView。');
      }
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(compressed);
      writer.close();
      const reader = ds.readable.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      const out = new Uint8Array(total);
      let pos = 0;
      for (const chunk of chunks) {
        out.set(chunk, pos);
        pos += chunk.byteLength;
      }
      return out;
    }
    throw new Error(`EPUB 使用了不支持的压缩算法（method=${entry.method}）：${entry.name}`);
  }

  async function readText(path) {
    const data = await readBytes(path);
    if (!data) return null;
    return utf8Decoder.decode(data);
  }

  return { entries, readBytes, readText };
}

function normalizeZipPath(path) {
  const parts = String(path || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function resolveRelativePath(baseFilePath, href) {
  const cleanHref = decodeURIComponentSafe(String(href || '').split('#')[0].split('?')[0]);
  if (!cleanHref) return '';
  if (cleanHref.startsWith('/')) return normalizeZipPath(cleanHref);
  const slashIdx = baseFilePath.lastIndexOf('/');
  const dir = slashIdx >= 0 ? baseFilePath.slice(0, slashIdx + 1) : '';
  return normalizeZipPath(dir + cleanHref);
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&ldquo;/gi, '“')
    .replace(/&rdquo;/gi, '”')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rsquo;/gi, '’')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&middot;/gi, '·')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10) || 32))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16) || 32));
}

function parseXmlAttr(tagStr, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = tagStr.match(re);
  return m ? decodeHtmlEntities(m[1] ?? m[2] ?? '') : '';
}

/**
 * Parse container.xml to locate the OPF package file path.
 */
function findOpfPath(containerXml) {
  const m = String(containerXml || '').match(/<rootfile\b[^>]*>/i);
  if (!m) return null;
  const fullPath = parseXmlAttr(m[0], 'full-path');
  return fullPath ? normalizeZipPath(fullPath) : null;
}

/**
 * Parse OPF XML metadata, manifest items, and spine order.
 */
function parseOpf(opfXml, opfPath) {
  const titleMatch = opfXml.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i);
  const creatorMatch = opfXml.match(/<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')).trim() : '';
  const author = creatorMatch ? decodeHtmlEntities(creatorMatch[1].replace(/<[^>]+>/g, '')).trim() : '';

  const manifest = new Map();
  let ncxPath = null;
  let navPath = null;

  const itemRegex = /<item\b[^>]*\/?>/gi;
  let itemMatch;
  while ((itemMatch = itemRegex.exec(opfXml)) !== null) {
    const tag = itemMatch[0];
    const id = parseXmlAttr(tag, 'id');
    const href = parseXmlAttr(tag, 'href');
    const mediaType = parseXmlAttr(tag, 'media-type').toLowerCase();
    const properties = parseXmlAttr(tag, 'properties').toLowerCase();
    if (!id || !href) continue;

    const fullPath = resolveRelativePath(opfPath, href);
    manifest.set(id, { id, href, fullPath, mediaType, properties });

    if (mediaType === 'application/x-dtbncx+xml' && !ncxPath) {
      ncxPath = fullPath;
    }
    if (properties.split(/\s+/).includes('nav') && !navPath) {
      navPath = fullPath;
    }
  }

  const spine = [];
  const spineMatch = opfXml.match(/<spine\b[^>]*>([\s\S]*?)<\/spine>/i);
  if (spineMatch) {
    const spineHeader = opfXml.match(/<spine\b[^>]*>/i)?.[0] || '';
    const tocId = parseXmlAttr(spineHeader, 'toc');
    if (tocId && manifest.has(tocId) && !ncxPath) {
      ncxPath = manifest.get(tocId).fullPath;
    }
    const itemrefRegex = /<itemref\b[^>]*\/?>/gi;
    let refMatch;
    while ((refMatch = itemrefRegex.exec(spineMatch[1])) !== null) {
      const idref = parseXmlAttr(refMatch[0], 'idref');
      const linear = parseXmlAttr(refMatch[0], 'linear').toLowerCase();
      if (!idref || linear === 'no') continue;
      const item = manifest.get(idref);
      if (!item) continue;
      if (
        item.mediaType.includes('html') ||
        item.mediaType.includes('xml') ||
        /\.(?:xhtml|html|htm|xml)$/i.test(item.fullPath)
      ) {
        spine.push(item);
      }
    }
  }

  return { title, author, manifest, spine, ncxPath, navPath };
}

/**
 * Parse EPUB3 NAV XHTML or EPUB2 NCX TOC into a map: zipPath -> chapterTitle.
 */
function parseTocTitles(tocXml, tocFilePath, isNav = false) {
  const map = new Map();
  if (!tocXml) return map;

  if (isNav) {
    // Prefer <nav epub:type="toc"> ... </nav> if present
    const navMatch = tocXml.match(/<nav\b[^>]*type\s*=\s*["']toc["'][^>]*>([\s\S]*?)<\/nav>/i);
    const scope = navMatch ? navMatch[1] : tocXml;
    const linkRe = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = linkRe.exec(scope)) !== null) {
      const target = resolveRelativePath(tocFilePath, m[1]);
      const label = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      if (target && label && !map.has(target)) {
        map.set(target, label);
      }
    }
  } else {
    const npRe = /<navPoint\b[^>]*>([\s\S]*?)<\/navPoint>/gi;
    // Use stack-free match of <navLabel>...<text>...</text></navLabel> followed by <content src="..."/>
    const entryRe = /<navLabel\b[^>]*>[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>[\s\S]*?<\/navLabel>\s*<content\b[^>]*src\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
    let m;
    while ((m = entryRe.exec(tocXml)) !== null) {
      const label = decodeHtmlEntities(m[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      const target = resolveRelativePath(tocFilePath, m[2]);
      if (target && label && !map.has(target)) {
        map.set(target, label);
      }
    }
    void npRe;
  }

  return map;
}

/**
 * Extract readable title + clean verbatim paragraphs from an XHTML/HTML spine document.
 */
function extractChapterFromHtml(xhtml) {
  let heading = '';

  // Remove script/style/head noise first for both DOM and regex fallback
  const bodyMatch = String(xhtml || '').match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const titleTagMatch = String(xhtml || '').match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const bodyHtml = bodyMatch ? bodyMatch[1] : String(xhtml || '');

  // Strip scripts, styles, comments, svg
  const cleaned = bodyHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '');

  // Extract first heading as candidate chapter title
  const hMatch = cleaned.match(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/i);
  if (hMatch) {
    heading = decodeHtmlEntities(hMatch[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  } else if (titleTagMatch) {
    heading = decodeHtmlEntities(titleTagMatch[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
  }

  let text = '';
  if (typeof DOMParser === 'function') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(`<!doctype html><html><body>${cleaned}</body></html>`, 'text/html');
    const blocks = [];
    const blockTags = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'PRE']);

    const walk = (node) => {
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === 3) {
          const val = (child.nodeValue || '').replace(/\r?\n/g, ' ').trim();
          if (val) blocks.push(val);
        } else if (child.nodeType === 1) {
          const tag = child.tagName;
          if (tag === 'BR') continue;
          if (blockTags.has(tag)) {
            const hasNestedBlock = Array.from(child.children).some((c) => blockTags.has(c.tagName));
            if (hasNestedBlock) {
              walk(child);
            } else {
              const line = (child.textContent || '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();
              if (line) blocks.push(line);
            }
          } else {
            walk(child);
          }
        }
      }
    };
    walk(doc.body);
    text = blocks.join('\n\n');
  } else {
    // Node/fallback clean block converter
    text = cleaned
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|h[1-6]|li|blockquote|section|tr)>/gi, '\n\n')
      .replace(/<[^>]+>/g, '')
      .split(/\n{2,}/)
      .map((line) => decodeHtmlEntities(line).replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n\n');
  }

  return { heading, text: text.trim() };
}

/**
 * Parse a local EPUB binary (ArrayBuffer / Uint8Array / File) into preview chapters.
 */
export async function loadEpubSource(fileOrBuffer, fallbackName = 'novel.epub') {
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
    throw new Error('不支持的 EPUB 输入，请选择本地 .epub 文件。');
  }

  if (bytes.byteLength < 22) {
    throw new Error('所选 EPUB 文件过小或已损坏。');
  }

  const zip = parseZipEntries(bytes);
  const containerXml = await zip.readText('META-INF/container.xml');
  if (!containerXml) {
    throw new Error('无效的 EPUB 文件：缺少 META-INF/container.xml。');
  }

  const opfPath = findOpfPath(containerXml);
  if (!opfPath) {
    throw new Error('无效的 EPUB 文件：无法解析 OPF 包路径。');
  }

  const opfXml = await zip.readText(opfPath);
  if (!opfXml) {
    throw new Error(`无效的 EPUB 文件：未找到 ${opfPath}。`);
  }

  const opf = parseOpf(opfXml, opfPath);
  if (!opf.spine.length) {
    throw new Error('该 EPUB 中没有可读取的正文章节（spine 为空）。');
  }

  // Merge TOC titles from NAV (EPUB3) and NCX (EPUB2)
  const tocTitles = new Map();
  if (opf.navPath) {
    const navXml = await zip.readText(opf.navPath);
    for (const [k, v] of parseTocTitles(navXml, opf.navPath, true)) {
      tocTitles.set(k.toLowerCase(), v);
    }
  }
  if (opf.ncxPath) {
    const ncxXml = await zip.readText(opf.ncxPath);
    for (const [k, v] of parseTocTitles(ncxXml, opf.ncxPath, false)) {
      if (!tocTitles.has(k.toLowerCase())) {
        tocTitles.set(k.toLowerCase(), v);
      }
    }
  }

  const chapters = [];
  const allTextParts = [];

  for (let i = 0; i < opf.spine.length; i++) {
    const item = opf.spine[i];
    // Skip navigation document if listed in spine
    if (opf.navPath && item.fullPath.toLowerCase() === opf.navPath.toLowerCase()) continue;

    const html = await zip.readText(item.fullPath);
    if (!html) continue;

    const { heading, text } = extractChapterFromHtml(html);
    // Skip empty/cover-only image wrapper pages
    if (!text || text.length < 2) continue;

    const tocTitle = tocTitles.get(item.fullPath.toLowerCase()) || '';
    const title = tocTitle || heading || `第 ${chapters.length + 1} 节`;
    const charCount = text.replace(/\s+/g, '').length;
    const contentHash = computeContentHash(text);

    chapters.push({
      tempId: `epub_${chapters.length}_${contentHash.slice(0, 8)}`,
      index: chapters.length,
      title: title.slice(0, 80),
      type: 'chapter',
      content: text,
      charCount,
      contentHash,
      startOffset: 0,
      endOffset: text.length,
    });
    allTextParts.push(text);
  }

  if (!chapters.length) {
    throw new Error('未能从该 EPUB 中提取到有效正文内容。');
  }

  const fallbackTitle = fileName.replace(/\.epub$/i, '').trim() || '未命名书籍';
  const fullText = allTextParts.join('\n\n');

  return {
    format: 'epub',
    fileName,
    suggestedTitle: opf.title || fallbackTitle,
    author: opf.author || '',
    fileSize,
    bytes,
    text: fullText,
    encoding: 'EPUB (UTF-8)',
    bomRemoved: false,
    replacementCount: 0,
    sourceHash: computeContentHash(fullText),
    chapters,
    error: null,
  };
}
