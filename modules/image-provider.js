/**
 * st-novel-reader: st-chatu8 (damoshen123/st-chatu8) Event-Driven Integration
 *
 * Drives st-chatu8 natively via SillyTavern `eventSource` without modifying a
 * single line of st-chatu8's source code:
 *  - Read preset / jailbreak / triggers:
 *      `ch-llm-image-gen-get-prompt-request` -> `ch-llm-image-gen-get-prompt-response`
 *  - Generate tags using st-chatu8's own LLM channel (with queue & retries):
 *      `ch-llm-image-gen-request` -> `ch-llm-image-gen-response`
 *  - Modify existing tags using st-chatu8's tag-modify channel:
 *      `ch-llm-tag-modify-get-prompt-request` -> `ch-llm-tag-modify-get-prompt-response`
 *      `ch-llm-tag-modify-request` -> `ch-llm-tag-modify-response`
 *  - Render image using whichever backend is active in st-chatu8
 *    (NovelAI incl. V5/4.5, ComfyUI, SD, Banana, RunningHub):
 *      `generate-image-request` -> `generate-image-response`
 *  - Native task cancellation:
 *      `st_chatu8_cancel_llm_request_by_id`, `st_chatu8_cancel_task`,
 *      `st_chatu8_cancel_novelai_task`, `st_chatu8_cancel_comfyui_task`,
 *      `st_chatu8_cancel_banana_task`, `st_chatu8_cancel_runninghub_task`
 *
 * Also supports explicitly registered JS providers via `registerImageProvider()`
 * and optional manual custom slash command fallback (`custom:single` / `custom:chapter`).
 *
 * Original novel prose (`message.mes`) is NEVER altered destructively.
 */

import {
  formatInlineIllustrationBlock,
  insertInlineIllustrationIntoMessage,
  removeInlineIllustrationFromMessage,
} from './chapter-parser.js';
import { emit, registerAdapter } from './integrations.js';
import { logDebug, logError, logInfo, logWarn } from './logger.js';
import {
  EXTRA_KEY,
  deleteMediaAsset,
  ensureBookMetadata,
  ensureExtensionSettings,
  getEventTypes,
  getExtensionSettingsRoot,
  getMediaAsset,
  getSTContext,
  saveCurrentChat,
  saveMediaAsset,
} from './storage.js';

export const CHATU8_EXTENSION_KEY = 'st-chatu8';
export const CHATU8_PROVIDER_ID = 'st-chatu8';

export const CHATU8_EVENTS = {
  GENERATE_IMAGE_REQUEST: 'generate-image-request',
  GENERATE_IMAGE_RESPONSE: 'generate-image-response',
  LLM_IMAGE_GEN_GET_PROMPT_REQUEST: 'ch-llm-image-gen-get-prompt-request',
  LLM_IMAGE_GEN_GET_PROMPT_RESPONSE: 'ch-llm-image-gen-get-prompt-response',
  LLM_IMAGE_GEN_REQUEST: 'ch-llm-image-gen-request',
  LLM_IMAGE_GEN_RESPONSE: 'ch-llm-image-gen-response',
  LLM_TAG_MODIFY_GET_PROMPT_REQUEST: 'ch-llm-tag-modify-get-prompt-request',
  LLM_TAG_MODIFY_GET_PROMPT_RESPONSE: 'ch-llm-tag-modify-get-prompt-response',
  LLM_TAG_MODIFY_REQUEST: 'ch-llm-tag-modify-request',
  LLM_TAG_MODIFY_RESPONSE: 'ch-llm-tag-modify-response',
  CANCEL_LLM_BY_ID: 'st_chatu8_cancel_llm_request_by_id',
  CANCEL_TASK: 'st_chatu8_cancel_task',
  CANCEL_NOVELAI: 'st_chatu8_cancel_novelai_task',
  CANCEL_COMFYUI: 'st_chatu8_cancel_comfyui_task',
  CANCEL_BANANA: 'st_chatu8_cancel_banana_task',
  CANCEL_RUNNINGHUB: 'st_chatu8_cancel_runninghub_task',
};

const BACKEND_LABELS = {
  novelai: 'NovelAI',
  comfyui: 'ComfyUI',
  sd: 'SD WebUI',
  banana: 'Banana',
  runninghub: 'RunningHub',
};

const registeredProviders = new Map();
const backgroundQueue = [];
const activeDedupKeys = new Set();
let queueRunning = false;
let queuePausedUntil = 0;
let queueResumeTimer = null;
let chatu8ListenerBound = false;

function makeRequestId(prefix = 'stnr') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/* -------------------------------------------------------------------------- */
/* st-chatu8 Detection & Event Helpers                                        */
/* -------------------------------------------------------------------------- */

export function getChatu8EventSource(ctx = getSTContext()) {
  const es = ctx?.eventSource || globalThis.eventSource || null;
  if (!es || typeof es.on !== 'function' || typeof es.emit !== 'function') return null;
  return es;
}

export function getChatu8Settings(ctx = getSTContext()) {
  const root = getExtensionSettingsRoot(ctx);
  if (!root) return null;
  const s = root[CHATU8_EXTENSION_KEY];
  return s && typeof s === 'object' ? s : null;
}

export function isChatu8Installed(ctx = getSTContext()) {
  return Boolean(getChatu8Settings(ctx));
}

export function isChatu8Enabled(ctx = getSTContext()) {
  const s = getChatu8Settings(ctx);
  if (!s) return false;
  return s.scriptEnabled === true || s.scriptEnabled === 'true';
}

export function getChatu8ActiveBackend(ctx = getSTContext()) {
  const s = getChatu8Settings(ctx);
  const mode = String(s?.mode || '').trim().toLowerCase();
  return mode || 'unknown';
}

export function getChatu8TagDelimiters(ctx = getSTContext()) {
  const reader = ensureExtensionSettings(ctx).reader;
  const s = getChatu8Settings(ctx);
  const startTag = String(reader.chatu8StartTag || s?.startTag || 'image###').trim() || 'image###';
  const endTag = String(reader.chatu8EndTag || s?.endTag || '###').trim() || '###';
  return { startTag, endTag };
}

