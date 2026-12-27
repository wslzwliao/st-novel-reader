/**
 * st-novel-reader: Prompt Builder & Parser (Simple Mode + st-chatu8 Preset Mode)
 *
 * Modes:
 *  - 'simple': Fast direct English danbooru tags. Routes through st-chatu8's own
 *    LLM channel when enabled & `chatu8UseOwnLLM` is on; otherwise falls back to
 *    SillyTavern `generateRaw` / `generateQuietPrompt`.
 *  - 'chatu8': Pulls st-chatu8's active preset / jailbreak / trigger entries via
 *    `ch-llm-image-gen-get-prompt-request`, merges the reader's selected novel
 *    prose (matching st-chatu8's own llmRequest.js pattern), and executes through
 *    `ch-llm-image-gen-request`.
 *
 * Also exposes `modifyTagWithChatu8()` using `ch-llm-tag-modify-*` events.
 */

import {
  applyStylePresetToPrompt,
  fetchChatu8ImageGenPrompt,
  fetchChatu8TagModifyPrompt,
  getChatu8TagDelimiters,
  isChatu8Enabled,
  runChatu8LLMImageGen,
  runChatu8TagModify,
} from './image-provider.js';
import { logInfo, logWarn } from './logger.js';
import { ensureExtensionSettings, formatCharEntryTag, getSTContext } from './storage.js';

export const DEFAULT_SIMPLE_PROMPT_TEMPLATE = `你是一个小说插画提示词助手。请根据下方选中的小说正文，提炼出最值得画的单一画面瞬间，直接输出适合 NovelAI / Stable Diffusion / ComfyUI 使用的英文 danbooru 风格标签（逗号分隔）。

要求：
1. 包含：人物数量（如 1girl / 1boy 1girl / no humans）、可见外貌与发型瞳色、当前服装、表情与视线、姿势与核心动作、场景与关键道具、景别（close-up / upper body / medium shot / full body / wide shot）、光线与色调氛围。
2. 严格贴合正文事实，不要编造原文不存在的人物或剧情。
3. 不要输出质量词、负面词、画师串、中文解释、<thinking> 标签或 Markdown 代码块。`;

export const WRAPPER_PRESETS = {
  none: { label: '不包裹（直接传标签）', wrap: (s) => s },
  chatu8_tag: { label: 'image### … ###（st-chatu8 默认）', wrap: (s) => `image###\n${s}\n###` },
  image_tag: { label: '<image>…</image>', wrap: (s) => `<image>\n${s}\n</image>` },
  slash_image: { label: '/image …', wrap: (s) => `/image ${s}` },
  custom: { label: '自定义包裹模板', wrap: null },
};

/* -------------------------------------------------------------------------- */
/* Paragraph Segment & Formatting Helpers                                     */
/* -------------------------------------------------------------------------- */

export function buildTargetSegments(unitsOrProse) {
  const segments = [];
  if (Array.isArray(unitsOrProse)) {
    for (let i = 0; i < unitsOrProse.length; i++) {
      const u = unitsOrProse[i];
      const text = String(u?.text || '').trim();
      if (!text) continue;
      const id = `P${segments.length + 1}`;
      segments.push({
        id,
        sourceLine: typeof u?.paraIdx === 'number' ? u.paraIdx : i,
        localIndex: i,
        text,
      });
    }
  } else {
    const lines = String(unitsOrProse || '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i].trim();
      if (!text) continue;
      const id = `P${segments.length + 1}`;
      segments.push({
        id,
        sourceLine: i,
        localIndex: i,
        text,
      });
    }
  }
  const promptText = segments.map((s) => `${s.text} ⟦${s.id}⟧`).join('\n');
  return { segments, promptText };
}

