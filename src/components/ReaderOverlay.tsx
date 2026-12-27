import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Bookmark,
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
  List,
  Plus,
  Settings2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  THEME_PRESETS,
  ensureBookMetadata,
  ensureExtensionSettings,
  getSTContext,
  saveCurrentChat,
  saveReadingProgress,
  updateReaderSettings,
  type ReaderSettings,
} from '@/st-novel-reader/modules/storage.js';
import { extractChaptersFromChat, type ExtractedChapter } from '@/st-novel-reader/modules/reader.js';
import { addBookmark, listBookmarks, removeBookmark, type BookmarkItem } from '@/st-novel-reader/modules/bookmarks.js';
import {
  buildPromptSuggestion,
  generateChapterIllustration,
  getBaiBaiBackendStatus,
  getBaiBaiCharacters,
  getChapterIllustrations,
  removeChapterIllustration,
} from '@/st-novel-reader/modules/baibai-image.js';
import { persistSimNow, setMockBaiBaiEnabled } from '../lib/stSimulator';

interface ReaderOverlayProps {
  open: boolean;
  revision: number;
  mockBaiBaiEnabled: boolean;
  onToggleMockBaiBai: (enabled: boolean) => void;
  onClose: () => void;
  onOpenImport: () => void;
  onDataChange: () => void;
}

type RightPane = 'settings' | 'bookmarks' | 'illustrate' | null;

const FONT_STACK: Record<ReaderSettings['fontFamily'], string> = {
  'serif-cn': '"Source Serif 4", "Noto Serif SC", "Songti SC", "STSong", Georgia, serif',
  'sans-cn': '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
  system: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  mono: '"IBM Plex Mono", ui-monospace, monospace',
};