export function getChatu8PresetSummary(ctx = getSTContext()) {
  const s = getChatu8Settings(ctx);
  if (!s) return '';
  const typeCfg = s.llm_request_type_configs?.image_gen || s.llm_request_type_configs?.IMAGE_GEN || null;
  const profileName = String(typeCfg?.context_profile || '').trim();
  const apiName = String(typeCfg?.api_profile || '').trim();
  const parts = [];
  if (profileName) parts.push(`预设: ${profileName}`);
  if (apiName) parts.push(`渠道: ${apiName}`);
  return parts.join(' · ');
}

export function initChatu8Listener() {
  if (chatu8ListenerBound) return;
  const ctx = getSTContext();
  const es = getChatu8EventSource(ctx);
  if (!es) return;
  chatu8ListenerBound = true;

  const events = getEventTypes(ctx);
  const notify = () => emit('providers:changed', { id: CHATU8_PROVIDER_ID, notice: { type: 'settings' } });
  if (events.APP_READY) es.on(events.APP_READY, notify);
  if (events.SETTINGS_UPDATED) es.on(events.SETTINGS_UPDATED, notify);

  if (isChatu8Installed(ctx)) {
    const enabled = isChatu8Enabled(ctx);
    const mode = getChatu8ActiveBackend(ctx);
    logInfo('st-chatu8', `已检测到 st-chatu8（${enabled ? `已启用 · 后端 ${BACKEND_LABELS[mode] || mode}` : '未开启 scriptEnabled'}）`);
  }
}

function removeEventListenerSafe(es, eventName, handler) {
  if (!es) return;
  if (typeof es.removeListener === 'function') {
    es.removeListener(eventName, handler);
  } else if (typeof es.off === 'function') {
    es.off(eventName, handler);
  }
}

function emitCancelImageTask(es, taskId, backend) {
  if (!es || !taskId) return;
  try {
    es.emit(CHATU8_EVENTS.CANCEL_TASK, { taskId });
    if (backend === 'novelai') es.emit(CHATU8_EVENTS.CANCEL_NOVELAI, { taskId });
    else if (backend === 'comfyui') es.emit(CHATU8_EVENTS.CANCEL_COMFYUI, { taskId });
    else if (backend === 'banana') es.emit(CHATU8_EVENTS.CANCEL_BANANA, { taskId });
    else if (backend === 'runninghub') es.emit(CHATU8_EVENTS.CANCEL_RUNNINGHUB, { taskId });
  } catch {
    // Non-fatal
  }
}

function awaitChatu8Event({
  requestEvent,
  responseEvent,
  payload,
  timeoutMs = 120000,
  signal = null,
  onAbort = null,
  timeoutLabel = 'st-chatu8 请求超时',
  ctx = getSTContext(),
}) {
  const es = getChatu8EventSource(ctx);
  if (!es) {
    return Promise.reject(Object.assign(new Error('当前不在 SillyTavern 环境中，无法通信。'), { code: 'not_configured' }));
  }
  if (!isChatu8Installed(ctx)) {
    return Promise.reject(Object.assign(new Error('未检测到 st-chatu8 插件，请先安装 damoshen123/st-chatu8。'), { code: 'not_configured' }));
  }
  if (!isChatu8Enabled(ctx)) {
    return Promise.reject(Object.assign(new Error('请先在 SillyTavern 中开启 st-chatu8 总开关（scriptEnabled）。'), { code: 'not_configured' }));
  }
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('已取消'), { code: 'aborted' }));
  }

  const requestId = payload?.id || makeRequestId('chatu8');
  const fullPayload = { ...payload, id: requestId };

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      removeEventListenerSafe(es, responseEvent, onResponse);
      if (signal) signal.removeEventListener('abort', handleAbort);
    };

    const handleAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        onAbort?.(es, requestId);
      } catch {
        // ignore
      }
      reject(Object.assign(new Error('已取消'), { code: 'aborted' }));
    };

    const onResponse = (data) => {
      if (!data || data.id !== requestId || settled) return;
      settled = true;
      cleanup();
      resolve(data);
    };

    es.on(responseEvent, onResponse);
    if (signal) signal.addEventListener('abort', handleAbort, { once: true });

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        onAbort?.(es, requestId, 'timeout');
      } catch {
        // ignore
      }
      reject(Object.assign(new Error(timeoutLabel), { code: 'timeout' }));
    }, timeoutMs);

    try {
      es.emit(requestEvent, fullPayload);
    } catch (err) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(Object.assign(new Error(`发送事件 ${requestEvent} 失败：${err?.message || String(err)}`), { code: 'backend_error' }));
      }
    }
  });
}

/* -------------------------------------------------------------------------- */
/* st-chatu8 Prompt / LLM Event Wrappers                                      */
/* -------------------------------------------------------------------------- */

export async function fetchChatu8ImageGenPrompt({ timeoutMs = 10000, signal = null } = {}, ctx = getSTContext()) {
  const data = await awaitChatu8Event({
    requestEvent: CHATU8_EVENTS.LLM_IMAGE_GEN_GET_PROMPT_REQUEST,
    responseEvent: CHATU8_EVENTS.LLM_IMAGE_GEN_GET_PROMPT_RESPONSE,
    payload: { id: makeRequestId('chatu8_gp') },
    timeoutMs,
    signal,
    timeoutLabel: '读取 st-chatu8 预设超时（请确认已启用 st-chatu8）',
    ctx,
  });
  return data?.prompt ?? [];
}

export async function runChatu8LLMImageGen(promptMessagesOrText, { timeoutMs = 300000, signal = null } = {}, ctx = getSTContext()) {
  const requestId = makeRequestId('chatu8_llm');
  const data = await awaitChatu8Event({
    requestEvent: CHATU8_EVENTS.LLM_IMAGE_GEN_REQUEST,
    responseEvent: CHATU8_EVENTS.LLM_IMAGE_GEN_RESPONSE,
    payload: { id: requestId, prompt: promptMessagesOrText },
    timeoutMs,
    signal,
    timeoutLabel: 'st-chatu8 LLM 生词超时',
    onAbort: (es, id, reason = 'user') => {
      es.emit(CHATU8_EVENTS.CANCEL_LLM_BY_ID, { id, reason });
    },
    ctx,
  });
  if (!data?.success) {
    if (data?.error?.name === 'AbortError') {
      throw Object.assign(new Error(data.error.message || '已取消生成 tag'), { code: 'aborted' });
    }
    const msg = data?.error?.message || data?.result || 'st-chatu8 LLM 生成 tag 失败';
    throw Object.assign(new Error(String(msg)), { code: 'backend_error' });
  }
  return { result: String(data.result || ''), testMode: Boolean(data.testMode) };
}