export function looksLikeRawProse(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/image###[\s\S]*?###/i.test(s)) return false;
  if (/<(image|pic)\b/i.test(s)) return false;
  if (/^\s*\/(image|sd|draw|imagine|img)\b/i.test(s)) return false;
  if (s.startsWith('{') || s.startsWith('[')) {
    try {
      const obj = JSON.parse(s);
      if (obj && (typeof obj.tag === 'string' || typeof obj.prompt === 'string' || Array.isArray(obj.images))) return false;
    } catch {
      // Not valid JSON
    }
  }
  const cjkCount = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const asciiCount = (s.match(/[a-zA-Z]/g) || []).length;
  if (cjkCount >= 6 && cjkCount * 2 >= asciiCount) return true;
  if (/[“”「」『』。！？；]/.test(s) && s.length > 20) return true;
  return false;
}

export function wrapPromptContent(content, wrapperMode = 'none', customWrapper = '', ctx = getSTContext()) {
  const body = String(content || '').trim();
  if (!body) return '';
  if (!wrapperMode || wrapperMode === 'none') return body;
  if (wrapperMode === 'chatu8_tag') {
    const { startTag, endTag } = getChatu8TagDelimiters(ctx);
    return `${startTag}\n${body}\n${endTag}`;
  }
  if (wrapperMode === 'custom') {
    const tpl = String(customWrapper || '').trim();
    if (!tpl) return body;
    if (tpl.includes('{{content}}')) return tpl.replaceAll('{{content}}', body);
    if (tpl.includes('{{prompt}}')) return tpl.replaceAll('{{prompt}}', body);
    return `${tpl}\n${body}`;
  }
  const preset = WRAPPER_PRESETS[wrapperMode];
  return preset?.wrap ? preset.wrap(body) : body;
}

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripThinkingBlocks(raw) {
  const matches = [];
  const cleaned = String(raw || '').replace(/<think(?:ing)?\b[^>]*>([\s\S]*?)<\/think(?:ing)?>/gi, (_, inner) => {
    const t = String(inner || '').trim();
    if (t) matches.push(t);
    return '';
  });
  return { thinking: matches.join('\n\n'), cleaned: cleaned.trim() };
}

function normalizeOrientation(raw, tagText = '', lockedSize = null) {
  if (lockedSize === 'portrait' || lockedSize === 'landscape') return lockedSize;
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'landscape' || s === 'horizontal' || s === 'wide' || s === '横' || s === '横图') return 'landscape';
  if (s === 'portrait' || s === 'vertical' || s === '竖' || s === '竖图') return 'portrait';
  if (/\b(wide shot|panoramic|crowd|landscape|scenery)\b/i.test(tagText)) return 'landscape';
  return 'portrait';
}

/* -------------------------------------------------------------------------- */
/* st-chatu8 Preset Message Merger (matches llmRequest.js behavior)           */
/* -------------------------------------------------------------------------- */

const PROSE_PLACEHOLDERS = [
  '{{正文}}',
  '{{内容}}',
  '{{小说正文}}',
  '{{目标正文}}',
  '{{input}}',
  '{{text}}',
  '{{prompt}}',
  '{{context}}',
];

export function mergeChatu8PresetMessages(presetPrompt, userContent) {
  const body = String(userContent || '').trim();
  const list = Array.isArray(presetPrompt)
    ? presetPrompt
        .filter((m) => m && typeof m === 'object' && m.content !== undefined)
        .map((m) => ({ role: String(m.role || 'user'), content: m.content }))
    : typeof presetPrompt === 'string' && presetPrompt.trim()
      ? [{ role: 'system', content: presetPrompt.trim() }]
      : [];

  if (!list.length) {
    return [{ role: 'user', content: body }];
  }

  let replaced = false;
  const merged = list.map((msg) => {
    if (typeof msg.content !== 'string') return msg;
    let next = msg.content;
    for (const ph of PROSE_PLACEHOLDERS) {
      if (next.includes(ph)) {
        next = next.replaceAll(ph, body);
        replaced = true;
      }
    }
    return { ...msg, content: next };
  });

  if (!replaced) {
    merged.push({ role: 'user', content: body });
  }
  return merged;
}

