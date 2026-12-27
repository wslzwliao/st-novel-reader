/**
 * st-novel-reader: Lightweight In-Memory Runtime Logger
 *
 * Captures prompt generation, parsing, retries, character memory updates,
 * auto-prefetch triggers, and st-chatu8 event calls/progress/error codes
 * so users can inspect exact execution steps live during generation.
 */

import { emit } from './integrations.js';

const MAX_LOGS = 200;
const logs = [];

function formatTime(ts = Date.now()) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function safeDetailString(detail) {
  if (detail === undefined || detail === null || detail === '') return '';
  if (typeof detail === 'string') return detail;
  const seen = new WeakSet();
  try {
    return JSON.stringify(detail, (_k, v) => {
      if (v instanceof Error) {
        return { name: v.name, code: v.code || undefined, message: v.message };
      }
      if (v && typeof v === 'object') {
        if (seen.has(v)) return '[Circular]';
        seen.add(v);
      }
      if (typeof v === 'string' && v.length > 260) {
        return `${v.slice(0, 260)}…`;
      }
      return v;
    });
  } catch {
    return String(detail);
  }
}

/**
 * Append a structured log entry and notify listeners.
 * @param {'info'|'warn'|'error'|'debug'} level
 * @param {string} stage Short tag e.g. '提示词', '解析', '角色库', 'st-chatu8', '自动预生成'
 * @param {string} message Plain-language summary
 * @param {unknown} [detail] Optional structured payload
 */
export function addLog(level, stage, message, detail = null) {
  const safeLevel = ['info', 'warn', 'error', 'debug'].includes(level) ? level : 'info';
  const entry = {
    id: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    ts: Date.now(),
    time: formatTime(),
    level: safeLevel,
    stage: String(stage || '运行'),
    message: String(message || ''),
    detail: safeDetailString(detail),
  };

  logs.push(entry);
  if (logs.length > MAX_LOGS) {
    logs.splice(0, logs.length - MAX_LOGS);
  }

  const line = `[st-novel-reader][${entry.stage}] ${entry.message}${entry.detail ? ` | ${entry.detail}` : ''}`;
  if (safeLevel === 'error') console.error(line);
  else if (safeLevel === 'warn') console.warn(line);
  else if (safeLevel === 'debug') console.debug(line);
  else console.info(line);

  emit('log:added', { entry, count: logs.length });
  return entry;
}

export function logInfo(stage, message, detail = null) {
  return addLog('info', stage, message, detail);
}

export function logWarn(stage, message, detail = null) {
  return addLog('warn', stage, message, detail);
}

export function logError(stage, message, detail = null) {
  return addLog('error', stage, message, detail);
}

export function logDebug(stage, message, detail = null) {
  return addLog('debug', stage, message, detail);
}

export function getLogs(limit = MAX_LOGS) {
  if (!limit || limit >= logs.length) return logs.slice();
  return logs.slice(logs.length - limit);
}

export function clearLogs() {
  logs.length = 0;
  emit('log:cleared', { count: 0 });
}

export function formatLogsAsText(entries = logs) {
  return entries
    .map((e) => `${e.time} [${e.level.toUpperCase()}][${e.stage}] ${e.message}${e.detail ? ` | ${e.detail}` : ''}`)
    .join('\n');
}
