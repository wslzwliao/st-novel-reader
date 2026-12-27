/**
 * st-novel-reader: Universal Dual-Channel Image Provider Engine & Queue
 *
 * Three-layer vendor-agnostic discovery:
 *  1. JS API providers (`registerImageProvider`, `registerAdapter`, `globalThis.STImageProviders`,
 *     and silent runtime compatibility probes for existing global APIs exposing `.generate()`).
 *  2. Auto-discovered SillyTavern slash commands (`SlashCommandParser.commands`) related to image gen.
 *  3. Custom slash command templates (`custom:single` / `custom:chapter`) with full command list hints.
 *
 * Dual-channel routing:
 *  - `single` channel: double-click / native text bubble / current screen / context / single paragraph.
 *    Saves 1 image anchored under the selected paragraph and applies plugin style presets cleanly.
 *  - `chapter` channel: full-chapter generation (`全章`), supports multi-image return arrays / multiple
 *    URLs / multiple newly appended chat images and saves every returned image into the chapter gallery.
 *
 * Original chapter prose (`message.mes`) is NEVER modified.
 */

import { emit, getRawAdapters, registerAdapter } from './integrations.js';
import {
  deleteMediaAsset,
  ensureBookMetadata,
  ensureExtensionSettings,
  getMediaAsset,
  getSTContext,
  saveCurrentChat,
  saveMediaAsset,
} from './storage.js';

const registeredProviders = new Map();
const backgroundQueue = [];
let queueRunning = false;

const IMAGE_CMD_NAME_RE =
  /^(sd|draw|image|img|imagine|genimg|gen_?img|t2i|txt2img|paint|illustrate|pic|photo|art|render)$/i;
const IMAGE_CMD_HELP_RE =
  /(生图|画图|出图|文生图|插画|绘图|generate\s+(an?\s+)?image|image\s+generation|stable\s*diffusion|comfyui|txt2img)/i;

/* -------------------------------------------------------------------------- */
/* Multi-Image URL / DataURL Extractor                                        */
/* -------------------------------------------------------------------------- */