/* -------------------------------------------------------------------------- */
/* Tag Extraction (supports image### ... ###, JSON, <image>, plain tags)     */
/* -------------------------------------------------------------------------- */

function extractDelimitedBlocks(text, startTag, endTag) {
  const blocks = [];
  if (startTag && endTag) {
    const re = new RegExp(`${escapeRegExp(startTag)}([\\s\\S]*?)${escapeRegExp(endTag)}`, 'gi');
    for (const m of text.matchAll(re)) {
      const inner = String(m[1] || '').trim();
      if (inner) blocks.push(inner);
    }
  }
  if (!blocks.length) {
    const fallbackRe = /image###([\s\S]*?)###/gi;
    for (const m of text.matchAll(fallbackRe)) {
      const inner = String(m[1] || '').trim();
      if (inner) blocks.push(inner);
    }
  }
  if (!blocks.length) {
    const xmlRe = /<(?:image|pic)(?:\s[^>]*)?>([\s\S]*?)<\/(?:image|pic)>/gi;
    for (const m of text.matchAll(xmlRe)) {
      const inner = String(m[1] || '').trim();
      if (inner) blocks.push(inner);
    }
  }
  return blocks;
}

function makeItem({ position, sourceLine, tag, negative = '', sizeRaw = null, lockedSize = null }) {
  const cleanTag = String(tag || '').trim();
  const size = normalizeOrientation(sizeRaw, cleanTag, lockedSize);
  return {
    position,
    sourceLine,
    tag: cleanTag,
    negative: String(negative || '').trim(),
    size,
    aspectRatio: size === 'landscape' ? '4:3' : '3:4',
    structured: { position, tag: cleanTag, ...(negative ? { negative } : {}), size },
  };
}

export function extractTagsFromReply(raw, segments = [], { maxImages = 1, lockedSize = null, startTag = 'image###', endTag = '###' } = {}) {
  const { thinking, cleaned } = stripThinkingBlocks(raw);
  const text = String(cleaned || '')
    .replace(/^```(?:json|text|tags|markdown)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  if (!text) throw new Error('模型返回空内容');

  const posMap = new Map(
    (Array.isArray(segments) ? segments : [])
      .filter((s) => typeof s?.sourceLine === 'number' && Number.isFinite(s.sourceLine) && s.sourceLine >= 0)
      .map((s) => [s.id || s.label, s.sourceLine]),
  );
  const segList = Array.isArray(segments) ? segments : [];
  const lastSeg = segList.length > 0 ? segList[segList.length - 1] : { id: 'P1', sourceLine: null };
  const resolveSegLine = (seg) =>
    typeof seg?.sourceLine === 'number' && Number.isFinite(seg.sourceLine) && seg.sourceLine >= 0
      ? seg.sourceLine
      : null;

  // 1) Delimited st-chatu8 blocks (`image### ... ###` or custom startTag/endTag or `<image>`)
  const blocks = extractDelimitedBlocks(text, startTag, endTag);
  if (blocks.length > 0) {
    const picked = blocks.slice(0, maxImages);
    const images = picked.map((block, idx) => {
      const seg = picked.length === 1
        ? lastSeg
        : (segList[Math.min(idx, Math.max(0, segList.length - 1))] || lastSeg);
      const cleanBlock = block
        .replace(/^[\r\n]+|[\r\n]+$/g, '')
        .replace(/\r?\n\s*\r?\n/g, '\n')
        .trim();
      return makeItem({
        position: seg.id,
        sourceLine: resolveSegLine(seg),
        tag: cleanBlock,
        lockedSize,
      });
    });
    return { thinking, images, parsedAs: 'chatu8-block' };
  }

  // 2) JSON array / object
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text.replace(/,\s*([}\]])/g, '$1'));
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.images)
          ? parsed.images
          : [parsed];
      const images = [];
      for (const entry of arr) {
        if (!entry || typeof entry !== 'object') continue;
        const tag = String(entry.tag ?? entry.prompt ?? '').trim().replace(/[\r\n]+/g, ' ');
        if (!tag) continue;
        const rawPos = String(entry.position ?? entry.id ?? '').trim().toUpperCase();
        const validPos = rawPos && posMap.has(rawPos) ? rawPos : lastSeg.id;
        const sourceLine = posMap.has(validPos) ? posMap.get(validPos) : resolveSegLine(lastSeg);
        images.push(
          makeItem({
            position: validPos,
            sourceLine,
            tag,
            negative: entry.negative ?? entry.negative_prompt ?? '',
            sizeRaw: entry.size ?? entry.orientation,
            lockedSize,
          }),
        );
        if (images.length >= maxImages) break;
      }
      if (images.length > 0) {
        return { thinking, images, parsedAs: 'json' };
      }
    } catch {
      // Fall through to plain tag text
    }
  }

  // 3) Plain comma-separated tags
  const cleanTag = text
    .replace(/^(?:prompt|tags?)\s*[:：]\s*/i, '')
    .replace(/[\r\n]+/g, ', ')
    .replace(/,\s*,+/g, ', ')
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();
  if (!cleanTag) throw new Error('未能提取到有效提示词');

  return {
    thinking,
    images: [
      makeItem({
        position: lastSeg.id,
        sourceLine: resolveSegLine(lastSeg),
        tag: cleanTag,
        lockedSize,
      }),
    ],
    parsedAs: 'plain-tags',
  };
}