export const ReaderOverlay: React.FC<ReaderOverlayProps> = ({
  open,
  revision,
  mockBaiBaiEnabled,
  onToggleMockBaiBai,
  onClose,
  onOpenImport,
  onDataChange,
}) => {
  const [settings, setSettings] = useState<ReaderSettings>(() => ensureExtensionSettings(getSTContext()).reader);
  const [chapters, setChapters] = useState<ExtractedChapter[]>([]);
  const [bookTitle, setBookTitle] = useState('未命名书籍');
  const [currentIndex, setCurrentIndex] = useState(0);
  const [tocOpen, setTocOpen] = useState(() => (typeof window !== 'undefined' ? window.innerWidth > 900 : true));
  const [tocFilter, setTocFilter] = useState('');
  const [jumpValue, setJumpValue] = useState('');
  const [rightPane, setRightPane] = useState<RightPane>(null);
  const [scrollPercent, setScrollPercent] = useState(0);
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [illustrations, setIllustrations] = useState<any[]>([]);
  const [baiBaiStatus, setBaiBaiStatus] = useState<{ available: boolean; ready: boolean; label: string }>({
    available: false,
    ready: false,
    label: '检测中…',
  });
  const [baiBaiChars, setBaiBaiChars] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedCharId, setSelectedCharId] = useState('');
  const [promptText, setPromptText] = useState('');
  const [genMessage, setGenMessage] = useState('');
  const [generating, setGenerating] = useState(false);
  const [toast, setToast] = useState('');

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lastPromptChapterIdRef = useRef<string | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(''), 2600);
  };

  // Load book & restore reading progress when opened or chat changes
  useEffect(() => {
    if (!open) return;
    const ctx = getSTContext();
    const ext = ensureExtensionSettings(ctx);
    const meta = ensureBookMetadata(ctx);
    const extracted = extractChaptersFromChat(ctx);

    setSettings({ ...ext.reader });
    setBookTitle(meta.title || '未命名书籍');
    setChapters(extracted);
    setBookmarks(listBookmarks(ctx));

    let targetIdx = 0;
    let restoreTop = 0;
    if (ext.reader.autoRestoreProgress && meta.progress) {
      if (meta.progress.chapterId) {
        const found = extracted.findIndex((c) => c.chapterId === meta.progress.chapterId);
        if (found >= 0) targetIdx = found;
      } else if (typeof meta.progress.chapterIndex === 'number') {
        targetIdx = Math.max(0, Math.min(Math.max(0, extracted.length - 1), meta.progress.chapterIndex));
      }
      restoreTop = Number(meta.progress.scrollTop) || 0;
    }

    setCurrentIndex(targetIdx);
    requestAnimationFrame(() => {
      if (viewportRef.current) {
        viewportRef.current.scrollTop = restoreTop;
        const max = Math.max(0, viewportRef.current.scrollHeight - viewportRef.current.clientHeight);
        setScrollPercent(max > 0 ? Math.round((viewportRef.current.scrollTop / max) * 100) : 100);
      }
    });
  }, [open, revision]);

  const currentChapter = chapters[currentIndex] || null;

  // Refresh chapter illustrations & prompt suggestion when current chapter changes
  useEffect(() => {
    if (!open || !currentChapter) {
      setIllustrations([]);
      return;
    }
    let active = true;
    getChapterIllustrations(currentChapter.chapterId, getSTContext()).then((list) => {
      if (active) setIllustrations(list.filter((i) => Boolean(i.dataUrl)));
    });
    if (lastPromptChapterIdRef.current !== currentChapter.chapterId) {
      setPromptText(buildPromptSuggestion(currentChapter).prompt);
      lastPromptChapterIdRef.current = currentChapter.chapterId;
    }
    return () => {
      active = false;
    };
  }, [open, currentChapter, revision]);

  // Refresh ST-BaiBai-Image status whenever pane opens or mock toggle switches
  useEffect(() => {
    if (!open) return;
    setMockBaiBaiEnabled(mockBaiBaiEnabled);
    let active = true;
    Promise.all([getBaiBaiBackendStatus(), getBaiBaiCharacters()]).then(([status, chars]) => {
      if (!active) return;
      setBaiBaiStatus(status);
      setBaiBaiChars(chars);
    });
    return () => {
      active = false;
    };
  }, [open, mockBaiBaiEnabled, rightPane]);

  // Keyboard shortcuts
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowLeft' && currentIndex > 0) goToChapter(currentIndex - 1);
      else if (e.key === 'ArrowRight' && currentIndex < chapters.length - 1) goToChapter(currentIndex + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const scheduleSave = (patch: Record<string, any>) => {
    const ctx = getSTContext();
    saveReadingProgress(patch, ctx);
    persistSimNow();
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveCurrentChat(ctx).catch(() => {});
      onDataChange();
    }, 650);
  };

  const goToChapter = (index: number, options?: { scrollTop?: number; scrollRatio?: number | null }) => {
    if (chapters.length === 0) return;
    const clamped = Math.max(0, Math.min(chapters.length - 1, index));
    setCurrentIndex(clamped);
    const ch = chapters[clamped];

    requestAnimationFrame(() => {
      const vp = viewportRef.current;
      if (vp) {
        if (options?.scrollRatio !== undefined && options.scrollRatio !== null && vp.scrollHeight > vp.clientHeight) {
          vp.scrollTop = Math.round(options.scrollRatio * (vp.scrollHeight - vp.clientHeight));
        } else {
          vp.scrollTop = Math.max(0, options?.scrollTop ?? 0);
        }
        const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
        setScrollPercent(max > 0 ? Math.round((vp.scrollTop / max) * 100) : 100);
      }
    });

    scheduleSave({
      chapterIndex: clamped,
      chapterId: ch.chapterId,
      scrollTop: options?.scrollTop ?? 0,
    });
  };

  const handleScroll = () => {
    const vp = viewportRef.current;
    if (!vp || !currentChapter) return;
    const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const ratio = max > 0 ? Math.min(1, vp.scrollTop / max) : 1;
    setScrollPercent(Math.round(ratio * 100));
    scheduleSave({
      chapterIndex: currentIndex,
      chapterId: currentChapter.chapterId,
      scrollTop: Math.round(vp.scrollTop),
      scrollRatio: ratio,
    });
  };

  const patchSettings = (patch: Partial<ReaderSettings>) => {
    const next = updateReaderSettings(patch, getSTContext());
    persistSimNow();
    setSettings({ ...next });
  };

  const handleAddBookmark = async () => {
    if (!currentChapter || !viewportRef.current) return;
    const vp = viewportRef.current;
    const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
    const ratio = max > 0 ? vp.scrollTop / max : 0;

    let excerpt = '';
    const paras = contentRef.current?.querySelectorAll('p');
    if (paras) {
      const top = vp.getBoundingClientRect().top + 48;
      for (const p of Array.from(paras)) {
        if (p.getBoundingClientRect().bottom >= top && p.textContent?.trim()) {
          excerpt = p.textContent.trim().slice(0, 88);
          break;
        }
      }
    }

    await addBookmark(
      {
        chapterId: currentChapter.chapterId,
        chapterIndex: currentIndex,
        chapterTitle: currentChapter.title,
        scrollTop: vp.scrollTop,
        scrollRatio: ratio,
        excerpt,
      },
      getSTContext(),
    );
    persistSimNow();
    setBookmarks(listBookmarks(getSTContext()));
    onDataChange();
    showToast(`已添加书签：${currentChapter.title}`);
  };

  const handleDeleteBookmark = async (id: string) => {
    await removeBookmark(id, getSTContext());
    persistSimNow();
    setBookmarks(listBookmarks(getSTContext()));
    onDataChange();
    showToast('已删除书签');
  };

  const handleGenerateImage = async () => {
    if (!currentChapter) return;
    setGenerating(true);
    setGenMessage('正在调用 globalThis.STBaiBaiImage.generate()…');
    try {
      await generateChapterIllustration(
        {
          chapterId: currentChapter.chapterId,
          chapterIndex: currentIndex,
          chapterTitle: currentChapter.title,
          prompt: promptText,
          characterIds: selectedCharId ? [selectedCharId] : [],
        },
        {
          onProgress: (info) => setGenMessage(`生成中：${typeof info === 'string' ? info : JSON.stringify(info)}`),
        },
        getSTContext(),
      );
      persistSimNow();
      const refreshed = await getChapterIllustrations(currentChapter.chapterId, getSTContext());
      setIllustrations(refreshed.filter((i) => Boolean(i.dataUrl)));
      setGenMessage('配图已保存到 IndexedDB 并关联到本章元数据，原文未被改动。');
      onDataChange();
    } catch (err: any) {
      setGenMessage(`生成失败：${err?.message || String(err)}`);
    } finally {
      setGenerating(false);
    }
  };

  const handleRemoveIllustration = async (illustrationId: string) => {
    if (!currentChapter) return;
    await removeChapterIllustration(currentChapter.chapterId, illustrationId, getSTContext());
    persistSimNow();
    const refreshed = await getChapterIllustrations(currentChapter.chapterId, getSTContext());
    setIllustrations(refreshed.filter((i) => Boolean(i.dataUrl)));
    onDataChange();
  };

  const filteredChapters = useMemo(() => {
    const q = tocFilter.trim().toLowerCase();
    return chapters
      .map((ch, idx) => ({ ch, idx }))
      .filter(({ ch }) => !q || ch.title.toLowerCase().includes(q));
  }, [chapters, tocFilter]);

  if (!open) return null;

  const preset = THEME_PRESETS[settings.theme] || THEME_PRESETS.paper;
  const bg = settings.useCustomColors ? settings.customBg : preset.bg;
  const ink = settings.useCustomColors ? settings.customText : preset.text;
  const lines = currentChapter ? currentChapter.content.split(/\r?\n/) : [];

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col overflow-hidden"
      style={{ backgroundColor: bg, color: ink }}
      role="dialog"
      aria-modal="true"
      aria-label="独立小说阅读器"
    >
      {/* Top Bar */}
      <header
        className="flex h-13 shrink-0 items-center justify-between gap-3 border-b px-4"
        style={{ backgroundColor: preset.surface, borderColor: preset.border }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setTocOpen((v) => !v)}
            className="flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-opacity hover:opacity-80"
            style={{ borderColor: preset.border }}
          >
            <List className="h-3.5 w-3.5" />
            目录
          </button>
          <span className="truncate font-editorial text-sm font-semibold">{bookTitle}</span>
        </div>

        <div
          className="hidden text-xs tabular-nums md:block whitespace-nowrap"
          style={{ color: preset.muted }}
        >
          {chapters.length > 0 ? `第 ${currentIndex + 1} / ${chapters.length} 章 · ${scrollPercent}%` : '暂无章节'}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenImport();
            }}
            className="flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs whitespace-nowrap hover:opacity-80"
            style={{ borderColor: preset.border }}
            title="导入 TXT"
          >
            <Upload className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">导入</span>
          </button>
          <button
            type="button"
            onClick={handleAddBookmark}
            disabled={!currentChapter}
            className="flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs whitespace-nowrap hover:opacity-80 disabled:opacity-40"
            style={{ borderColor: preset.border }}
            title="添加书签"
          >
            <Bookmark className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">书签</span>
          </button>
          <button
            type="button"
            onClick={() => setRightPane((p) => (p === 'bookmarks' ? null : 'bookmarks'))}
            className="rounded-md border px-2.5 py-1.5 text-xs whitespace-nowrap hover:opacity-80"
            style={{
              borderColor: rightPane === 'bookmarks' ? preset.accent : preset.border,
              color: rightPane === 'bookmarks' ? preset.accent : ink,
            }}
          >
            列表({bookmarks.length})
          </button>
          <button
            type="button"
            onClick={() => setRightPane((p) => (p === 'illustrate' ? null : 'illustrate'))}
            className="flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs whitespace-nowrap hover:opacity-80"
            style={{
              borderColor: rightPane === 'illustrate' ? preset.accent : preset.border,
              color: rightPane === 'illustrate' ? preset.accent : ink,
            }}
            title="章节配图（柏宝绘）"
          >
            <ImageIcon className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">配图</span>
          </button>
          <button
            type="button"
            onClick={() => setRightPane((p) => (p === 'settings' ? null : 'settings'))}
            className="flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs whitespace-nowrap hover:opacity-80"
            style={{
              borderColor: rightPane === 'settings' ? preset.accent : preset.border,
              color: rightPane === 'settings' ? preset.accent : ink,
            }}
            title="阅读设置"
          >
            <Settings2 className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">设置</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="ml-1 flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap hover:opacity-80"
            style={{ borderColor: preset.border }}
          >
            <X className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">退出</span>
          </button>
        </div>
      </header>

      {/* Main Split Workspace */}
      <div className="relative flex min-h-0 flex-1">
        {/* Left TOC Drawer */}
        {tocOpen && (
          <aside
            className="absolute inset-y-0 left-0 z-20 flex w-72 flex-col border-r md:static"
            style={{ backgroundColor: preset.surface, borderColor: preset.border }}
          >
            <div className="flex items-center justify-between border-b px-4 py-3" style={{ borderColor: preset.border }}>
              <span className="text-xs font-semibold">章节目录（{chapters.length}）</span>
              <button
                type="button"
                onClick={() => setTocOpen(false)}
                className="text-xs hover:opacity-70"
                style={{ color: preset.muted }}
              >
                收起
              </button>
            </div>
            <div className="flex flex-col gap-2 p-3">
              <input
                type="search"
                value={tocFilter}
                onChange={(e) => setTocFilter(e.target.value)}
                placeholder="搜索章节标题…"
                className="w-full rounded-md border px-2.5 py-1.5 text-xs focus:outline-none"
                style={{ backgroundColor: bg, borderColor: preset.border, color: ink }}
              />
              <div className="flex gap-1.5">
                <input
                  type="number"
                  min={1}
                  max={Math.max(1, chapters.length)}
                  value={jumpValue}
                  onChange={(e) => setJumpValue(e.target.value)}
                  placeholder="序号"
                  className="w-full rounded-md border px-2.5 py-1.5 text-xs tabular-nums focus:outline-none"
                  style={{ backgroundColor: bg, borderColor: preset.border, color: ink }}
                />
                <button
                  type="button"
                  onClick={() => {
                    const n = Number(jumpValue);
                    if (n >= 1) goToChapter(n - 1);
                  }}
                  className="rounded-md border px-3 py-1.5 text-xs whitespace-nowrap"
                  style={{ borderColor: preset.border }}
                >
                  跳转
                </button>
              </div>
            </div>
            <nav className="flex-1 overflow-y-auto px-2 pb-6">
              {filteredChapters.map(({ ch, idx }) => (
                <button
                  key={ch.chapterId}
                  type="button"
                  onClick={() => {
                    goToChapter(idx);
                    if (window.innerWidth <= 900) setTocOpen(false);
                  }}
                  className="block w-full truncate rounded-md px-3 py-2 text-left text-xs transition-colors"
                  style={{
                    color: idx === currentIndex ? preset.accent : ch.chapterType === 'volume' ? preset.muted : ink,
                    fontWeight: idx === currentIndex || ch.chapterType === 'volume' ? 600 : 400,
                    backgroundColor: idx === currentIndex ? 'rgba(132,58,36,0.12)' : 'transparent',
                  }}
                  title={ch.title}
                >
                  {idx + 1}. {ch.title}
                </button>
              ))}
              {filteredChapters.length === 0 && (
                <p className="px-3 py-6 text-center text-xs" style={{ color: preset.muted }}>
                  未找到匹配章节
                </p>
              )}
            </nav>
          </aside>
        )}

        {/* Center Reading Viewport */}
        <main
          ref={viewportRef}
          onScroll={handleScroll}
          className="flex-1 overflow-y-auto px-5 py-10 sm:px-10 md:py-14"
        >
          {currentChapter ? (
            <article className="mx-auto" style={{ maxWidth: `${settings.contentWidth}px` }}>
              <header className="mb-10 border-b pb-6" style={{ borderColor: preset.border }}>
                <div className="mb-2 flex flex-wrap items-center gap-2 text-xs tabular-nums" style={{ color: preset.muted }}>
                  <span>第 {currentIndex + 1} / {chapters.length} 章</span>
                  <span aria-hidden="true">·</span>
                  <span>{currentChapter.charCount.toLocaleString()} 字</span>
                  <span aria-hidden="true">·</span>
                  <span>来源：{currentChapter.recoveredFrom === 'extra' ? 'message.extra' : '恢复索引'}</span>
                  <span aria-hidden="true">·</span>
                  <span>{currentChapter.integrityOk ? '完整性一致' : '检测到内容变动'}</span>
                </div>
                <h1
                  className="font-semibold leading-snug tracking-tight"
                  style={{ fontFamily: FONT_STACK[settings.fontFamily], fontSize: 'clamp(1.6rem, 2.8vw, 2.2rem)' }}
                >
                  {currentChapter.title}
                </h1>
              </header>

              {/* Optional Chapter Illustrations */}
              {settings.showIllustrations && illustrations.length > 0 && (
                <section className="mb-10 grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {illustrations.map((ill) => (
                    <figure
                      key={ill.id}
                      className="overflow-hidden rounded-md border"
                      style={{ borderColor: preset.border, backgroundColor: preset.surface }}
                    >
                      <img
                        src={ill.dataUrl}
                        alt={ill.prompt || currentChapter.title}
                        referrerPolicy="no-referrer"
                        className="aspect-[4/3] w-full object-cover"
                      />
                      <figcaption
                        className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                        style={{ color: preset.muted }}
                      >
                        <span className="truncate">{ill.prompt || '章节配图'}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveIllustration(ill.id)}
                          className="shrink-0 hover:opacity-80"
                        >
                          移除
                        </button>
                      </figcaption>
                    </figure>
                  ))}
                </section>
              )}

              {/* Verbatim Chapter Body */}
              <div
                ref={contentRef}
                style={{
                  fontFamily: FONT_STACK[settings.fontFamily],
                  fontSize: `${settings.fontSize}px`,
                  lineHeight: settings.lineHeight,
                }}
              >
                {lines.map((line, i) =>
                  line.length === 0 ? (
                    <div
                      key={i}
                      aria-hidden="true"
                      style={{ height: `${Math.round(settings.paragraphSpacing * 0.7)}px` }}
                    />
                  ) : (
                    <p
                      key={i}
                      className="whitespace-pre-wrap break-words"
                      style={{
                        marginBottom: `${settings.paragraphSpacing}px`,
                        textIndent: settings.textIndent ? '2em' : '0',
                      }}
                    >
                      {line}
                    </p>
                  ),
                )}
              </div>

              {/* Footer Chapter Switch */}
              <footer
                className="mt-14 flex items-center justify-between gap-4 border-t pt-6"
                style={{ borderColor: preset.border }}
              >
                <button
                  type="button"
                  disabled={currentIndex <= 0}
                  onClick={() => goToChapter(currentIndex - 1)}
                  className="flex items-center gap-1 rounded-md border px-4 py-2 text-xs font-medium disabled:opacity-35"
                  style={{ borderColor: preset.border }}
                >
                  <ChevronLeft className="h-4 w-4" />
                  上一章
                </button>
                <span className="text-xs tabular-nums" style={{ color: preset.muted }}>
                  阅读进度 {scrollPercent}%
                </span>
                <button
                  type="button"
                  disabled={currentIndex >= chapters.length - 1}
                  onClick={() => goToChapter(currentIndex + 1)}
                  className="flex items-center gap-1 rounded-md border px-4 py-2 text-xs font-medium disabled:opacity-35"
                  style={{ borderColor: preset.border }}
                >
                  下一章
                  <ChevronRight className="h-4 w-4" />
                </button>
              </footer>
            </article>
          ) : (
            <div className="mx-auto max-w-md py-24 text-center">
              <BookOpen className="mx-auto mb-4 h-8 w-8 opacity-40" />
              <h2 className="mb-2 font-editorial text-xl font-semibold">当前角色聊天中暂无章节</h2>
              <p className="mb-6 text-sm leading-relaxed" style={{ color: preset.muted }}>
                每本书对应一个独立的角色聊天。前往导入工作台加载本地 TXT，阅读器会保留原文并自动建立目录索引。
              </p>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenImport();
                }}
                className="rounded-md px-5 py-2.5 text-sm font-medium text-white"
                style={{ backgroundColor: preset.accent }}
              >
                导入 TXT 小说
              </button>
            </div>
          )}
        </main>

        {/* Right Drawer */}
        {rightPane && (
          <aside
            className="absolute inset-y-0 right-0 z-20 flex w-80 flex-col border-l md:static"
            style={{ backgroundColor: preset.surface, borderColor: preset.border }}
          >
            <div className="flex items-center justify-between border-b px-4 py-3" style={{ borderColor: preset.border }}>
              <span className="text-xs font-semibold">
                {rightPane === 'settings' ? '阅读排版设置' : rightPane === 'bookmarks' ? '书签管理' : '章节配图（柏宝绘）'}
              </span>
              <button
                type="button"
                onClick={() => setRightPane(null)}
                className="text-xs hover:opacity-70"
                style={{ color: preset.muted }}
              >
                收起
              </button>
            </div>

            {rightPane === 'settings' && (
              <div className="flex-1 space-y-5 overflow-y-auto p-4 text-xs">
                <div>
                  <div className="mb-2" style={{ color: preset.muted }}>主题（含日间 / 夜间）</div>
                  <div className="grid grid-cols-5 gap-1.5">
                    {Object.entries(THEME_PRESETS).map(([key, t]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => patchSettings({ theme: key as ReaderSettings['theme'], useCustomColors: false })}
                        className="rounded-md border py-1.5 text-xs font-medium"
                        style={{
                          backgroundColor: t.bg,
                          color: t.text,
                          borderColor: settings.theme === key && !settings.useCustomColors ? t.accent : t.border,
                        }}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="mb-1.5 block" style={{ color: preset.muted }}>字体</label>
                  <select
                    value={settings.fontFamily}
                    onChange={(e) => patchSettings({ fontFamily: e.target.value as ReaderSettings['fontFamily'] })}
                    className="w-full rounded-md border px-2.5 py-2 text-xs"
                    style={{ backgroundColor: bg, borderColor: preset.border, color: ink }}
                  >
                    <option value="serif-cn">宋体 / 衬线（推荐长文）</option>
                    <option value="sans-cn">黑体 / 无衬线</option>
                    <option value="system">系统默认</option>
                    <option value="mono">等宽字体</option>
                  </select>
                </div>

                <div>
                  <div className="mb-1 flex justify-between" style={{ color: preset.muted }}>
                    <span>字号</span>
                    <span className="tabular-nums">{settings.fontSize}px</span>
                  </div>
                  <input
                    type="range"
                    min={14}
                    max={30}
                    step={1}
                    value={settings.fontSize}
                    onChange={(e) => patchSettings({ fontSize: Number(e.target.value) })}
                    className="w-full"
                  />
                </div>

                <div>
                  <div className="mb-1 flex justify-between" style={{ color: preset.muted }}>
                    <span>行间距</span>
                    <span className="tabular-nums">{settings.lineHeight.toFixed(1)}</span>
                  </div>
                  <input
                    type="range"
                    min={1.3}
                    max={2.6}
                    step={0.1}
                    value={settings.lineHeight}
                    onChange={(e) => patchSettings({ lineHeight: Number(e.target.value) })}
                    className="w-full"
                  />
                </div>

                <div>
                  <div className="mb-1 flex justify-between" style={{ color: preset.muted }}>
                    <span>段落间距</span>
                    <span className="tabular-nums">{settings.paragraphSpacing}px</span>
                  </div>
                  <input
                    type="range"
                    min={4}
                    max={36}
                    step={2}
                    value={settings.paragraphSpacing}
                    onChange={(e) => patchSettings({ paragraphSpacing: Number(e.target.value) })}
                    className="w-full"
                  />
                </div>

                <div>
                  <div className="mb-1 flex justify-between" style={{ color: preset.muted }}>
                    <span>阅读区域宽度</span>
                    <span className="tabular-nums">{settings.contentWidth}px</span>
                  </div>
                  <input
                    type="range"
                    min={520}
                    max={1080}
                    step={20}
                    value={settings.contentWidth}
                    onChange={(e) => patchSettings({ contentWidth: Number(e.target.value) })}
                    className="w-full"
                  />
                </div>

                <label className="flex items-center justify-between gap-2">
                  <span>启用自定义背景与文字色</span>
                  <input
                    type="checkbox"
                    checked={settings.useCustomColors}
                    onChange={(e) => patchSettings({ useCustomColors: e.target.checked })}
                  />
                </label>

                <div className="grid grid-cols-2 gap-3">
                  <label className="flex items-center justify-between rounded-md border px-2.5 py-1.5" style={{ borderColor: preset.border }}>
                    <span>背景</span>
                    <input
                      type="color"
                      value={settings.customBg}
                      onChange={(e) => patchSettings({ customBg: e.target.value, useCustomColors: true })}
                    />
                  </label>
                  <label className="flex items-center justify-between rounded-md border px-2.5 py-1.5" style={{ borderColor: preset.border }}>
                    <span>文字</span>
                    <input
                      type="color"
                      value={settings.customText}
                      onChange={(e) => patchSettings({ customText: e.target.value, useCustomColors: true })}
                    />
                  </label>
                </div>

                <label className="flex items-center justify-between gap-2">
                  <span>段首缩进两字符</span>
                  <input
                    type="checkbox"
                    checked={settings.textIndent}
                    onChange={(e) => patchSettings({ textIndent: e.target.checked })}
                  />
                </label>

                <label className="flex items-center justify-between gap-2">
                  <span>正文上方展示章节配图</span>
                  <input
                    type="checkbox"
                    checked={settings.showIllustrations}
                    onChange={(e) => patchSettings({ showIllustrations: e.target.checked })}
                  />
                </label>
              </div>
            )}

            {rightPane === 'bookmarks' && (
              <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">
                <button
                  type="button"
                  disabled={!currentChapter}
                  onClick={handleAddBookmark}
                  className="flex w-full items-center justify-center gap-1.5 rounded-md px-3 py-2 text-xs font-medium text-white disabled:opacity-40"
                  style={{ backgroundColor: preset.accent }}
                >
                  <Plus className="h-3.5 w-3.5" />
                  在当前阅读位置添加书签
                </button>
                {bookmarks.length === 0 ? (
                  <p className="py-8 text-center text-xs" style={{ color: preset.muted }}>
                    当前书籍暂无书签
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {bookmarks.map((bm) => (
                      <div
                        key={bm.id}
                        className="rounded-md border p-3"
                        style={{ backgroundColor: bg, borderColor: preset.border }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            const found = chapters.findIndex((c) => c.chapterId === bm.chapterId);
                            goToChapter(found >= 0 ? found : bm.chapterIndex, {
                              scrollTop: bm.scrollTop,
                              scrollRatio: bm.scrollRatio,
                            });
                          }}
                          className="mb-1 block w-full text-left text-xs font-semibold hover:underline"
                        >
                          {bm.chapterTitle}
                        </button>
                        <p className="mb-2 line-clamp-2 text-xs leading-relaxed" style={{ color: preset.muted }}>
                          {bm.excerpt || '（无正文摘录）'}
                        </p>
                        <div className="flex items-center justify-between text-[11px] tabular-nums" style={{ color: preset.muted }}>
                          <span>位置 {Math.round((bm.scrollRatio || 0) * 100)}%</span>
                          <button
                            type="button"
                            onClick={() => handleDeleteBookmark(bm.id)}
                            className="flex items-center gap-1 hover:opacity-75"
                          >
                            <Trash2 className="h-3 w-3" />
                            删除
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {rightPane === 'illustrate' && (
              <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4 text-xs">
                <div className="rounded-md border p-3" style={{ backgroundColor: bg, borderColor: preset.border }}>
                  <div className="mb-1 font-semibold">柏宝绘 (ST-BaiBai-Image)</div>
                  <div className="mb-3" style={{ color: preset.muted }}>{baiBaiStatus.label}</div>
                  <label className="flex items-center justify-between gap-2 border-t pt-2.5" style={{ borderColor: preset.border }}>
                    <span>演示环境挂载模拟接口</span>
                    <input
                      type="checkbox"
                      checked={mockBaiBaiEnabled}
                      onChange={(e) => onToggleMockBaiBai(e.target.checked)}
                    />
                  </label>
                </div>

                <div>
                  <label className="mb-1.5 block" style={{ color: preset.muted }}>场景提示词</label>
                  <textarea
                    rows={4}
                    value={promptText}
                    onChange={(e) => setPromptText(e.target.value)}
                    placeholder="基于当前章节情节描述想生成的插图…"
                    className="w-full rounded-md border p-2.5 text-xs leading-relaxed"
                    style={{ backgroundColor: bg, borderColor: preset.border, color: ink }}
                  />
                </div>

                <div>
                  <label className="mb-1.5 block" style={{ color: preset.muted }}>角色参考（读取自 getCharacters()）</label>
                  <select
                    value={selectedCharId}
                    onChange={(e) => setSelectedCharId(e.target.value)}
                    className="w-full rounded-md border px-2.5 py-2 text-xs"
                    style={{ backgroundColor: bg, borderColor: preset.border, color: ink }}
                  >
                    <option value="">不指定角色</option>
                    {baiBaiChars.map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        {ch.name}
                      </option>
                    ))}
                  </select>
                </div>

                <button
                  type="button"
                  disabled={!baiBaiStatus.available || !currentChapter || generating}
                  onClick={handleGenerateImage}
                  className="w-full rounded-md px-3 py-2 font-medium text-white disabled:opacity-45"
                  style={{ backgroundColor: preset.accent }}
                >
                  {generating ? '生成中…' : '为当前章节生成配图'}
                </button>

                {!baiBaiStatus.available && (
                  <p className="leading-relaxed" style={{ color: preset.muted }}>
                    当前未检测到 globalThis.STBaiBaiImage。柏宝绘属于可选扩展，未安装时小说阅读与导入功能完全不受影响。
                  </p>
                )}

                {genMessage && (
                  <p className="leading-relaxed" style={{ color: preset.muted }}>{genMessage}</p>
                )}

                {illustrations.length > 0 && (
                  <div className="space-y-2.5 border-t pt-3" style={{ borderColor: preset.border }}>
                    <div className="font-medium">本章已关联配图（{illustrations.length}）</div>
                    {illustrations.map((ill) => (
                      <div key={ill.id} className="overflow-hidden rounded-md border" style={{ borderColor: preset.border }}>
                        <img src={ill.dataUrl} alt={ill.prompt} className="aspect-[4/3] w-full object-cover" referrerPolicy="no-referrer" />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Reading progress hairline */}
      <div className="h-[3px] w-full shrink-0" style={{ backgroundColor: preset.border }}>
        <div
          className="h-full transition-[width] duration-150"
          style={{ width: `${scrollPercent}%`, backgroundColor: preset.accent }}
        />
      </div>

      {toast && (
        <div className="fixed bottom-6 left-1/2 z-[60] -translate-x-1/2 rounded-md bg-stone-900 px-4 py-2 text-xs text-stone-100">
          {toast}
        </div>
      )}
    </div>
  );
};