export async function fetchChatu8TagModifyPrompt({ timeoutMs = 10000, signal = null } = {}, ctx = getSTContext()) {
  const data = await awaitChatu8Event({
    requestEvent: CHATU8_EVENTS.LLM_TAG_MODIFY_GET_PROMPT_REQUEST,
    responseEvent: CHATU8_EVENTS.LLM_TAG_MODIFY_GET_PROMPT_RESPONSE,
    payload: { id: makeRequestId('chatu8_mp') },
    timeoutMs,
    signal,
    timeoutLabel: '读取 st-chatu8 改词预设超时',
    ctx,
  });
  return data?.prompt ?? [];
}

export async function runChatu8TagModify(promptMessagesOrText, { timeoutMs = 300000, signal = null } = {}, ctx = getSTContext()) {
  const requestId = makeRequestId('chatu8_mod');
  const data = await awaitChatu8Event({
    requestEvent: CHATU8_EVENTS.LLM_TAG_MODIFY_REQUEST,
    responseEvent: CHATU8_EVENTS.LLM_TAG_MODIFY_RESPONSE,
    payload: { id: requestId, prompt: promptMessagesOrText },
    timeoutMs,
    signal,
    timeoutLabel: 'st-chatu8 改词超时',
    onAbort: (es, id, reason = 'user') => {
      es.emit(CHATU8_EVENTS.CANCEL_LLM_BY_ID, { id, reason });
    },
    ctx,
  });
  if (!data?.success) {
    if (data?.error?.name === 'AbortError') {
      throw Object.assign(new Error(data.error.message || '已取消改词'), { code: 'aborted' });
    }
    const msg = data?.error?.message || data?.result || 'st-chatu8 改词失败';
    throw Object.assign(new Error(String(msg)), { code: 'backend_error' });
  }
  return { result: String(data.result || ''), testMode: Boolean(data.testMode) };
}

/* -------------------------------------------------------------------------- */
/* st-chatu8 Image Adapter                                                    */
/* -------------------------------------------------------------------------- */

function sizeToDimensions(size) {
  if (size === 'portrait') return { width: 832, height: 1216 };
  if (size === 'landscape') return { width: 1216, height: 832 };
  return {};
}

function createChatu8Adapter() {
  return {
    id: CHATU8_PROVIDER_ID,
    name: 'st-chatu8（智绘姬）',
    kind: 'st-chatu8',
    version: 'event-bus',
    isChatu8: true,
    isAvailable: (ctx = getSTContext()) => isChatu8Installed(ctx) && isChatu8Enabled(ctx),
    async getStatus(ctx = getSTContext()) {
      if (!isChatu8Installed(ctx)) {
        return {
          available: false,
          ready: false,
          configured: false,
          backend: null,
          label: '未检测到 st-chatu8（请先安装 damoshen123/st-chatu8）',
        };
      }
      const enabled = isChatu8Enabled(ctx);
      const backend = getChatu8ActiveBackend(ctx);
      const backendLabel = BACKEND_LABELS[backend] || backend;
      const presetHint = getChatu8PresetSummary(ctx);
      if (!enabled) {
        return {
          available: false,
          ready: false,
          configured: false,
          backend,
          label: `检测到 st-chatu8（后端：${backendLabel}），但总开关未开启（请在插件内开启 scriptEnabled）`,
        };
      }
      return {
        available: true,
        ready: true,
        configured: true,
        backend,
        label: `已连接 st-chatu8 · 后端 ${backendLabel}${presetHint ? ` · ${presetHint}` : ''}`,
      };
    },
    async generate(request, options = {}, ctx = getSTContext()) {
      const prompt = String(request.prompt || '').trim();
      if (!prompt) {
        throw Object.assign(new Error('生图提示词不能为空。'), { code: 'invalid_args' });
      }
      const backend = getChatu8ActiveBackend(ctx);
      const requestId = makeRequestId('chatu8_img');
      const payload = { id: requestId, prompt };

      if (request.negative && String(request.negative).trim()) {
        payload.negative_prompt = String(request.negative).trim();
      }
      if (request.change && String(request.change).trim()) {
        payload.change = String(request.change).trim();
      }
      // Only override dimensions when user explicitly locked portrait/landscape
      if (request.lockDimensions && (request.size === 'portrait' || request.size === 'landscape')) {
        Object.assign(payload, sizeToDimensions(request.size));
      }

      logInfo('st-chatu8', `发送 generate-image-request (${BACKEND_LABELS[backend] || backend})`, {
        id: requestId,
        width: payload.width || 'default',
        height: payload.height || 'default',
      });
      options.onProgress?.(`st-chatu8（${BACKEND_LABELS[backend] || backend}）正在出图…`, { phase: 'generating' });

      const data = await awaitChatu8Event({
        requestEvent: CHATU8_EVENTS.GENERATE_IMAGE_REQUEST,
        responseEvent: CHATU8_EVENTS.GENERATE_IMAGE_RESPONSE,
        payload,
        timeoutMs: 240000,
        signal: options.signal,
        timeoutLabel: 'st-chatu8 出图超时',
        onAbort: (es, id) => emitCancelImageTask(es, id, backend),
        ctx,
      });

      if (!data?.success) {
        if (data?.cancelled) {
          throw Object.assign(new Error(data.error || '已取消生图'), { code: 'aborted' });
        }
        const rawErr = String(data?.error || 'st-chatu8 出图失败');
        const isRateLimit = /429|rate[\s_-]?limit|限流|too many requests/i.test(rawErr);
        throw Object.assign(new Error(rawErr), { code: isRateLimit ? 'rate_limited' : 'backend_error' });
      }

      const imageData = data.imageData;
      if (!imageData) {
        throw Object.assign(new Error('st-chatu8 返回成功但未包含 imageData。'), { code: 'backend_error' });
      }

      logInfo('st-chatu8', '出图完成', {
        id: requestId,
        backend,
        isVideo: Boolean(data.isVideo),
        format: data.format || 'image',
      });

      return {
        imageData,
        prompt: data.prompt || prompt,
        change: data.change || '',
        isVideo: Boolean(data.isVideo),
        format: data.format || 'image',
        backend,
      };
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Optional Custom Slash Command Fallback (Advanced Only)                     */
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
    if (str.startsWith('[') || str.startsWith('{')) {
      try {
        walk(JSON.parse(str));
        if (found.length) return;
      } catch {
        // Fall through
      }
    }
    for (const m of str.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)) {
      if (isLikelyImageUrl(m[1]) || /^https?:\/\//i.test(m[1])) push(m[1]);
    }
    for (const m of str.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) {
      if (isLikelyImageUrl(m[1]) || /^https?:\/\//i.test(m[1])) push(m[1]);
    }
    for (const m of str.matchAll(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g)) {
      push(m[0]);
    }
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
      for (const k of ['images', 'urls', 'dataUrls', 'results', 'outputs', 'media']) {
        if (Array.isArray(val[k])) walk(val[k], depth + 1);
      }
      for (const k of ['dataUrl', 'imageData', 'image', 'url', 'src', 'img', 'pipe']) {
        if (val[k]) walk(val[k], depth + 1);
      }
      if (val.result && typeof val.result === 'object') walk(val.result, depth + 1);
    }
  };

  walk(input);
  return found;
}

export function listAllSlashCommands(ctx = getSTContext()) {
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
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => ({
      name: c.name,
      help: c.help.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 80),
    }));
}