export function parseEditablePromptText(rawText, segments = [], opts = {}) {
  const s = String(rawText || '').trim();
  if (!s) return { thinking: '', images: [], parsedAs: 'empty' };
  const { startTag, endTag } = getChatu8TagDelimiters(opts.ctx || getSTContext());
  const segList = Array.isArray(segments) ? segments : [];
  const lastSeg = segList.length > 0 ? segList[segList.length - 1] : null;
  const fallbackLine =
    typeof lastSeg?.sourceLine === 'number' && Number.isFinite(lastSeg.sourceLine) && lastSeg.sourceLine >= 0
      ? lastSeg.sourceLine
      : null;
  try {
    return extractTagsFromReply(s, segList, {
      maxImages: 16,
      lockedSize: opts.lockedSize || null,
      startTag,
      endTag,
    });
  } catch {
    return {
      thinking: '',
      images: [
        makeItem({
          position: lastSeg?.id || 'P1',
          sourceLine: fallbackLine,
          tag: s,
          lockedSize: opts.lockedSize || null,
        }),
      ],
      parsedAs: 'plain',
    };
  }
}

export function buildEditablePromptOutput(plan, readerSettings = {}) {
  const images = plan?.images || [];
  if (!images.length) return '';
  const outputFormat = readerSettings.promptOutputFormat || 'tags';
  const wrapperMode = readerSettings.promptWrapperMode || 'none';
  const customWrapper = readerSettings.customPromptWrapper || '';

  if (outputFormat === 'json' && images.length > 0) {
    const payload = images.length === 1
      ? images[0].structured
      : { images: images.map((i) => i.structured) };
    return wrapPromptContent(JSON.stringify(payload, null, 2), wrapperMode, customWrapper);
  }

  if (images.length === 1) {
    return wrapPromptContent(images[0].tag, wrapperMode, customWrapper);
  }
  const { startTag, endTag } = getChatu8TagDelimiters();
  return images.map((i) => `${startTag}\n${i.tag}\n${endTag}`).join('\n\n');
}

/* -------------------------------------------------------------------------- */
/* SillyTavern Fallback LLM Invocation                                        */
/* -------------------------------------------------------------------------- */

