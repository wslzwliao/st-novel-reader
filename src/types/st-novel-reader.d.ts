declare module '@/st-novel-reader/modules/chapter-parser.js' {
  export const CHAPTER_MARKER: string;
  export const DEFAULT_CHAPTER_PATTERNS: Array<{
    id: string;
    label: string;
    type: string;
    source: string;
    flags?: string;
    enabled: boolean;
  }>;
  export interface ParsedChapter {
    tempId: string;
    index: number;
    title: string;
    type: string;
    content: string;
    charCount: number;
    contentHash: string;
    startOffset: number;
    endOffset: number;
  }
  export function computeContentHash(text: string): string;
  export function decodeTextBytes(
    input: ArrayBuffer | Uint8Array,
    preferredEncoding?: string,
  ): { text: string; encoding: string; bomRemoved: boolean; replacementCount: number };
  export function parseChapters(
    fullText: string,
    options?: {
      patterns?: typeof DEFAULT_CHAPTER_PATTERNS;
      customRegex?: string;
      maxTitleLength?: number;
      includeHeadingInContent?: boolean;
      fallbackTitle?: string;
      preambleTitle?: string;
    },
  ): {
    chapters: ParsedChapter[];
    error: string | null;
    stats: {
      totalChars: number;
      totalBodyChars?: number;
      chapterCount: number;
      volumeCount: number;
      hasPreamble: boolean;
    };
  };
  export function splitChapterAtOffset(
    chapters: ParsedChapter[],
    chapterIndex: number,
    splitOffset: number,
    newTitle?: string,
  ): ParsedChapter[];
  export function mergeChapterWithNext(
    chapters: ParsedChapter[],
    chapterIndex: number,
    keepNextTitleInBody?: boolean,
  ): ParsedChapter[];
  export function renameChapter(
    chapters: ParsedChapter[],
    chapterIndex: number,
    newTitle: string,
  ): ParsedChapter[];
  export function removePreviewChapter(
    chapters: ParsedChapter[],
    chapterIndex: number,
  ): ParsedChapter[];
}

declare module '@/st-novel-reader/modules/storage.js' {
  export const MODULE_NAME: string;
  export const EXTRA_KEY: string;
  export const SCHEMA_VERSION: number;
  export type ReaderThemeKey =
    | 'paper'
    | 'parchment'
    | 'linen'
    | 'sage'
    | 'sky'
    | 'blush'
    | 'charcoal'
    | 'night'
    | 'oled';
  export interface ReaderSettings {
    theme: ReaderThemeKey;
    pageTurnMode: 'scroll' | 'slide';
    fontFamily: 'serif-cn' | 'kai-cn' | 'sans-cn' | 'system' | 'mono';
    fontSize: number;
    lineHeight: number;
    paragraphSpacing: number;
    contentWidth: number;
    horizontalPadding: number;
    textIndent: boolean;
    customBg: string;
    customText: string;
    useCustomColors: boolean;
    autoRestoreProgress: boolean;
    showIllustrations: boolean;
    collapseImages: boolean;
    showEntryButton: boolean;
    writeLegacyMarker: boolean;
    suppressChatDomDuringImport: boolean;
  }
  export const DEFAULT_READER_SETTINGS: ReaderSettings;
  export const THEME_PRESETS: Record<
    ReaderThemeKey | string,
    { label: string; bg: string; surface: string; text: string; muted: string; border: string; accent: string; dark: boolean }
  >;
  export function getSTContext(): any;
  export function ensureExtensionSettings(ctx?: any): {
    schemaVersion: number;
    reader: ReaderSettings;
    books: Record<string, any>;
    customPatterns: any;
  };
  export function ensureBookMetadata(ctx?: any): any;
  export function saveReadingProgress(patch: Record<string, any>, ctx?: any): any;
  export function updateReaderSettings(patch: Partial<ReaderSettings>, ctx?: any): ReaderSettings;
  export function saveCurrentChat(ctx?: any): Promise<void>;
  export function saveMediaAsset(id: string, dataUrl: string, meta?: Record<string, any>): Promise<any>;
  export function getMediaAsset(id: string): Promise<{ id: string; dataUrl: string } | null>;
  export function deleteMediaAsset(id: string): Promise<void>;
}

