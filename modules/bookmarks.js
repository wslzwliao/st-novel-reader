/**
 * st-novel-reader: Bookmark Management Module
 * Bookmarks are stored inside `chat_metadata.st_novel_reader.bookmarks`
 * and never modify original chapter messages.
 */

import { ensureBookMetadata, getSTContext, saveCurrentChat, syncBookRegistry } from './storage.js';

/**
 * List bookmarks for the active book/chat, newest first.
 */
export function listBookmarks(ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  if (!Array.isArray(bookMeta.bookmarks)) {
    bookMeta.bookmarks = [];
  }
  return [...bookMeta.bookmarks].sort((a, b) =>
    String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
  );
}

/**
 * Add a bookmark pointing to a specific chapter and scroll position.
 */
export async function addBookmark({ chapterId, chapterIndex, chapterTitle, scrollTop = 0, scrollRatio = 0, excerpt = '', note = '' }, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const bookmark = {
    id: `bm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    bookId: bookMeta.bookId,
    chapterId,
    chapterIndex,
    chapterTitle,
    scrollTop: Math.max(0, Math.round(scrollTop)),
    scrollRatio: Math.max(0, Math.min(1, Number(scrollRatio) || 0)),
    excerpt: String(excerpt || '').trim().slice(0, 120),
    note: String(note || '').trim().slice(0, 200),
    createdAt: new Date().toISOString(),
  };

  bookMeta.bookmarks.unshift(bookmark);
  bookMeta.updatedAt = bookmark.createdAt;
  syncBookRegistry(bookMeta, bookMeta.recoveryIndex?.length || 0, ctx);
  await saveCurrentChat(ctx);
  return bookmark;
}

/**
 * Delete a bookmark by ID.
 */
export async function removeBookmark(bookmarkId, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const before = bookMeta.bookmarks.length;
  bookMeta.bookmarks = bookMeta.bookmarks.filter((bm) => bm.id !== bookmarkId);
  if (bookMeta.bookmarks.length !== before) {
    bookMeta.updatedAt = new Date().toISOString();
    await saveCurrentChat(ctx);
    return true;
  }
  return false;
}

/**
 * Update a bookmark's optional user note.
 */
export async function updateBookmarkNote(bookmarkId, note, ctx = getSTContext()) {
  const bookMeta = ensureBookMetadata(ctx);
  const target = bookMeta.bookmarks.find((bm) => bm.id === bookmarkId);
  if (!target) return null;
  target.note = String(note || '').trim().slice(0, 200);
  bookMeta.updatedAt = new Date().toISOString();
  await saveCurrentChat(ctx);
  return target;
}