function flattenMessagesForQuietPrompt(messages) {
  return messages
    .map((m) => `### [${String(m.role || 'user').toUpperCase()}]\n${m.content}`)
    .join('\n\n');
}

async function callSTLLM(messages, { signal, ctx }) {
  if (!ctx) {
    throw new Error('当前不在 SillyTavern 环境中，无法调用大模型生成 tag。');
  }
  if (signal?.aborted) {
    throw Object.assign(new Error('已取消生成 tag'), { code: 'aborted' });
  }
  if (typeof ctx.generateRaw === 'function') {
    const systemParts = messages.filter((m) => m.role === 'system').map((m) => m.content);
    const userParts = messages.filter((m) => m.role !== 'system').map((m) => m.content);
    const res = await ctx.generateRaw({
      systemPrompt: systemParts.join('\n\n'),
      prompt: userParts.join('\n\n'),
      jsonSchema: null,
    });
    return String(res || '');
  }
  if (typeof ctx.generateQuietPrompt === 'function') {
    const combined = flattenMessagesForQuietPrompt(messages);
    try {
      return String((await ctx.generateQuietPrompt({ quietPrompt: combined, skipWIAN: false })) || '');
    } catch {
      return String((await ctx.generateQuietPrompt(combined)) || '');
    }
  }
  throw new Error('当前 SillyTavern 未提供 generateRaw / generateQuietPrompt 接口，无法生成 tag。');
}

function buildSimplePromptMessages({
  segments,
  promptText,
  chapterTitle = '',
  contextText = '',
  libraryEntries = [],
  maxImages = 1,
  lockedSize = null,
  taskNote = '',
  simpleTemplate = '',
  userName = '',
  charName = '',
  startTag = 'image###',
  endTag = '###',
} = {}) {
  const sysBase = String(simpleTemplate || '').trim() || DEFAULT_SIMPLE_PROMPT_TEMPLATE;
  const charHint = Array.isArray(libraryEntries) && libraryEntries.length
    ? `\n\n可参考的角色固定外貌：\n${libraryEntries.slice(0, 12).map((e) => `- ${e.name}: ${formatCharEntryTag(e) || e.nl || ''}`).join('\n')}`
    : '';
  const sizeHint = lockedSize ? `\n画幅倾向：${lockedSize === 'landscape' ? '横图（landscape）' : '竖图（portrait）'}` : '';
  const roleHint = (userName || charName)
    ? `\n当前作品信息：主角=${userName || '未知'}，角色=${charName || '未知'}`
    : '';
  const formatHint = maxImages > 1
    ? `\n\n请从中选出 1～${maxImages} 个最具画面感的不同瞬间，每个瞬间用 ${startTag} ... ${endTag} 包裹输出英文 tag，不要多余解释。`
    : `\n\n只输出一行英文逗号分隔的 tag，不要任何前后说明、引号、序号或代码块。`;

  const titleLine = chapterTitle ? `章节：${chapterTitle}\n` : '';
  const prevLine = contextText && String(contextText).trim()
    ? `前文参考（仅理解上下文，不给此段选图）：\n${String(contextText).trim().slice(-800)}\n\n`
    : '';
  const noteLine = taskNote && String(taskNote).trim() ? `${String(taskNote).trim()}\n\n` : '';
  const body = maxImages > 1 ? promptText : segments.map((s) => s.text).join('\n');

  return [
    { role: 'system', content: `${sysBase}${roleHint}${sizeHint}${formatHint}` },
    { role: 'user', content: `${titleLine}${charHint ? `${charHint}\n\n` : ''}${noteLine}${prevLine}目标正文：\n${body}` },
  ];
}

/* -------------------------------------------------------------------------- */
/* Main Step-1 Runner                                                         */
/* -------------------------------------------------------------------------- */