function isLikelyImageUrl(str) {
  const s = String(str || '').trim();
  if (!s) return false;
  if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(s)) return true;
  if (/^blob:/i.test(s)) return true;
  if (/^https?:\/\/[^\s"'<>]+\.(png|jpe?g|webp|gif|avif)(\?[^\s"'<>]*)?$/i.test(s)) return true;
  if (/^\/(user\/images|img|images|thumbnail|data)\/[^\s"'<>]+$/i.test(s)) return true;
  return false;
}

/**
 * Extract ALL unique valid image URLs / data URLs from any JS result, string pipe,
 * markdown image, HTML <img> tag, or JSON array payload.
 */
export function extractImageUrlsFromAny(input) {
  const found = [];
  const seen = new Set();

  const push = (candidate) => {
    const clean = String(candidate || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    found.push(clean);
  };

  const scanString = (text) => {
    const str = String(text || '').trim();
    if (!str) return;

    if (isLikelyImageUrl(str)) {
      push(str);
      return;
    }

    // Try JSON array / object string
    if (str.startsWith('[') || str.startsWith('{')) {
      try {
        const parsed = JSON.parse(str);
        walk(parsed);
        if (found.length) return;
      } catch {
        // Fall through to regex extraction
      }
    }

    // HTML <img src="...">
    for (const m of str.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
      if (isLikelyImageUrl(m[1]) || /^https?:\/\//i.test(m[1])) push(m[1]);
    }
    // Markdown ![alt](url)
    for (const m of str.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) {
      if (isLikelyImageUrl(m[1]) || /^https?:\/\//i.test(m[1])) push(m[1]);
    }
    // Embedded data:image URIs
    for (const m of str.matchAll(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g)) {
      push(m[0]);
    }
    // Standalone image URLs or ST relative image paths
    for (const m of str.matchAll(/(https?:\/\/[^\s"'<>)]+\.(?:png|jpe?g|webp|gif|avif)(?:\?[^\s"'<>)]*)?|\/(?:user\/images|img|images|thumbnail)\/[^\s"'<>)]+)/gi)) {
      push(m[1]);
    }
  };

  const walk = (val, depth = 0) => {
    if (!val || depth > 4) return;
    if (typeof val === 'string') {
      scanString(val);
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) walk(item, depth + 1);
      return;
    }
    if (typeof val === 'object') {
      const arrayKeys = ['images', 'urls', 'dataUrls', 'results', 'outputs', 'media'];
      for (const k of arrayKeys) {
        if (Array.isArray(val[k])) walk(val[k], depth + 1);
      }
      const singleKeys = ['dataUrl', 'image', 'url', 'src', 'img', 'pipe'];
      for (const k of singleKeys) {
        if (val[k]) walk(val[k], depth + 1);
      }
      if (val.result && typeof val.result === 'object') {
        walk(val.result, depth + 1);
      }
    }
  };

  walk(input);
  return found;
}

/* -------------------------------------------------------------------------- */
/* SillyTavern Slash Command Discovery & Execution                            */
/* -------------------------------------------------------------------------- */

function getSlashCommandRegistry(ctx = getSTContext()) {
  const parser = ctx?.SlashCommandParser || globalThis.SlashCommandParser;
  const raw = parser?.commands;
  if (!raw) return [];
  const entries = [];
  if (raw instanceof Map) {
    for (const [name, def] of raw.entries()) {
      entries.push({ name: String(name || ''), help: String(def?.helpString || def?.description || '') });
    }
  } else if (typeof raw === 'object') {
    for (const [name, def] of Object.entries(raw)) {
      entries.push({ name: String(name || ''), help: String(def?.helpString || def?.description || '') });
    }
  }
  return entries
    .filter((e) => e.name.trim().length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Return ALL registered SillyTavern slash commands (used for custom command autocomplete).
 */
export function listAllSlashCommands(ctx = getSTContext()) {
  return getSlashCommandRegistry(ctx).map((c) => ({
    name: c.name,
    help: c.help.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 80),
  }));
}

function extractChatImages(ctx) {
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const urls = new Set();
  for (const msg of chat) {
    if (!msg) continue;
    if (msg.extra?.image) urls.add(String(msg.extra.image));
    if (Array.isArray(msg.extra?.image_swipes)) {
      for (const s of msg.extra.image_swipes) if (s) urls.add(String(s));
    }
    if (Array.isArray(msg.extra?.media)) {
      for (const m of msg.extra.media) {
        if (typeof m === 'string') urls.add(m);
        else if (m?.url) urls.add(String(m.url));
      }
    }
    if (typeof msg.mes === 'string' && (msg.mes.includes('<img') || msg.mes.includes('!['))) {
      for (const u of extractImageUrlsFromAny(msg.mes)) urls.add(u);
    }
  }
  return urls;
}

function buildSlashCommandText(template, prompt) {
  const tpl = String(template || '').trim();
  if (!tpl) {
    throw new Error('请先在「书架 → 设置」中填写自定义斜杠命令模板（例如：/sd {{prompt}}）。');
  }
  const normalized = tpl.startsWith('/') ? tpl : `/${tpl}`;
  const cleanPrompt = String(prompt || '').replace(/\r?\n/g, ' ').trim();
  if (normalized.includes('{{prompt}}')) {
    return normalized.replaceAll('{{prompt}}', cleanPrompt);
  }
  return `${normalized} ${cleanPrompt}`.trim();
}

async function runSlashCommandProvider(commandTemplate, prompt, ctx = getSTContext()) {
  if (!ctx) throw new Error('当前不在 SillyTavern 环境中，无法执行斜杠命令。');
  const cmdText = buildSlashCommandText(commandTemplate, prompt);
  const beforeImgs = extractChatImages(ctx);

  let execResult = null;
  if (typeof ctx.executeSlashCommandsWithOptions === 'function') {
    execResult = await ctx.executeSlashCommandsWithOptions(cmdText, {
      handleParserErrors: true,
      handleExecutionErrors: true,
      showOutput: false,
    });
  } else if (typeof ctx.executeSlashCommands === 'function') {
    execResult = await ctx.executeSlashCommands(cmdText);
  } else {
    throw new Error('当前 SillyTavern 版本未提供 executeSlashCommands 接口。');
  }

  if (execResult?.isError) {
    throw new Error(execResult.errorMessage || `命令执行失败：${cmdText}`);
  }

  // 1) Try direct pipe/return value first
  const direct = extractImageUrlsFromAny(execResult?.pipe ?? execResult);
  if (direct.length > 0) {
    return { images: direct, backend: 'slash', command: cmdText };
  }

  // 2) Fallback: check newly appended images in SillyTavern chat (some extensions post to chat)
  await new Promise((r) => setTimeout(r, 150));
  const afterImgs = extractChatImages(ctx);
  const freshImgs = [];
  for (const url of afterImgs) {
    if (!beforeImgs.has(url)) freshImgs.push(url);
  }
  if (freshImgs.length > 0) {
    return { images: freshImgs, backend: 'slash-chat', command: cmdText };
  }

  throw new Error(`命令 ${cmdText.split(/\s+/)[0]} 已执行，但未检测到返回的图片。请确认该命令会输出图片地址或在聊天中插入图片。`);
}

function wrapSlashCommandProvider(cmdName, help = '') {
  const cleanHelp = help.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return {
    id: `slash:${cmdName}`,
    name: `命令 /${cmdName}`,
    kind: 'slash',
    version: 'slash',
    help: cleanHelp,
    capabilities: ['illustration', 'multi'],
    isAvailable: (ctx = getSTContext()) => {
      if (!ctx) return false;
      return typeof ctx.executeSlashCommandsWithOptions === 'function' || typeof ctx.executeSlashCommands === 'function';
    },
    async getStatus() {
      return {
        available: true,
        ready: true,
        backend: 'slash',
        label: cleanHelp ? `斜杠命令 /${cmdName} · ${cleanHelp}` : `斜杠命令 /${cmdName}`,
      };
    },
    async getCharacters() {
      return [];
    },
    async generate(options, _callbacks, ctx = getSTContext()) {
      return runSlashCommandProvider(`/${cmdName} {{prompt}}`, options.prompt, ctx);
    },
  };
}

function wrapCustomSlashProvider(channel, ctx = getSTContext()) {
  const isChapter = channel === 'chapter';
  const id = isChapter ? 'custom:chapter' : 'custom:single';
  const label = isChapter ? '自定义整章/多图命令' : '自定义单图命令';
  return {
    id,
    name: label,
    kind: 'custom-slash',
    version: 'custom',
    capabilities: ['illustration', ...(isChapter ? ['multi'] : [])],
    isAvailable: (c = ctx) => {
      const s = ensureExtensionSettings(c).reader;
      const tpl = isChapter ? s.customChapterCommand : s.customSingleCommand;
      return Boolean(String(tpl || '').trim());
    },
    async getStatus(c = ctx) {
      const s = ensureExtensionSettings(c).reader;
      const tpl = String((isChapter ? s.customChapterCommand : s.customSingleCommand) || '').trim();
      if (!tpl) {
        return { available: false, ready: false, backend: 'custom-slash', label: '未填写自定义斜杠命令模板' };
      }
      return { available: true, ready: true, backend: 'custom-slash', label: `自定义命令：${tpl}` };
    },
    async getCharacters() {
      return [];
    },
    async generate(options, _callbacks, c = ctx) {
      const s = ensureExtensionSettings(c).reader;
      const tpl = isChapter ? s.customChapterCommand : s.customSingleCommand;
      return runSlashCommandProvider(tpl, options.prompt, c);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Layer 1: JS API Provider Wrapper & Discovery                               */
/* -------------------------------------------------------------------------- */

function detectPromptGenMethod(api) {
  if (!api || typeof api !== 'object') return null;
  for (const key of ['generatePrompt', 'generateFromProse', 'processProse', 'buildPrompts']) {
    if (typeof api[key] === 'function') return api[key].bind(api);
  }
  return null;
}

export function hasNativePromptGenerator(provider) {
  return Boolean(
    provider &&
      (typeof provider.generatePrompt === 'function' ||
        typeof provider.generateFromProse === 'function' ||
        typeof provider.processProse === 'function' ||
        typeof provider.buildPrompts === 'function'),
  );
}

function wrapGlobalApi(id, displayName, api) {
  const promptGenFn = detectPromptGenMethod(api);
  const genFn =
    typeof api?.generate === 'function'
      ? api.generate.bind(api)
      : typeof api?.generateImage === 'function'
        ? api.generateImage.bind(api)
        : typeof api?.renderFromText === 'function'
          ? api.renderFromText.bind(api)
          : typeof api?.renderMessage === 'function'
            ? api.renderMessage.bind(api)
            : null;

  const caps = ['illustration', 'multi'];
  if (typeof api?.getCharacters === 'function') caps.push('characters');
  if (promptGenFn) caps.push('prompt-gen');

  return {
    id,
    name: api.displayName || api.name || displayName,
    kind: 'js-api',
    version: api.version || 'api-v1',
    capabilities: caps,
    supportsPromptGen: Boolean(promptGenFn),
    isAvailable: () => Boolean(genFn),
    generatePrompt: promptGenFn || undefined,
    async getStatus() {
      if (typeof api.getBackendStatus !== 'function') {
        return {
          available: Boolean(genFn),
          ready: Boolean(genFn),
          label: promptGenFn ? '已就绪 · 支持插件生成提示词' : '已就绪 · 先生成提示词再调用',
        };
      }
      try {
        const status = await api.getBackendStatus();
        if (typeof status === 'string') {
          return { available: Boolean(genFn), ready: true, label: status, raw: status };
        }
        const ready =
          status?.ready ??
          status?.connected ??
          status?.online ??
          status?.ok ??
          true;
        const baseLabel = status?.message || status?.label || (ready ? '后端已就绪' : '后端未连接');
        return {
          available: Boolean(genFn),
          ready: Boolean(ready),
          backend: status?.backend || status?.provider || status?.type || 'unknown',
          label: promptGenFn ? `${baseLabel} · 支持原生提示词` : baseLabel,
          raw: status,
        };
      } catch (err) {
        return {
          available: Boolean(genFn),
          ready: false,
          label: `状态读取失败：${err?.message || String(err)}`,
        };
      }
    },
    async getCharacters() {
      if (typeof api.getCharacters !== 'function') return [];
      try {
        const result = await api.getCharacters();
        if (Array.isArray(result)) return result;
        if (Array.isArray(result?.characters)) return result.characters;
        return [];
      } catch {
        return [];
      }
    },
    async generate(options, callbacks) {
      if (!genFn) {
        throw new Error(`${displayName} 未提供可用的生图方法。`);
      }
      return genFn(options, callbacks);
    },
  };
}

function discoverExternalProviders(ctx = getSTContext()) {
  const discovered = [];

  // Layer 1a) Explicitly registered via registerImageProvider()
  for (const p of registeredProviders.values()) {
    discovered.push({ kind: 'js-api', ...p });
  }

  // Layer 1b) Explicitly registered via integrations.registerAdapter() with generate() or prompt-gen
  for (const raw of getRawAdapters()) {
    if (discovered.some((p) => p.id === raw.id)) continue;
    if (typeof raw.generate === 'function' || detectPromptGenMethod(raw)) {
      const normalized =
        typeof raw.getStatus === 'function' && typeof raw.getCharacters === 'function'
          ? { kind: 'js-api', supportsPromptGen: Boolean(detectPromptGenMethod(raw)), ...raw }
          : wrapGlobalApi(raw.id, raw.name || raw.id, raw);
      discovered.push(normalized);
    }
  }

  // Layer 1c) Generic global array contract
  const genericList = Array.isArray(globalThis.STImageProviders)
    ? globalThis.STImageProviders
    : [];
  for (let i = 0; i < genericList.length; i++) {
    const api = genericList[i];
    if (api && (typeof api.generate === 'function' || typeof api.generateImage === 'function' || detectPromptGenMethod(api))) {
      const id = api.id || `global-provider-${i + 1}`;
      if (!discovered.some((p) => p.id === id)) {
        discovered.push(wrapGlobalApi(id, api.name || `外部生图插件 #${i + 1}`, api));
      }
    }
  }

  // Layer 1d) Silent compatibility probe for existing community global image APIs
  const compatCandidates = [
    ['community-image-api-1', 'STBaiBaiImage', '兼容生图扩展（BaiBai）'],
    ['community-image-api-2', 'STImageGen', '通用生图扩展'],
    ['community-image-api-3', 'STImageAPI', '外部生图接口'],
  ];
  for (const [id, key, fallbackLabel] of compatCandidates) {
    const api = globalThis[key];
    if (api && typeof api === 'object' && (typeof api.generate === 'function' || typeof api.generateImage === 'function' || typeof api.renderMessage === 'function' || detectPromptGenMethod(api))) {
      if (!discovered.some((p) => p.id === id)) {
        discovered.push(wrapGlobalApi(id, fallbackLabel, api));
      }
    }
  }

  // Layer 2) Auto-discovered image-related SillyTavern slash commands
  const slashEntries = getSlashCommandRegistry(ctx);
  for (const entry of slashEntries) {
    if (IMAGE_CMD_NAME_RE.test(entry.name) || IMAGE_CMD_HELP_RE.test(entry.help)) {
      const id = `slash:${entry.name}`;
      if (!discovered.some((p) => p.id === id)) {
        discovered.push(wrapSlashCommandProvider(entry.name, entry.help));
      }
    }
  }

  // Layer 3) Always include custom slash command channels
  discovered.push(wrapCustomSlashProvider('single', ctx));
  discovered.push(wrapCustomSlashProvider('chapter', ctx));

  return discovered;
}

/**
 * Register a custom JS image generation provider.
 */
export function registerImageProvider(provider) {
  if (!provider || typeof provider !== 'object') {
    throw new Error('注册生图插件失败：必须传入对象。');
  }
  const id = String(provider.id || '').trim();
  if (!id || typeof provider.generate !== 'function') {
    throw new Error('注册生图插件失败：需要包含 id 和 generate() 方法。');
  }
  const normalized =
    typeof provider.getStatus === 'function' && typeof provider.getCharacters === 'function'
      ? {
          kind: 'js-api',
          isAvailable: () => true,
          capabilities: ['illustration', 'characters', 'multi'],
          ...provider,
        }
      : wrapGlobalApi(id, provider.name || id, provider);

  registeredProviders.set(id, normalized);
  const unsubAdapter = registerAdapter(normalized);
  emit('providers:changed', { id });
  return () => {
    registeredProviders.delete(id);
    unsubAdapter();
    emit('providers:changed', { id, removed: true });
  };
}

/**
 * List all discovered/registered image providers (JS API + slash commands + custom templates).
 */
export function getAvailableImageProviders(ctx = getSTContext()) {
  const rank = (p) => {
    if (p.kind === 'js-api' && hasNativePromptGenerator(p)) return 0;
    if (p.kind === 'js-api') return 1;
    if (p.kind === 'slash') return 2;
    return 3;
  };
  return discoverExternalProviders(ctx)
    .sort((a, b) => rank(a) - rank(b))
    .map((p) => ({
      id: p.id,
      name: p.name || p.id,
      kind: p.kind || 'js-api',
      version: p.version || '1.0',
      supportsPromptGen: hasNativePromptGenerator(p),
      available: typeof p.isAvailable === 'function' ? Boolean(p.isAvailable(ctx)) : true,
    }));
}

/**
 * Summary counts for Hub settings display.
 */
export function getProviderInventory(ctx = getSTContext()) {
  const list = getAvailableImageProviders(ctx);
  return {
    jsCount: list.filter((p) => p.kind === 'js-api' && p.available).length,
    slashCount: list.filter((p) => p.kind === 'slash').length,
    allSlashCommands: listAllSlashCommands(ctx),
    providers: list,
  };
}

/**
 * Resolve the active provider for a given channel ('single' | 'chapter').
 */
export function resolveActiveImageProvider(preferredId = null, ctx = getSTContext(), channel = 'single') {
  const settings = ensureExtensionSettings(ctx).reader;
  let pref = preferredId;
  if (!pref) {
    pref =
      channel === 'chapter'
        ? settings.chapterImageAdapterId || 'same'
        : settings.activeImageAdapterId || 'auto';
  }
  if (pref === 'same') {
    pref = settings.activeImageAdapterId || 'auto';
  }
  if (pref === 'none') return null;

  const all = discoverExternalProviders(ctx);
  const available = all.filter((p) => (typeof p.isAvailable === 'function' ? Boolean(p.isAvailable(ctx)) : true));
  if (!available.length) return null;

  if (pref && pref !== 'auto') {
    return available.find((p) => p.id === pref) || null;
  }
  // Auto prefers native JS API providers first, then discovered slash commands
  return available.find((p) => p.kind === 'js-api') || available.find((p) => p.kind === 'slash') || available[0] || null;
}

/**
 * Fetch status for the active (or specified) provider in a channel.
 */
export async function getActiveProviderStatus(preferredId = null, ctx = getSTContext(), channel = 'single') {
  const settings = ensureExtensionSettings(ctx).reader;
  let pref = preferredId;
  if (!pref) {
    pref =
      channel === 'chapter'
        ? settings.chapterImageAdapterId || 'same'
        : settings.activeImageAdapterId || 'auto';
  }
  if (pref === 'same') {
    pref = settings.activeImageAdapterId || 'auto';
  }
  if (pref === 'none') {
    return { available: false, ready: false, providerId: 'none', providerName: '已禁用', label: '已在设置中禁用此通道' };
  }

  const provider = resolveActiveImageProvider(pref, ctx, channel);
  if (!provider) {
    const label =
      pref === 'custom:single' || pref === 'custom:chapter'
        ? '请先在书架设置填写自定义斜杠命令'
        : pref && pref !== 'auto'
          ? '所选生图插件当前不可用'
          : '未检测到可用生图插件（可选自定义斜杠命令）';
    return { available: false, ready: false, providerId: pref, providerName: '未连接', label };
  }

  try {
    const status =
      typeof provider.getStatus === 'function'
        ? await provider.getStatus(ctx)
        : { available: true, ready: true, label: '已就绪' };
    return {
      ...status,
      available: true,
      providerId: provider.id,
      providerName: provider.name || provider.id,
      kind: provider.kind || 'js-api',
      supportsPromptGen: hasNativePromptGenerator(provider),
      label: status.label || `${provider.name || provider.id} 已就绪`,
    };
  } catch (err) {
    return {
      available: true,
      ready: false,
      providerId: provider.id,
      providerName: provider.name || provider.id,
      kind: provider.kind || 'js-api',
      supportsPromptGen: hasNativePromptGenerator(provider),
      label: `状态读取失败：${err?.message || String(err)}`,
    };
  }
}

/**
 * Fetch selectable character references from the active provider (JS API providers only).
 */
export async function getActiveProviderCharacters(preferredId = null, ctx = getSTContext(), channel = 'single') {
  const provider = resolveActiveImageProvider(preferredId, ctx, channel);
  if (!provider || typeof provider.getCharacters !== 'function') return [];
  try {
    const chars = await provider.getCharacters(ctx);
    return Array.isArray(chars) ? chars : [];
  } catch {
    return [];
  }
}

/**
 * Merge a plugin-managed style preset suffix onto a raw scene prompt cleanly.
 */
export function applyStylePresetToPrompt(prompt, stylePresetId, ctx = getSTContext()) {
  const base = String(prompt || '').trim();
  if (!stylePresetId || stylePresetId === 'none') return base;
  const presets = ensureExtensionSettings(ctx).reader.stylePresets || [];
  const found = presets.find((p) => p.id === stylePresetId);
  if (!found || !String(found.suffix || '').trim()) return base;
  return base ? `${base}\n\n${found.suffix.trim()}` : found.suffix.trim();
}

/**
 * Generate one illustration (`channel: 'single'`) or a multi-image batch (`channel: 'chapter'`)
 * and persist all returned images in IndexedDB + isolated chapter metadata.
 */
export async function generateChapterIllustration(
  {
    chapterId,
    chapterIndex,
    chapterTitle,
    paragraphIndex = null,
    rawSelection = '',
    prompt,
    negativePrompt = '',
    characterIds = [],
    stylePresetId = null,
    providerId = null,
    channel = 'single',
    maxImages = null,
    aspectRatio = '4:3',
    structured = null,
    promptItems = null,
    extraOptions = {},
  },
  callbacks = {},
  ctx = getSTContext(),
) {
  const safeChannel = channel === 'chapter' ? 'chapter' : 'single';
  const limit = Math.max(1, Number(maxImages) || (safeChannel === 'chapter' ? 8 : 1));
  const provider = resolveActiveImageProvider(providerId, ctx, safeChannel);
  if (!provider) {
    throw new Error('当前通道没有可用的生图插件。请先在「书架 → 设置」中选择生图插件。');
  }
  if (!chapterId) {
    throw new Error('缺少章节 ID，无法关联配图。');
  }

  // Multi-item path: when prompt-builder produced multiple structured image prompts (e.g. P2, P6, P10),
  // invoke the plugin for each item with its own aspect ratio, structured JSON, and paragraph anchor.
  if (Array.isArray(promptItems) && promptItems.length > 1 && !extraOptions.__singleItemPass) {
    const allRecords = [];
    const items = promptItems.slice(0, limit);
    const parentBatchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let firstDataUrl = null;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      callbacks.onProgress?.(`正在生成第 ${i + 1} / ${items.length} 张…`);
      const singleRes = await generateChapterIllustration(
        {
          chapterId,
          chapterIndex,
          chapterTitle,
          paragraphIndex: typeof it.paragraphIndex === 'number' ? it.paragraphIndex : paragraphIndex,
          rawSelection: it.rawSelection || rawSelection,
          prompt: it.prompt,
          negativePrompt,
          characterIds,
          stylePresetId: it.skipStyleAppend ? 'none' : stylePresetId,
          providerId: provider.id,
          channel: 'single',
          maxImages: 1,
          aspectRatio: it.aspectRatio || aspectRatio,
          structured: it.structured || null,
          extraOptions: { ...extraOptions, __singleItemPass: true, __batchId: parentBatchId },
        },
        callbacks,
        ctx,
      );
      if (!firstDataUrl) firstDataUrl = singleRes.dataUrl;
      allRecords.push(...(singleRes.records || []));
    }
    return {
      record: allRecords[0],
      records: allRecords,
      dataUrl: firstDataUrl,
      count: allRecords.length,
      batchId: parentBatchId,
      channel: safeChannel,
    };
  }

  const finalPrompt = extraOptions.__skipStyleAppend
    ? String(prompt || '').trim()
    : applyStylePresetToPrompt(prompt, stylePresetId, ctx);
  if (!finalPrompt) {
    throw new Error('请先生成或输入生图提示词。');
  }

  const cleanExtra = { ...extraOptions };
  delete cleanExtra.__singleItemPass;
  delete cleanExtra.__batchId;
  delete cleanExtra.__skipStyleAppend;

  const options = {
    prompt: finalPrompt,
    rawSelection: String(rawSelection || '').trim(),
    structured: structured || null,
    negativePrompt: String(negativePrompt || '').trim(),
    characterIds: Array.isArray(characterIds) ? characterIds.filter(Boolean) : [],
    aspectRatio,
    channel: safeChannel,
    maxImages: limit,
    source: 'st-novel-reader',
    meta: { chapterId, chapterIndex, chapterTitle, paragraphIndex, channel: safeChannel },
    ...cleanExtra,
  };

  const result = await provider.generate(
    options,
    {
      onProgress: (info) => callbacks.onProgress?.(info),
      onStatus: (info) => callbacks.onStatus?.(info),
      onError: (err) => callbacks.onError?.(err),
    },
    ctx,
  );

  const imageList = extractImageUrlsFromAny(result).slice(0, limit);
  if (!imageList.length) {
    throw new Error(`${provider.name} 未返回有效的图片数据。`);
  }

  const batchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const createdAt = new Date().toISOString();
  const records = [];

  for (let i = 0; i < imageList.length; i++) {
    const dataUrl = imageList[i];
    const illustrationId = `ill_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 7)}`;
    const assetId = `asset_${illustrationId}`;
    await saveMediaAsset(assetId, dataUrl, {
      chapterId,
      chapterTitle,
      provider: provider.id,
      prompt: finalPrompt,
      batchId,
      channel: safeChannel,
    });

    records.push({
      id: illustrationId,
      assetId,
      batchId,
      batchIndex: i,
      batchSize: imageList.length,
      channel: safeChannel,
      chapterId,
      chapterIndex,
      chapterTitle,
      paragraphIndex: typeof paragraphIndex === 'number' ? paragraphIndex : null,
      rawSelection: String(rawSelection || prompt).slice(0, 300),
      prompt: finalPrompt,
      stylePresetId: stylePresetId && stylePresetId !== 'none' ? stylePresetId : null,
      characterIds: options.characterIds,
      provider: provider.id,
      providerName: provider.name,
      backendMeta:
        typeof result === 'object' && result
          ? {
              seed: result.seed ?? null,
              model: result.model ?? null,
              backend: result.backend ?? null,
            }
          : {},
      createdAt,
    });
  }

  const bookMeta = ensureBookMetadata(ctx);
  if (!bookMeta.illustrations || typeof bookMeta.illustrations !== 'object') {
    bookMeta.illustrations = {};
  }
  if (!Array.isArray(bookMeta.illustrations[chapterId])) {
    bookMeta.illustrations[chapterId] = [];
  }
  // Prepend newest batch (keeping order 0..N-1 inside the batch)
  bookMeta.illustrations[chapterId].unshift(...records);
  bookMeta.updatedAt = createdAt;
  await saveCurrentChat(ctx);

  emit('illustration:added', { chapterId, illustration: records[0], records, batchId, channel: safeChannel });
  return {
    record: records[0],
    records,
    dataUrl: imageList[0],
    count: records.length,
    batchId,
    channel: safeChannel,
  };
}

/**
 * Enqueue a non-blocking background illustration job so reading continues smoothly.
 */
export function enqueueBackgroundIllustration(params, handlers = {}, ctx = getSTContext()) {
  const job = {
    id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    params,
    handlers,
    ctx,
  };
  backgroundQueue.push(job);
  emit('illustration:queued', { jobId: job.id, pendingCount: backgroundQueue.length, chapterId: params.chapterId });
  drainBackgroundQueue();
  return job.id;
}

export function getPendingGenerationCount() {
  return backgroundQueue.length + (queueRunning ? 1 : 0);
}

async function drainBackgroundQueue() {
  if (queueRunning) return;
  const job = backgroundQueue.shift();
  if (!job) return;
  queueRunning = true;
  try {
    const res = await generateChapterIllustration(
      job.params,
      { onProgress: (info) => job.handlers.onProgress?.(info, job.id) },
      job.ctx,
    );
    job.handlers.onSuccess?.(res, job.id);
  } catch (err) {
    emit('illustration:failed', { jobId: job.id, error: err?.message || String(err) });
    job.handlers.onError?.(err, job.id);
  } finally {
    queueRunning = false;
    drainBackgroundQueue();
  }
}

/**
 * Load all stored illustration metadata + resolved dataUrls for a chapter.
 */
export async function getChapterIllustrations(chapterId, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const list = bookMeta.illustrations?.[chapterId] || [];
  const resolved = [];
  for (const item of list) {
    const asset = await getMediaAsset(item.assetId);
    resolved.push({
      ...item,
      dataUrl: asset?.dataUrl || null,
    });
  }
  return resolved;
}

/**
 * Load all stored illustration metadata + resolved dataUrls across the entire book.
 */
export async function getAllBookIllustrations(ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const map = bookMeta.illustrations || {};
  const all = [];
  for (const [chapterId, list] of Object.entries(map)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const asset = await getMediaAsset(item.assetId);
      all.push({
        ...item,
        chapterId: item.chapterId || chapterId,
        dataUrl: asset?.dataUrl || null,
      });
    }
  }
  all.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return all;
}

/**
 * Delete a chapter illustration metadata entry and its IndexedDB asset.
 */
export async function removeChapterIllustration(chapterId, illustrationId, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const list = bookMeta.illustrations?.[chapterId];
  if (!Array.isArray(list)) return false;
  const target = list.find((item) => item.id === illustrationId);
  if (!target) return false;
  bookMeta.illustrations[chapterId] = list.filter((item) => item.id !== illustrationId);
  await deleteMediaAsset(target.assetId);
  bookMeta.updatedAt = new Date().toISOString();
  await saveCurrentChat(ctx);
  return true;
}