function buildSlashCommandText(template, prompt) {
  const tpl = String(template || '').trim();
  if (!tpl) {
    throw new Error('请先在「设置 → 高级」填写自定义斜杠命令模板（例如：/sd {{prompt}}）。');
  }
  const normalized = tpl.startsWith('/') ? tpl : `/${tpl}`;
  const cleanPrompt = String(prompt || '').replace(/\r?\n/g, ' ').trim();
  if (normalized.includes('{{prompt}}')) return normalized.replaceAll('{{prompt}}', cleanPrompt);
  return `${normalized} ${cleanPrompt}`.trim();
}

async function runCustomSlashCommand(template, prompt, ctx = getSTContext()) {
  if (!ctx) throw new Error('当前不在 SillyTavern 环境中，无法执行斜杠命令。');
  const cmdText = buildSlashCommandText(template, prompt);
  logInfo('斜杠兜底', `执行自定义命令: ${cmdText.split(/\s+/)[0]}`);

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
  const urls = extractImageUrlsFromAny(execResult?.pipe ?? execResult);
  if (!urls.length) {
    throw new Error(`命令 ${cmdText.split(/\s+/)[0]} 已执行，但未返回有效图片地址。`);
  }
  return { images: urls, backend: 'custom-slash' };
}

function createCustomSlashAdapter(channel) {
  const isChapter = channel === 'chapter';
  const id = isChapter ? 'custom:chapter' : 'custom:single';
  return {
    id,
    name: isChapter ? '自定义整章斜杠命令（兜底）' : '自定义单图斜杠命令（兜底）',
    kind: 'custom-slash',
    version: 'custom',
    isChatu8: false,
    isAvailable: (ctx = getSTContext()) => {
      const s = ensureExtensionSettings(ctx).reader;
      const tpl = isChapter ? s.customChapterCommand : s.customSingleCommand;
      return Boolean(String(tpl || '').trim());
    },
    async getStatus(ctx = getSTContext()) {
      const s = ensureExtensionSettings(ctx).reader;
      const tpl = String((isChapter ? s.customChapterCommand : s.customSingleCommand) || '').trim();
      return tpl
        ? { available: true, ready: true, configured: true, backend: 'custom-slash', label: `自定义命令兜底：${tpl}` }
        : { available: false, ready: false, configured: false, backend: 'custom-slash', label: '未填写自定义斜杠命令模板' };
    },
    async generate(request, _options = {}, ctx = getSTContext()) {
      const s = ensureExtensionSettings(ctx).reader;
      const tpl = isChapter ? s.customChapterCommand : s.customSingleCommand;
      return runCustomSlashCommand(tpl, request.prompt, ctx);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Provider Registry                                                          */
/* -------------------------------------------------------------------------- */

function collectProviders() {
  const list = [createChatu8Adapter()];
  for (const p of registeredProviders.values()) {
    list.push({ kind: 'js-api', isChatu8: false, ...p });
  }
  list.push(createCustomSlashAdapter('single'));
  list.push(createCustomSlashAdapter('chapter'));
  return list;
}

export function registerImageProvider(provider) {
  if (!provider || typeof provider !== 'object') {
    throw new Error('注册生图插件失败：必须传入对象。');
  }
  const id = String(provider.id || '').trim();
  if (!id || typeof provider.generate !== 'function') {
    throw new Error('注册生图插件失败：需要包含 id 和 generate() 方法。');
  }
  registeredProviders.set(id, provider);
  const unsub = registerAdapter(provider);
  emit('providers:changed', { id });
  return () => {
    registeredProviders.delete(id);
    unsub();
    emit('providers:changed', { id, removed: true });
  };
}

export function getAvailableImageProviders(ctx = getSTContext()) {
  return collectProviders().map((p) => ({
    id: p.id,
    name: p.name || p.id,
    kind: p.kind || 'js-api',
    version: p.version || '1.0',
    isChatu8: Boolean(p.isChatu8),
    available: typeof p.isAvailable === 'function' ? Boolean(p.isAvailable(ctx)) : true,
  }));
}

export function getProviderInventory(ctx = getSTContext()) {
  const providers = getAvailableImageProviders(ctx);
  return {
    chatu8Installed: isChatu8Installed(ctx),
    chatu8Enabled: isChatu8Enabled(ctx),
    chatu8Backend: getChatu8ActiveBackend(ctx),
    registeredCount: registeredProviders.size,
    allSlashCommands: listAllSlashCommands(ctx),
    providers,
  };
}

export function resolveActiveImageProvider(preferredId = null, ctx = getSTContext(), channel = 'single') {
  const settings = ensureExtensionSettings(ctx).reader;
  let pref = preferredId;
  if (!pref) {
    pref = channel === 'chapter' ? settings.chapterImageAdapterId || 'same' : settings.activeImageAdapterId || 'auto';
  }
  if (pref === 'same') pref = settings.activeImageAdapterId || 'auto';
  if (pref === 'none') return null;

  const all = collectProviders();
  if (pref && pref !== 'auto') {
    const picked = all.find((p) => p.id === pref);
    if (picked) {
      if (typeof picked.isAvailable === 'function' && !picked.isAvailable(ctx)) return null;
      return picked;
    }
    if (pref === 'custom:single' || pref === 'custom:chapter') return null;
    logWarn('生图通道', `旧的通道 ID "${pref}" 已失效，自动切回 auto（st-chatu8）`);
  }

  const usable = all.filter((p) => p.kind !== 'custom-slash' && (typeof p.isAvailable !== 'function' || p.isAvailable(ctx)));
  return usable.find((p) => p.id === CHATU8_PROVIDER_ID) || usable[0] || null;
}

export async function getActiveProviderStatus(preferredId = null, ctx = getSTContext(), channel = 'single') {
  const settings = ensureExtensionSettings(ctx).reader;
  let pref = preferredId;
  if (!pref) {
    pref = channel === 'chapter' ? settings.chapterImageAdapterId || 'same' : settings.activeImageAdapterId || 'auto';
  }
  if (pref === 'same') pref = settings.activeImageAdapterId || 'auto';
  if (pref === 'none') {
    return { available: false, ready: false, configured: false, providerId: 'none', providerName: '已禁用', label: '已在设置中禁用此通道' };
  }

  const provider = resolveActiveImageProvider(pref, ctx, channel);
  if (!provider) {
    if (pref === 'custom:single' || pref === 'custom:chapter') {
      return {
        available: false,
        ready: false,
        configured: false,
        backend: null,
        providerId: pref,
        providerName: '未配置',
        label: '请先在「设置 → 高级」填写自定义斜杠命令模板',
      };
    }
    // Always report live st-chatu8 diagnostic status if installed-but-disabled or missing
    const chatu8Status = await createChatu8Adapter().getStatus(ctx);
    return {
      ...chatu8Status,
      providerId: pref,
      providerName: 'st-chatu8',
      kind: 'st-chatu8',
      isChatu8: true,
    };
  }

  const status = typeof provider.getStatus === 'function'
    ? await provider.getStatus(ctx)
    : { available: true, ready: true, configured: true, label: '已就绪' };
  return {
    ...status,
    available: Boolean(status.available),
    ready: Boolean(status.ready),
    configured: Boolean(status.configured ?? status.ready),
    providerId: provider.id,
    providerName: provider.name || provider.id,
    kind: provider.kind || 'js-api',
    isChatu8: Boolean(provider.isChatu8),
  };
}

export function applyStylePresetToPrompt(prompt, stylePresetId, ctx = getSTContext()) {
  const base = String(prompt || '').trim();
  if (!stylePresetId || stylePresetId === 'none') return base;
  const presets = ensureExtensionSettings(ctx).reader.stylePresets || [];
  const found = presets.find((p) => p.id === stylePresetId);
  if (!found || !String(found.suffix || '').trim()) return base;
  return base ? `${base}, ${found.suffix.trim()}` : found.suffix.trim();
}

/* -------------------------------------------------------------------------- */
/* Generation, History Versioning & Persistence                               */
/* -------------------------------------------------------------------------- */

function buildProviderPayload({ prompt, negativePrompt, size, channel, maxImages, reader }) {
  const lockedSize = reader.promptOrientationLock;
  const effectiveSize =
    lockedSize === 'portrait' || lockedSize === 'landscape'
      ? lockedSize
      : size === 'landscape'
        ? 'landscape'
        : size === 'portrait'
          ? 'portrait'
          : null;
  const lockDimensions = lockedSize === 'portrait' || lockedSize === 'landscape';
  return {
    prompt: String(prompt || '').trim(),
    negative: String(negativePrompt || '').trim(),
    size: effectiveSize,
    lockDimensions,
    channel,
    maxImages,
  };
}

function syncInlineBlockToChat(ctx, chapterId, messageIndexHint, record, rawUrl, reader) {
  if (reader.writeImagesToChatMessage === false) return 0;
  const mIdx = findChapterMessageIndex(ctx, chapterId, messageIndexHint);
  const msg = mIdx >= 0 ? ctx.chat[mIdx] : null;
  if (!msg || typeof msg.mes !== 'string') {
    logWarn('原文写入', `未在当前聊天中找到章节 ${chapterId} 对应的消息，已仅保存在阅读器元数据中`);
    return 0;
  }
  const format = reader.chatMessageImageFormat === 'chatu8_tag' ? 'chatu8_tag' : 'markdown';
  const persistedUrl = isNonBase64Url(rawUrl) ? rawUrl : '';
  if (format === 'markdown' && !persistedUrl) {
    logWarn('原文写入', '返回的图片为 base64 无文件路径，为防止撑爆聊天记录，仅保存于阅读器图库');
    return 0;
  }
  const { startTag, endTag } = getChatu8TagDelimiters(ctx);
  const block = formatInlineIllustrationBlock(record, persistedUrl, format, { startTag, endTag });
  if (!block) return 0;
  const stripped = removeInlineIllustrationFromMessage(msg.mes, record.id);
  const nextMes = insertInlineIllustrationIntoMessage(stripped.text, record.paragraphIndex, block, { id: record.id });
  if (nextMes !== msg.mes) {
    msg.mes = nextMes;
    refreshChatMessageDom(ctx, mIdx, msg);
    return 1;
  }
  return 0;
}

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
    size = null,
    promptItems = null,
    triggerSource = 'manual',
    extraOptions = {},
  },
  callbacks = {},
  ctx = getSTContext(),
) {
  const safeChannel = channel === 'chapter' ? 'chapter' : 'single';
  const limit = Math.max(1, Number(maxImages) || (safeChannel === 'chapter' ? 8 : 1));
  const reader = ensureExtensionSettings(ctx).reader;
  const provider = resolveActiveImageProvider(providerId, ctx, safeChannel);
  if (!provider) {
    throw Object.assign(
      new Error('当前通道没有可用的生图接口。请确认 st-chatu8 已安装并开启总开关（scriptEnabled），或在「高级」配置自定义斜杠命令。'),
      { code: 'not_configured' },
    );
  }
  if (!chapterId) throw new Error('缺少章节 ID，无法关联配图。');

  const status = typeof provider.getStatus === 'function' ? await provider.getStatus(ctx) : null;
  if (status && !status.configured) {
    throw Object.assign(new Error(status.label || 'st-chatu8 未启用。'), { code: 'not_configured' });
  }

  // Multi-item sequential execution
  if (Array.isArray(promptItems) && promptItems.length > 1 && !extraOptions.__singleItemPass) {
    const allRecords = [];
    const items = promptItems.slice(0, limit);
    const parentBatchId = `batch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    let firstDataUrl = null;
    for (let i = 0; i < items.length; i++) {
      if (callbacks.signal?.aborted) {
        throw Object.assign(new Error('已取消生图'), { code: 'aborted' });
      }
      const it = items[i];
      callbacks.onProgress?.(`正在生成第 ${i + 1} / ${items.length} 张…`, { phase: 'generating', index: i + 1, total: items.length });
      const singleRes = await generateChapterIllustration(
        {
          chapterId,
          chapterIndex,
          chapterTitle,
          paragraphIndex: typeof it.paragraphIndex === 'number' ? it.paragraphIndex : paragraphIndex,
          rawSelection: it.rawSelection || rawSelection,
          prompt: it.tag || it.prompt,
          negativePrompt: it.negative || negativePrompt,
          characterIds,
          stylePresetId,
          providerId: provider.id,
          channel: 'single',
          maxImages: 1,
          size: it.size || size,
          triggerSource,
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

  const finalPrompt = applyStylePresetToPrompt(prompt, stylePresetId, ctx);
  if (!finalPrompt) {
    throw Object.assign(new Error('请先生成或输入生图提示词。'), { code: 'invalid_args' });
  }

  const requestPayload = buildProviderPayload({
    prompt: finalPrompt,
    negativePrompt,
    size,
    channel: safeChannel,
    maxImages: limit,
    reader,
  });

  const rawResult = await provider.generate(
    requestPayload,
    {
      signal: callbacks.signal,
      onProgress: (text, rawPhase) => callbacks.onProgress?.(text, rawPhase),
    },
    ctx,
  );

  const imageList = provider.isChatu8
    ? (rawResult?.imageData ? [rawResult.imageData] : [])
    : extractImageUrlsFromAny(rawResult).slice(0, limit);

  if (!imageList.length) {
    const keys = rawResult && typeof rawResult === 'object' ? Object.keys(rawResult).join(', ') : typeof rawResult;
    const msg = `${provider.name} 未返回有效的图片数据（返回字段：${keys || '空'}）。`;
    logError('st-chatu8', msg);
    throw new Error(msg);
  }

  const batchId = extraOptions.__batchId || `batch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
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

    const versionEntry = {
      assetId,
      prompt: finalPrompt,
      negativePrompt: String(negativePrompt || '').trim(),
      backend: rawResult?.backend || null,
      createdAt,
    };

    records.push({
      id: illustrationId,
      assetId,
      batchId,
      batchIndex: i,
      batchSize: imageList.length,
      channel: safeChannel,
      triggerSource,
      chapterId,
      chapterIndex,
      chapterTitle,
      paragraphIndex: typeof paragraphIndex === 'number' ? paragraphIndex : null,
      rawSelection: String(rawSelection || finalPrompt).slice(0, 300),
      prompt: finalPrompt,
      negativePrompt: String(negativePrompt || '').trim(),
      stylePresetId: stylePresetId && stylePresetId !== 'none' ? stylePresetId : null,
      characterIds: Array.isArray(characterIds) ? characterIds.filter(Boolean) : [],
      provider: provider.id,
      providerName: provider.name,
      backendMeta: {
        backend: rawResult?.backend || null,
        isVideo: Boolean(rawResult?.isVideo),
        format: rawResult?.format || 'image',
      },
      versions: [versionEntry],
      activeVersionIndex: 0,
      createdAt,
    });
  }

  const targetMeta = ensureBookMetadata(ctx);
  if (!targetMeta.illustrations || typeof targetMeta.illustrations !== 'object') targetMeta.illustrations = {};
  if (!Array.isArray(targetMeta.illustrations[chapterId])) targetMeta.illustrations[chapterId] = [];
  targetMeta.illustrations[chapterId].unshift(...records);
  targetMeta.updatedAt = createdAt;

  let syncedToChat = 0;
  for (let i = 0; i < records.length; i++) {
    syncedToChat += syncInlineBlockToChat(ctx, chapterId, extraOptions?.messageIndex, records[i], imageList[i], reader);
  }

  await saveCurrentChat(ctx);
  const anchorDesc = typeof paragraphIndex === 'number' && paragraphIndex >= 0 ? `第 ${paragraphIndex + 1} 段下方` : '章首';
  logInfo(
    '插图',
    syncedToChat > 0
      ? `已保存 ${records.length} 张配图并写入聊天原文${anchorDesc}（同步 ${syncedToChat} 张）`
      : `已保存 ${records.length} 张配图到「${chapterTitle || chapterId}」${anchorDesc}`,
    { chapterId, paragraphIndex: typeof paragraphIndex === 'number' ? paragraphIndex : null, syncedToChat },
  );

  emit('illustration:added', { chapterId, illustration: records[0], records, batchId, channel: safeChannel, syncedToChat });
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
 * Redraw an existing illustration in-place, appending a new version to `versions[]`
 * so the user can flip between previous generations with ‹ / ›.
 */
export async function redrawChapterIllustration(
  chapterId,
  illustrationId,
  { overridePrompt = null, overrideNegative = null, signal = null, onProgress = null } = {},
  ctx = getSTContext(),
) {
  const bookMeta = ensureBookMetadata(ctx);
  const list = bookMeta.illustrations?.[chapterId];
  if (!Array.isArray(list)) throw new Error('未找到章节插图列表。');
  const record = list.find((item) => item.id === illustrationId);
  if (!record) throw new Error('未找到目标插图记录。');

  const reader = ensureExtensionSettings(ctx).reader;
  const provider = resolveActiveImageProvider(record.provider || null, ctx, 'single') || resolveActiveImageProvider('auto', ctx, 'single');
  if (!provider) {
    throw Object.assign(new Error('未找到可用的生图接口（请确认 st-chatu8 已启用）。'), { code: 'not_configured' });
  }

  const nextPrompt = String(overridePrompt ?? record.prompt ?? '').trim();
  const nextNegative = String(overrideNegative ?? record.negativePrompt ?? '').trim();
  if (!nextPrompt) throw new Error('提示词为空，无法重绘。');

  const payload = buildProviderPayload({
    prompt: nextPrompt,
    negativePrompt: nextNegative,
    size: null,
    channel: 'single',
    maxImages: 1,
    reader,
  });

  const rawResult = await provider.generate(payload, { signal, onProgress }, ctx);
  const imageList = provider.isChatu8
    ? (rawResult?.imageData ? [rawResult.imageData] : [])
    : extractImageUrlsFromAny(rawResult).slice(0, 1);
  if (!imageList.length) {
    throw new Error(`${provider.name} 重绘未返回有效图片。`);
  }

  const newDataUrl = imageList[0];
  const createdAt = new Date().toISOString();
  const newAssetId = `asset_${illustrationId}_v${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
  await saveMediaAsset(newAssetId, newDataUrl, {
    chapterId,
    chapterTitle: record.chapterTitle,
    provider: provider.id,
    prompt: nextPrompt,
    illustrationId,
    isRedraw: true,
  });

  const existingVersions = normalizeVersions(record);
  existingVersions.push({
    assetId: newAssetId,
    prompt: nextPrompt,
    negativePrompt: nextNegative,
    backend: rawResult?.backend || null,
    createdAt,
  });

  record.versions = existingVersions;
  record.activeVersionIndex = existingVersions.length - 1;
  record.assetId = newAssetId;
  record.prompt = nextPrompt;
  record.negativePrompt = nextNegative;
  record.provider = provider.id;
  record.providerName = provider.name;
  record.backendMeta = {
    backend: rawResult?.backend || null,
    isVideo: Boolean(rawResult?.isVideo),
    format: rawResult?.format || 'image',
  };
  bookMeta.updatedAt = createdAt;

  syncInlineBlockToChat(ctx, chapterId, null, record, newDataUrl, reader);
  await saveCurrentChat(ctx);

  const resolved = { ...record, dataUrl: newDataUrl };
  emit('illustration:updated', { chapterId, illustration: resolved });
  logInfo('重绘', `已生成第 ${existingVersions.length} 版并切换为当前图（${record.chapterTitle || chapterId}）`);
  return resolved;
}

/**
 * Switch active version index on an illustration (`delta` = -1 / +1 or explicit `targetIndex`).
 */
export async function switchIllustrationVersion(chapterId, illustrationId, { delta = 0, targetIndex = null } = {}, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const list = bookMeta.illustrations?.[chapterId];
  if (!Array.isArray(list)) return null;
  const record = list.find((item) => item.id === illustrationId);
  if (!record) return null;

  const versions = normalizeVersions(record);
  if (versions.length <= 1) return null;

  const curIdx = clampVersionIndex(record.activeVersionIndex, versions.length);
  const nextIdx =
    typeof targetIndex === 'number'
      ? (targetIndex + versions.length) % versions.length
      : (curIdx + delta + versions.length) % versions.length;
  if (nextIdx === curIdx) return null;

  const targetVer = versions[nextIdx];
  record.versions = versions;
  record.activeVersionIndex = nextIdx;
  record.assetId = targetVer.assetId;
  record.prompt = targetVer.prompt || record.prompt;
  record.negativePrompt = targetVer.negativePrompt ?? record.negativePrompt;
  bookMeta.updatedAt = new Date().toISOString();

  const asset = await getMediaAsset(targetVer.assetId);
  const dataUrl = asset?.dataUrl || null;
  if (dataUrl) {
    syncInlineBlockToChat(ctx, chapterId, null, record, dataUrl, ensureExtensionSettings(ctx).reader);
  }
  await saveCurrentChat(ctx);

  const resolved = { ...record, dataUrl };
  emit('illustration:updated', { chapterId, illustration: resolved });
  return resolved;
}

function normalizeVersions(record) {
  if (Array.isArray(record.versions) && record.versions.length > 0) {
    return record.versions;
  }
  return [
    {
      assetId: record.assetId,
      prompt: record.prompt || '',
      negativePrompt: record.negativePrompt || '',
      backend: record.backendMeta?.backend || null,
      createdAt: record.createdAt || new Date().toISOString(),
    },
  ];
}

function clampVersionIndex(idx, len) {
  if (!Number.isFinite(idx)) return Math.max(0, len - 1);
  return Math.max(0, Math.min(len - 1, Math.floor(idx)));
}

/* -------------------------------------------------------------------------- */
/* Background Queue with Deduplication & Rate-Limit Backoff                   */
/* -------------------------------------------------------------------------- */

export function enqueueBackgroundTask(taskFn, { dedupKey = '', label = '后台任务', handlers = {} } = {}) {
  if (dedupKey && activeDedupKeys.has(dedupKey)) {
    logDebug('后台队列', `跳过重复任务: ${label} (${dedupKey})`);
    return null;
  }
  const job = {
    id: `job_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    dedupKey,
    label,
    taskFn,
    handlers,
  };
  if (dedupKey) activeDedupKeys.add(dedupKey);
  backgroundQueue.push(job);
  logInfo('后台队列', `已入队: ${label}`, { pending: backgroundQueue.length });
  emit('illustration:queued', { jobId: job.id, pendingCount: getPendingGenerationCount(), label });
  drainBackgroundQueue();
  return job.id;
}

export function enqueueBackgroundIllustration(params, handlers = {}, ctx = getSTContext()) {
  const dedupKey = params.dedupKey || '';
  return enqueueBackgroundTask(
    (onProgress) => generateChapterIllustration(params, { onProgress }, ctx),
    {
      dedupKey,
      label: params.chapterTitle ? `配图 · ${params.chapterTitle}` : '章节配图',
      handlers,
    },
  );
}

export function getPendingGenerationCount() {
  return backgroundQueue.length + (queueRunning ? 1 : 0);
}

export function isQueueRateLimitPaused() {
  return Date.now() < queuePausedUntil;
}

export function clearBackgroundQueue() {
  const dropped = backgroundQueue.splice(0, backgroundQueue.length);
  for (const job of dropped) {
    if (job.dedupKey) activeDedupKeys.delete(job.dedupKey);
  }
  if (queueResumeTimer) {
    clearTimeout(queueResumeTimer);
    queueResumeTimer = null;
  }
  queuePausedUntil = 0;
  logInfo('后台队列', `已清空 ${dropped.length} 个排队任务`);
}

async function drainBackgroundQueue() {
  if (queueRunning) return;
  if (Date.now() < queuePausedUntil) {
    const waitMs = Math.max(1000, queuePausedUntil - Date.now());
    if (!queueResumeTimer) {
      queueResumeTimer = setTimeout(() => {
        queueResumeTimer = null;
        drainBackgroundQueue();
      }, waitMs);
    }
    return;
  }

  const job = backgroundQueue.shift();
  if (!job) return;
  queueRunning = true;
  try {
    const res = await job.taskFn((info) => job.handlers.onProgress?.(info, job.id));
    if (job.dedupKey) activeDedupKeys.delete(job.dedupKey);
    job.handlers.onSuccess?.(res, job.id);
  } catch (err) {
    const code = err?.code || '';
    if (code === 'rate_limited') {
      queuePausedUntil = Date.now() + 25000;
      logWarn('后台队列', `触发限流，队列暂停 25 秒后重试: ${job.label}`);
      if (!job._retriedAfterLimit) {
        job._retriedAfterLimit = true;
        backgroundQueue.unshift(job);
      } else if (job.dedupKey) {
        activeDedupKeys.delete(job.dedupKey);
      }
    } else if (job.dedupKey) {
      activeDedupKeys.delete(job.dedupKey);
    }
    logError('后台队列', `任务失败：${job.label} · ${err?.message || String(err)}`, { code });
    emit('illustration:failed', { jobId: job.id, code, error: err?.message || String(err) });
    job.handlers.onError?.(err, job.id);
  } finally {
    queueRunning = false;
    drainBackgroundQueue();
  }
}

/* -------------------------------------------------------------------------- */
/* Stored Illustrations Readers & Removal                                     */
/* -------------------------------------------------------------------------- */

export async function getChapterIllustrations(chapterId, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const list = bookMeta.illustrations?.[chapterId] || [];
  const resolved = [];
  for (const item of list) {
    const versions = normalizeVersions(item);
    const activeVersionIndex = clampVersionIndex(item.activeVersionIndex, versions.length);
    const activeAssetId = versions[activeVersionIndex]?.assetId || item.assetId;
    const asset = await getMediaAsset(activeAssetId);
    resolved.push({
      ...item,
      assetId: activeAssetId,
      versions,
      activeVersionIndex,
      dataUrl: asset?.dataUrl || null,
    });
  }
  return resolved;
}

export async function getAllBookIllustrations(ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const map = bookMeta.illustrations || {};
  const all = [];
  for (const [chapterId, list] of Object.entries(map)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const versions = normalizeVersions(item);
      const activeVersionIndex = clampVersionIndex(item.activeVersionIndex, versions.length);
      const activeAssetId = versions[activeVersionIndex]?.assetId || item.assetId;
      const asset = await getMediaAsset(activeAssetId);
      all.push({
        ...item,
        chapterId: item.chapterId || chapterId,
        assetId: activeAssetId,
        versions,
        activeVersionIndex,
        dataUrl: asset?.dataUrl || null,
      });
    }
  }
  all.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return all;
}