export async function generateTagPlanFromProse({
  units = null,
  prose = '',
  chapterTitle = '',
  contextText = '',
  libraryEntries = [],
  channel = 'single',
  maxImages = null,
  taskNote = '',
  signal = null,
  onStep = null,
  ctx = getSTContext(),
} = {}) {
  const reader = ensureExtensionSettings(ctx).reader;
  const isChapter = channel === 'chapter';
  const targetMax = Math.max(
    1,
    Number(maxImages) ||
      Number(isChapter ? reader.promptMaxImagesChapter : reader.promptMaxImagesSingle) ||
      (isChapter ? 4 : 1),
  );
  const lockedSize =
    reader.promptOrientationLock === 'portrait' || reader.promptOrientationLock === 'landscape'
      ? reader.promptOrientationLock
      : null;

  const { segments, promptText } = buildTargetSegments(units && units.length ? units : prose);
  if (!segments.length) {
    throw new Error('选中的正文为空，无法生成 tag。');
  }

  const { startTag, endTag } = getChatu8TagDelimiters(ctx);
  const promptMode = reader.promptMode === 'chatu8' ? 'chatu8' : 'simple';
  const chatu8Ready = isChatu8Enabled(ctx);
  const useChatu8LLM = promptMode === 'chatu8' || (reader.chatu8UseOwnLLM !== false && chatu8Ready);

  let messages;
  let sourceLabel;

  if (promptMode === 'chatu8') {
    if (!chatu8Ready) {
      throw Object.assign(
        new Error('已选择「st-chatu8 插件预设模式」，请先在酒馆开启 st-chatu8 总开关（scriptEnabled）。'),
        { code: 'not_configured' },
      );
    }
    onStep?.('memory', '正在读取 st-chatu8 当前激活的预设 / 破限 / 触发条目…');
    logInfo('st-chatu8', '发送 ch-llm-image-gen-get-prompt-request 读取插件预设');
    const presetPrompt = await fetchChatu8ImageGenPrompt({ signal }, ctx);

    const charHint = Array.isArray(libraryEntries) && libraryEntries.length
      ? `【角色外貌参考】\n${libraryEntries.slice(0, 12).map((e) => `- ${e.name}: ${formatCharEntryTag(e) || e.nl || ''}`).join('\n')}\n\n`
      : '';
    const titleLine = chapterTitle ? `章节：${chapterTitle}\n` : '';
    const prevLine = contextText && String(contextText).trim()
      ? `前文参考（仅理解上下文）：\n${String(contextText).trim().slice(-800)}\n\n`
      : '';
    const noteLine = taskNote && String(taskNote).trim() ? `${String(taskNote).trim()}\n\n` : '';
    const countLine = targetMax > 1 ? `请选出 1～${targetMax} 个画面瞬间，每个用 ${startTag}...${endTag} 包裹。\n\n` : '';
    const userContent = `${titleLine}${charHint}${noteLine}${countLine}${prevLine}目标正文：\n${segments.map((s) => s.text).join('\n')}`;

    messages = mergeChatu8PresetMessages(presetPrompt, userContent);
    sourceLabel = 'st-chatu8 预设 + 独立副 API';
    logInfo('st-chatu8', `已合并预设消息（共 ${messages.length} 条）`);
  } else {
    onStep?.('memory', '简洁直出模式：正在准备小说正文…');
    messages = buildSimplePromptMessages({
      segments,
      promptText,
      chapterTitle,
      contextText,
      libraryEntries,
      maxImages: targetMax,
      lockedSize,
      taskNote,
      simpleTemplate: reader.promptSimpleText || '',
      userName: String(ctx?.name1 || '').trim(),
      charName: String(ctx?.name2 || '').trim(),
      startTag,
      endTag,
    });
    sourceLabel = useChatu8LLM ? '简洁直出（st-chatu8 副 API）' : '简洁直出（酒馆主 API）';
  }

  onStep?.('llm', `正在调用 ${sourceLabel} 生成 tag…`);
  logInfo('提示词', `调用 ${sourceLabel}（目标 ${targetMax} 张）`);

  let rawReply;
  if (useChatu8LLM) {
    const res = await runChatu8LLMImageGen(messages, { signal }, ctx);
    rawReply = res.result;
  } else {
    rawReply = await callSTLLM(messages, { signal, ctx });
  }

  if (signal?.aborted) {
    throw Object.assign(new Error('已取消生成 tag'), { code: 'aborted' });
  }

  onStep?.('parse', '正在提取并整理提示词…');
  const plan = extractTagsFromReply(rawReply, segments, {
    maxImages: targetMax,
    lockedSize,
    startTag,
    endTag,
  });

  const formattedText = buildEditablePromptOutput(plan, reader);
  logInfo('解析', `提取完成：${plan.images.length} 张图（${plan.parsedAs}）`);
  return {
    ...plan,
    segments,
    formattedText,
  };
}