declare module '@/st-novel-reader/modules/importer.js' {
  export function loadTxtSource(
    fileOrBuffer: File | Blob | ArrayBuffer | Uint8Array,
    preferredEncoding?: string,
    fallbackName?: string,
  ): Promise<{
    fileName: string;
    suggestedTitle: string;
    fileSize: number;
    bytes: Uint8Array;
    text: string;
    encoding: string;
    bomRemoved: boolean;
    replacementCount: number;
    sourceHash: string;
  }>;
  export function buildImportPreview(rawText: string, options?: Record<string, any>): any;
  export function detectDuplicateImport(chapters: any[], sourceHash: string, ctx?: any): {
    hasDuplicates: boolean;
    sameSourceFile: boolean;
    duplicateChapterCount: number;
    existingChapterCount: number;
  };
  export function commitImportToChat(
    params: {
      chapters: any[];
      bookTitle: string;
      author?: string;
      sourceFileName?: string;
      sourceEncoding?: string;
      sourceHash?: string;
      skipDuplicates?: boolean;
      allowDuplicateConfirm?: boolean;
      writeLegacyMarker?: boolean;
    },
    onProgress?: (progress: { current: number; total: number; percent: number; stage: string; title?: string }) => void,
    ctx?: any,
  ): Promise<{ importedCount: number; skippedCount: number; integrityVerified: boolean; bookMeta: any }>;
}

declare module '@/st-novel-reader/modules/reader.js' {
  export interface ExtractedChapter {
    messageIndex: number;
    bookId: string;
    chapterId: string;
    chapterIndex: number;
    title: string;
    chapterType: string;
    content: string;
    rawMessageLength: number;
    charCount: number;
    contentHash: string;
    integrityOk: boolean;
    importedAt: string | null;
    recoveredFrom: 'extra' | 'recoveryIndex' | 'legacyMarker';
  }
  export function extractChaptersFromChat(ctx?: any): ExtractedChapter[];
}

declare module '@/st-novel-reader/modules/bookmarks.js' {
  export interface BookmarkItem {
    id: string;
    bookId: string;
    chapterId: string;
    chapterIndex: number;
    chapterTitle: string;
    scrollTop: number;
    scrollRatio: number;
    excerpt: string;
    note: string;
    createdAt: string;
  }
  export function listBookmarks(ctx?: any): BookmarkItem[];
  export function addBookmark(
    params: {
      chapterId: string;
      chapterIndex: number;
      chapterTitle: string;
      scrollTop?: number;
      scrollRatio?: number;
      excerpt?: string;
      note?: string;
    },
    ctx?: any,
  ): Promise<BookmarkItem>;
  export function removeBookmark(bookmarkId: string, ctx?: any): Promise<boolean>;
}

declare module '@/st-novel-reader/modules/baibai-image.js' {
  export function isBaiBaiAvailable(): boolean;
  export function getBaiBaiBackendStatus(): Promise<{ available: boolean; ready: boolean; backend?: string; label: string }>;
  export function getBaiBaiCharacters(): Promise<Array<{ id: string; name: string; tags?: string }>>;
  export function buildPromptSuggestion(chapter: any): { title: string; excerpt: string; prompt: string };
  export function generateChapterIllustration(
    params: {
      chapterId: string;
      chapterIndex: number;
      chapterTitle: string;
      paragraphIndex?: number | null;
      rawSelection?: string;
      prompt: string;
      characterIds?: string[];
      aspectRatio?: string;
    },
    callbacks?: { onProgress?: (info: any) => void },
    ctx?: any,
  ): Promise<{ record: any; dataUrl: string }>;
  export function getChapterIllustrations(chapterId: string, ctx?: any): Promise<Array<any>>;
  export function getAllBookIllustrations(ctx?: any): Promise<Array<any>>;
  export function removeChapterIllustration(chapterId: string, illustrationId: string, ctx?: any): Promise<boolean>;
}

declare module '@/st-novel-reader/modules/integrations.js' {
  export function on(event: string, handler: (payload: any) => void): () => void;
  export function emit(event: string, payload?: any): void;
  export function listAdapters(): Array<{ id: string; name: string; version: string; capabilities: string[]; available: boolean }>;
  export function registerAdapter(adapter: any): () => void;
}