function isNonBase64Url(str) {
  const s = String(str || '').trim();
  if (!s || /^data:/i.test(s)) return false;
  return true;
}

function findChapterMessageIndex(ctx, chapterId, hintIndex = null) {
  const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
  if (typeof hintIndex === 'number' && hintIndex >= 0 && hintIndex < chat.length) {
    const hinted = chat[hintIndex];
    if (hinted?.extra?.[EXTRA_KEY]?.chapterId === chapterId) return hintIndex;
  }
  for (let i = 0; i < chat.length; i++) {
    if (chat[i]?.extra?.[EXTRA_KEY]?.chapterId === chapterId) return i;
  }
  const meta = ctx?.chatMetadata?.[EXTRA_KEY];
  const rec = Array.isArray(meta?.recoveryIndex) ? meta.recoveryIndex.find((r) => r?.chapterId === chapterId) : null;
  if (rec && typeof rec.messageIndex === 'number' && rec.messageIndex >= 0 && rec.messageIndex < chat.length) {
    return rec.messageIndex;
  }
  return -1;
}

function refreshChatMessageDom(ctx, messageIndex, msg) {
  try {
    if (typeof ctx?.updateMessageBlock === 'function') {
      ctx.updateMessageBlock(messageIndex, msg);
    }
  } catch {
    // Non-fatal
  }
}

export async function removeChapterIllustration(chapterId, illustrationId, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const list = bookMeta.illustrations?.[chapterId];
  if (!Array.isArray(list)) return false;
  const target = list.find((item) => item.id === illustrationId);
  if (!target) return false;
  bookMeta.illustrations[chapterId] = list.filter((item) => item.id !== illustrationId);

  const versions = normalizeVersions(target);
  const assetIds = new Set([target.assetId, ...versions.map((v) => v.assetId)].filter(Boolean));
  for (const aid of assetIds) {
    await deleteMediaAsset(aid);
  }

  const mIdx = findChapterMessageIndex(ctx, chapterId);
  if (mIdx >= 0 && typeof ctx.chat[mIdx]?.mes === 'string') {
    const res = removeInlineIllustrationFromMessage(ctx.chat[mIdx].mes, illustrationId);
    if (res.removed) {
      ctx.chat[mIdx].mes = res.text;
      refreshChatMessageDom(ctx, mIdx, ctx.chat[mIdx]);
      logInfo('原文写入', `已同步移除聊天原文中的配图标记 (${illustrationId})`);
    }
  }

  bookMeta.updatedAt = new Date().toISOString();
  await saveCurrentChat(ctx);
  return true;
}