/**
 * Modify an existing image tag via st-chatu8's `ch-llm-tag-modify-*` events.
 * Falls back to SillyTavern's LLM if st-chatu8 is unavailable.
 */
export async function modifyTagWithChatu8({ currentTag, userDemand, signal = null, ctx = getSTContext() } = {}) {
  const tag = String(currentTag || '').trim();
  const demand = String(userDemand || '').trim();
  if (!tag) throw new Error('当前提示词为空。');
  if (!demand) throw new Error('请输入改词需求（例如：换成夜景、改成近景笑脸）。');

  const { startTag, endTag } = getChatu8TagDelimiters(ctx);

  let rawReply = '';
  if (isChatu8Enabled(ctx)) {
    let basePrompt = [];
    try {
      basePrompt = await fetchChatu8TagModifyPrompt({ signal }, ctx);
    } catch (err) {
      logWarn('改词', `读取 st-chatu8 改词预设失败，使用默认指令：${err?.message || String(err)}`);
    }
    const baseList = Array.isArray(basePrompt)
      ? basePrompt.map((m) => ({
          role: m.role || 'user',
          content: typeof m.content === 'string'
            ? m.content.replaceAll('{{当前tag}}', tag).replaceAll('{{需求}}', demand)
            : m.content,
        }))
      : [];
    const hadPlaceholder = JSON.stringify(basePrompt).includes('{{当前tag}}');
    const messages = hadPlaceholder
      ? baseList
      : [
          ...baseList,
          {
            role: 'user',
            content: `请根据修改需求调整下方生图 tag，只输出修改后的英文 tag（可用 ${startTag}...${endTag} 包裹），不要解释。\n\n当前 tag：\n${tag}\n\n修改需求：\n${demand}`,
          },
        ];
    logInfo('st-chatu8', '发送 ch-llm-tag-modify-request');
    const res = await runChatu8TagModify(messages, { signal }, ctx);
    rawReply = res.result;
  } else {
    rawReply = await callSTLLM(
      [
        {
          role: 'system',
          content: '你是生图提示词修改助手。保留未要求改变的画风/人物/场景特征，仅按用户需求精准修改，只输出一行修改后的英文 danbooru tag，不要解释或代码块。',
        },
        {
          role: 'user',
          content: `当前 tag：\n${tag}\n\n修改需求：\n${demand}`,
        },
      ],
      { signal, ctx },
    );
  }

  const parsed = extractTagsFromReply(rawReply, [], {
    maxImages: 1,
    startTag,
    endTag,
  });
  return parsed.images[0]?.tag || '';
}

export function formatPromptForSlashFallback(item, { stylePresetId = null, wrapperMode = 'none', customWrapper = '', ctx = getSTContext() } = {}) {
  let core = String(item?.tag || '').trim();
  if (stylePresetId && stylePresetId !== 'none') {
    core = applyStylePresetToPrompt(core, stylePresetId, ctx);
  }
  return wrapPromptContent(core, wrapperMode, customWrapper, ctx);
}
