/**
 * st-novel-reader: Modular Third-Party Integration Registry & Event Bus
 *
 * Allows external SillyTavern extensions (e.g. image generation, TTS, annotators,
 * translators, reading trackers) to integrate without coupling core reader code.
 */

const listeners = new Map();
const adapters = new Map();
const toolbarActions = new Map();

/**
 * Subscribe to a reader lifecycle event.
 * Supported events:
 *  - 'reader:opened'       ({ bookMeta, chapterCount })
 *  - 'reader:closed'       ()
 *  - 'chat:changed'        ({ chatKey, chapterCount })
 *  - 'chapter:changed'     ({ chapter, index, bookMeta })
 *  - 'progress:saved'      ({ progress, bookMeta })
 *  - 'bookmark:changed'    ({ action, bookmark, bookMeta })
 *  - 'import:completed'    ({ bookMeta, importedCount })
 *  - 'illustration:added'  ({ chapterId, illustration })
 *  - 'integration:changed' ({ id, available })
 * @param {string} event
 * @param {(payload: any) => void} handler
 * @returns {() => void} unsubscribe
 */
export function on(event, handler) {
  if (typeof handler !== 'function') return () => {};
  if (!listeners.has(event)) {
    listeners.set(event, new Set());
  }
  listeners.get(event).add(handler);
  return () => off(event, handler);
}

export function off(event, handler) {
  listeners.get(event)?.delete(handler);
}

export function emit(event, payload) {
  const set = listeners.get(event);
  if (!set) return;
  for (const handler of set) {
    try {
      handler(payload);
    } catch (err) {
      console.error(`[st-novel-reader] Event handler error on "${event}":`, err);
    }
  }
}

/**
 * Register a third-party extension adapter.
 * Adapter contract:
 * {
 *   id: string,
 *   name: string,
 *   version?: string,
 *   isAvailable: () => boolean,
 *   getStatus?: () => Promise<object> | object,
 *   capabilities?: string[], // e.g. ['illustration', 'tts', 'translate']
 *   onMount?: (api) => void,
 *   onUnmount?: () => void,
 * }
 */
export function registerAdapter(adapter) {
  if (!adapter || !adapter.id) {
    throw new Error('Adapter must provide a unique id.');
  }
  adapters.set(adapter.id, {
    ...adapter,
    registeredAt: new Date().toISOString(),
  });
  emit('integration:changed', { id: adapter.id, available: Boolean(safeCall(adapter.isAvailable)) });
  return () => unregisterAdapter(adapter.id);
}

export function unregisterAdapter(id) {
  const existing = adapters.get(id);
  if (existing && typeof existing.onUnmount === 'function') {
    safeCall(existing.onUnmount);
  }
  adapters.delete(id);
  emit('integration:changed', { id, available: false });
}

export function getAdapter(id) {
  return adapters.get(id) || null;
}

export function listAdapters() {
  return [...adapters.values()].map((adapter) => ({
    id: adapter.id,
    name: adapter.name,
    version: adapter.version || '1.0.0',
    capabilities: adapter.capabilities || [],
    available: Boolean(safeCall(adapter.isAvailable)),
  }));
}

export function getRawAdapters() {
  return [...adapters.values()];
}

/**
 * Allow external extensions to register custom buttons in the reader toolbar.
 * { id, label, title, icon?, onClick: (contextSnapshot) => void }
 */
export function registerToolbarAction(action) {
  if (!action || !action.id || typeof action.onClick !== 'function') {
    throw new Error('Toolbar action requires id and onClick function.');
  }
  toolbarActions.set(action.id, action);
  emit('integration:changed', { id: action.id, actionRegistered: true });
  return () => toolbarActions.delete(action.id);
}

export function listToolbarActions() {
  return [...toolbarActions.values()];
}

function safeCall(fn) {
  try {
    return typeof fn === 'function' ? fn() : undefined;
  } catch {
    return undefined;
  }
}
