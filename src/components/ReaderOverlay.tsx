import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Bookmark,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Image as ImageIcon,
  List,
  LocateFixed,
  Maximize2,
  Minus,
  Plus,
  Settings2,
  Sparkles,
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
  generateChapterIllustration,
  getAllBookIllustrations,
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

type DrawerTab = 'toc' | 'settings' | 'gallery' | 'bookmarks' | null;
type SelectionMode = 'context' | 'paragraph' | 'chapter';

const FONT_OPTIONS: Array<{ key: ReaderSettings['fontFamily']; label: string }> = [
  { key: 'serif-cn', label: '衬线宋体' },
  { key: 'kai-cn', label: '楷体' },
  { key: 'sans-cn', label: '无衬线黑体' },
  { key: 'system', label: '系统默认' },
  { key: 'mono', label: '等宽' },
];

const FONT_STACK: Record<ReaderSettings['fontFamily'], string> = {
  'serif-cn': '"Source Serif 4", "Noto Serif SC", "Songti SC", "STSong", Georgia, serif',
  'kai-cn': '"Kaiti SC", "STKaiti", "KaiTi", "Noto Serif SC", Georgia, serif',
  'sans-cn': '"Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
  system: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
  mono: '"IBM Plex Mono", ui-monospace, monospace',
};

interface StepperProps {
  label: string;
  value: number;
  displayValue: string;
  min: number;
  max: number;
  step: number;
  borderColor: string;
  surfaceBg: string;
  mutedColor: string;
  inkColor: string;
  onChange: (next: number) => void;
}

const NumberStepper: React.FC<StepperProps> = ({
  label,
  value,
  displayValue,
  min,
  max,
  step,
  borderColor,
  surfaceBg,
  mutedColor,
  inkColor,
  onChange,
}) => {
  const clamp = (n: number) => {
    const rounded = Math.round(n * 100) / 100;
    return Math.max(min, Math.min(max, rounded));
  };
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-xs" style={{ color: mutedColor }}>
        {label}
      </span>
      <div
        className="flex items-center overflow-hidden rounded-lg border"
        style={{ borderColor, backgroundColor: surfaceBg }}
      >
        <button
          type="button"
          onClick={() => onChange(clamp(value - step))}
          disabled={value <= min}
          className="flex h-8 w-8 items-center justify-center transition-opacity hover:opacity-75 disabled:opacity-30"
          style={{ color: inkColor }}
          aria-label={`减小${label}`}
        >
          <Minus className="h-3.5 w-3.5" />
        </button>
        <span
          className="min-w-[54px] px-1.5 text-center text-xs font-medium tabular-nums"
          style={{ color: inkColor }}
        >
          {displayValue}
        </span>
        <button
          type="button"
          onClick={() => onChange(clamp(value + step))}
          disabled={value >= max}
          className="flex h-8 w-8 items-center justify-center transition-opacity hover:opacity-75 disabled:opacity-30"
          style={{ color: inkColor }}
          aria-label={`增大${label}`}
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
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

  // Immersive overlay controls (hidden by default, toggle on center tap)
  const [menuOpen, setMenuOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>(null);

  const [tocFilter, setTocFilter] = useState('');
  const [jumpValue, setJumpValue] = useState('');

  // Scroll & Slide pagination progress
  const [scrollPercent, setScrollPercent] = useState(0);
  const [slidePage, setSlidePage] = useState(0);
  const [slideTotal, setSlideTotal] = useState(1);

  // Data
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [chapterIllustrations, setChapterIllustrations] = useState<any[]>([]);
  const [allIllustrations, setAllIllustrations] = useState<any[]>([]);
  const [expandedImgIds, setExpandedImgIds] = useState<Record<string, boolean>>({});
  const [lightboxItem, setLightboxItem] = useState<any | null>(null);

  // Selection ("选取正文") modal
  const [selOpen, setSelOpen] = useState(false);
  const [selMode, setSelMode] = useState<SelectionMode>('context');
  const [selAnchorIdx, setSelAnchorIdx] = useState<number>(0);
  const [selIndices, setSelIndices] = useState<Set<number>>(new Set());
  const [selText, setSelText] = useState('');
  const [selCharId, setSelCharId] = useState('');
  const [selGenerating, setSelGenerating] = useState(false);
  const [selStatusMsg, setSelStatusMsg] = useState('');

  const [baiBaiStatus, setBaiBaiStatus] = useState<{ available: boolean; ready: boolean; label: string }>({
    available: false,
    ready: false,
    label: '检测中…',
  });
  const [baiBaiChars, setBaiBaiChars] = useState<Array<{ id: string; name: string }>>([]);

  const [toast, setToast] = useState('');

  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const slideViewportRef = useRef<HTMLDivElement | null>(null);
  const slideTrackRef = useRef<HTMLDivElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const tapTimerRef = useRef<number | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number }>({ time: 0, x: 0, y: 0 });
  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(''), 2600);
  }, []);

  const refreshIllustrations = useCallback(async (chapterId?: string) => {
    const ctx = getSTContext();
    const all = await getAllBookIllustrations(ctx);
    setAllIllustrations(all.filter((i) => Boolean(i.dataUrl)));
    if (chapterId) {
      const chList = await getChapterIllustrations(chapterId, ctx);
      setChapterIllustrations(chList.filter((i) => Boolean(i.dataUrl)));
    } else {
      setChapterIllustrations([]);
    }
  }, []);

  // Load book & restore progress when opened or chat changes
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
    setMenuOpen(false);
    setDrawerTab(null);
    setSelOpen(false);
    setLightboxItem(null);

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
    const ch = extracted[targetIdx];
    refreshIllustrations(ch?.chapterId);

    requestAnimationFrame(() => {
      if (scrollViewportRef.current) {
        scrollViewportRef.current.scrollTop = restoreTop;
        const max = Math.max(0, scrollViewportRef.current.scrollHeight - scrollViewportRef.current.clientHeight);
        setScrollPercent(max > 0 ? Math.round((scrollViewportRef.current.scrollTop / max) * 100) : 100);
      }
    });
  }, [open, revision, refreshIllustrations]);

  const currentChapter = chapters[currentIndex] || null;

  // Paragraph list (preserving original non-empty paragraphs mapped to indices)
  const paragraphs = useMemo(() => {
    if (!currentChapter) return [];
    const rawLines = currentChapter.content.split(/\r?\n/);
    return rawLines.map((text, idx) => ({ idx, text, empty: text.trim().length === 0 }));
  }, [currentChapter]);

  // Refresh chapter illustrations when chapter changes
  useEffect(() => {
    if (!open || !currentChapter) {
      setChapterIllustrations([]);
      return;
    }
    refreshIllustrations(currentChapter.chapterId);
  }, [open, currentChapter, refreshIllustrations]);

  // Refresh ST-BaiBai-Image status when selection modal opens or mock toggle switches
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
  }, [open, mockBaiBaiEnabled, selOpen]);

  // Compute slide pagination total when in slide mode
  const recalcSlidePages = useCallback(() => {
    if (settings.pageTurnMode !== 'slide') return;
    const vp = slideViewportRef.current;
    const track = slideTrackRef.current;
    if (!vp || !track) return;
    const width = Math.max(1, vp.clientWidth);
    const pages = Math.max(1, Math.ceil((track.scrollWidth - 2) / width));
    setSlideTotal(pages);
    setSlidePage((prev) => {
      const next = Math.max(0, Math.min(pages - 1, prev));
      setScrollPercent(pages <= 1 ? 100 : Math.round(((next + 1) / pages) * 100));
      return next;
    });
  }, [settings.pageTurnMode]);

  useEffect(() => {
    if (!open || settings.pageTurnMode !== 'slide') return;
    const id = requestAnimationFrame(recalcSlidePages);
    const onResize = () => recalcSlidePages();
    window.addEventListener('resize', onResize);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener('resize', onResize);
    };
  }, [open, settings.pageTurnMode, settings.fontSize, settings.lineHeight, settings.paragraphSpacing, settings.horizontalPadding, settings.fontFamily, currentIndex, chapterIllustrations, expandedImgIds, recalcSlidePages]);

  const scheduleSave = useCallback(
    (patch: Record<string, any>) => {
      const ctx = getSTContext();
      saveReadingProgress(patch, ctx);
      persistSimNow();
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        saveCurrentChat(ctx).catch(() => {});
        onDataChange();
      }, 650);
    },
    [onDataChange],
  );

  const goToChapter = useCallback(
    (index: number, options?: { scrollTop?: number; scrollRatio?: number | null; paragraphIndex?: number | null; toLastPage?: boolean }) => {
      if (chapters.length === 0) return;
      const clamped = Math.max(0, Math.min(chapters.length - 1, index));
      setCurrentIndex(clamped);
      const ch = chapters[clamped];

      requestAnimationFrame(() => {
        if (settings.pageTurnMode === 'slide') {
          const nextPage = options?.toLastPage ? Math.max(0, slideTotal - 1) : 0;
          setSlidePage(nextPage);
          setTimeout(() => {
            recalcSlidePages();
            if (options?.toLastPage && slideViewportRef.current && slideTrackRef.current) {
              const width = Math.max(1, slideViewportRef.current.clientWidth);
              const pages = Math.max(1, Math.ceil((slideTrackRef.current.scrollWidth - 2) / width));
              setSlideTotal(pages);
              setSlidePage(pages - 1);
              setScrollPercent(100);
            }
          }, 40);
        } else {
          const vp = scrollViewportRef.current;
          if (!vp) return;
          if (typeof options?.paragraphIndex === 'number') {
            const targetEl = vp.querySelector(`[data-p-idx="${options.paragraphIndex}"]`) as HTMLElement | null;
            if (targetEl) {
              targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
              return;
            }
          }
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
    },
    [chapters, settings.pageTurnMode, slideTotal, recalcSlidePages, scheduleSave],
  );

  const flipSlide = useCallback(
    (delta: number) => {
      if (settings.pageTurnMode !== 'slide') return;
      const next = slidePage + delta;
      if (next < 0) {
        if (currentIndex > 0) goToChapter(currentIndex - 1, { toLastPage: true });
        return;
      }
      if (next >= slideTotal) {
        if (currentIndex < chapters.length - 1) goToChapter(currentIndex + 1);
        return;
      }
      setSlidePage(next);
      setScrollPercent(slideTotal <= 1 ? 100 : Math.round(((next + 1) / slideTotal) * 100));
    },
    [settings.pageTurnMode, slidePage, slideTotal, currentIndex, chapters.length, goToChapter],
  );

  // Keyboard shortcuts
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (e.key === 'Escape') {
        if (lightboxItem) setLightboxItem(null);
        else if (selOpen) setSelOpen(false);
        else if (drawerTab) setDrawerTab(null);
        else if (menuOpen) setMenuOpen(false);
        else onClose();
      } else if (e.key === 'ArrowLeft') {
        if (settings.pageTurnMode === 'slide') flipSlide(-1);
        else if (currentIndex > 0) goToChapter(currentIndex - 1);
      } else if (e.key === 'ArrowRight') {
        if (settings.pageTurnMode === 'slide') flipSlide(1);
        else if (currentIndex < chapters.length - 1) goToChapter(currentIndex + 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, lightboxItem, selOpen, drawerTab, menuOpen, onClose, settings.pageTurnMode, flipSlide, currentIndex, chapters.length, goToChapter]);

  const handleScroll = () => {
    const vp = scrollViewportRef.current;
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

  // Build text from selected paragraph indices
  const nonEmptyParagraphs = useMemo(() => paragraphs.filter((p) => !p.empty), [paragraphs]);

  const buildSelectionText = useCallback(
    (indices: Set<number>) => {
      return paragraphs
        .filter((p) => !p.empty && indices.has(p.idx))
        .map((p) => p.text.trim())
        .join('\n\n');
    },
    [paragraphs],
  );

  const applySelectionPreset = useCallback(
    (mode: SelectionMode, anchorIdx: number) => {
      setSelMode(mode);
      const next = new Set<number>();
      if (mode === 'chapter') {
        nonEmptyParagraphs.forEach((p) => next.add(p.idx));
      } else if (mode === 'paragraph') {
        if (paragraphs[anchorIdx] && !paragraphs[anchorIdx].empty) next.add(anchorIdx);
        else if (nonEmptyParagraphs[0]) next.add(nonEmptyParagraphs[0].idx);
      } else {
        const pos = nonEmptyParagraphs.findIndex((p) => p.idx >= anchorIdx);
        const center = pos >= 0 ? pos : 0;
        const start = Math.max(0, center - 1);
        const end = Math.min(nonEmptyParagraphs.length - 1, center + 1);
        for (let i = start; i <= end; i++) next.add(nonEmptyParagraphs[i].idx);
      }
      setSelIndices(next);
      setSelText(buildSelectionText(next));
    },
    [nonEmptyParagraphs, paragraphs, buildSelectionText],
  );

  const openSelectionModal = useCallback(
    (anchorIdx?: number, preselectedNativeText?: string) => {
      if (!currentChapter) return;
      const fallbackIdx = nonEmptyParagraphs[0]?.idx ?? 0;
      const resolvedAnchor = typeof anchorIdx === 'number' ? anchorIdx : fallbackIdx;
      setSelAnchorIdx(resolvedAnchor);
      setSelStatusMsg('');
      setSelOpen(true);

      if (preselectedNativeText && preselectedNativeText.trim().length > 0) {
        setSelMode('paragraph');
        const next = new Set<number>();
        if (paragraphs[resolvedAnchor] && !paragraphs[resolvedAnchor].empty) next.add(resolvedAnchor);
        setSelIndices(next);
        setSelText(preselectedNativeText.trim());
      } else {
        applySelectionPreset('context', resolvedAnchor);
      }
    },
    [currentChapter, nonEmptyParagraphs, paragraphs, applySelectionPreset],
  );

  const toggleParagraphSelection = (pIdx: number) => {
    setSelIndices((prev) => {
      const next = new Set(prev);
      if (next.has(pIdx)) next.delete(pIdx);
      else next.add(pIdx);
      setSelText(buildSelectionText(next));
      return next;
    });
  };

  // Detect paragraph index from DOM event target
  const findParagraphIdxFromTarget = (target: EventTarget | null): number | undefined => {
    if (!(target instanceof HTMLElement)) return undefined;
    const pEl = target.closest('[data-p-idx]') as HTMLElement | null;
    if (!pEl) return undefined;
    const val = Number(pEl.dataset.pIdx);
    return Number.isFinite(val) ? val : undefined;
  };

  // Double-click handler (desktop)
  const handleCanvasDoubleClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, figure, img, input, textarea, select')) return;
    if (tapTimerRef.current) {
      window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = null;
    }
    const nativeText = window.getSelection()?.toString() || '';
    const pIdx = findParagraphIdxFromTarget(e.target);
    openSelectionModal(pIdx, nativeText);
  };

  // Single-click center toggles floating menu; left/right 25% flips page in Slide mode
  const handleCanvasClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, a, figure, img, input, textarea, select')) return;
    if (window.getSelection()?.toString().trim()) return;

    const now = Date.now();
    const last = lastTapRef.current;
    const dist = Math.hypot(e.clientX - last.x, e.clientY - last.y);

    // Manual double-tap support for mobile/touch
    if (now - last.time < 280 && dist < 34) {
      if (tapTimerRef.current) {
        window.clearTimeout(tapTimerRef.current);
        tapTimerRef.current = null;
      }
      lastTapRef.current = { time: 0, x: 0, y: 0 };
      openSelectionModal(findParagraphIdxFromTarget(e.target));
      return;
    }
    lastTapRef.current = { time: now, x: e.clientX, y: e.clientY };

    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const relX = (e.clientX - rect.left) / Math.max(1, rect.width);

    if (tapTimerRef.current) window.clearTimeout(tapTimerRef.current);
    tapTimerRef.current = window.setTimeout(() => {
      tapTimerRef.current = null;
      if (settings.pageTurnMode === 'slide' && !menuOpen && !drawerTab) {
        if (relX < 0.25) {
          flipSlide(-1);
          return;
        }
        if (relX > 0.75) {
          flipSlide(1);
          return;
        }
      }
      setMenuOpen((v) => !v);
    }, 240);
  };

  // Horizontal swipe in Slide mode
  const handleTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    if (!t) return;
    touchStartRef.current = { x: t.clientX, y: t.clientY, time: Date.now() };
  };
  const handleTouchEnd = (e: React.TouchEvent) => {
    if (settings.pageTurnMode !== 'slide' || !touchStartRef.current) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - touchStartRef.current.x;
    const dy = t.clientY - touchStartRef.current.y;
    const dt = Date.now() - touchStartRef.current.time;
    touchStartRef.current = null;
    if (dt < 450 && Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      flipSlide(dx < 0 ? 1 : -1);
    }
  };

  const handleCopySelection = async () => {
    if (!selText.trim()) return;
    try {
      await navigator.clipboard.writeText(selText);
      showToast('已复制选中正文');
    } catch {
      showToast('复制失败，请手动全选文本框');
    }
  };

  const handleBookmarkFromSelection = async () => {
    if (!currentChapter) return;
    const vp = scrollViewportRef.current;
    const max = vp ? Math.max(0, vp.scrollHeight - vp.clientHeight) : 1;
    const ratio = vp && max > 0 ? vp.scrollTop / max : scrollPercent / 100;
    await addBookmark(
      {
        chapterId: currentChapter.chapterId,
        chapterIndex: currentIndex,
        chapterTitle: currentChapter.title,
        scrollTop: vp?.scrollTop || 0,
        scrollRatio: ratio,
        excerpt: selText.trim().slice(0, 96),
      },
      getSTContext(),
    );
    persistSimNow();
    setBookmarks(listBookmarks(getSTContext()));
    onDataChange();
    showToast('已将所选内容加入书签');
  };

  const handleGenerateFromSelection = async () => {
    if (!currentChapter) return;
    const prompt = selText.trim();
    if (!prompt) {
      setSelStatusMsg('请先点击段落或输入提示词内容');
      return;
    }
    const anchorIdx = selIndices.size > 0 ? Math.max(...Array.from(selIndices)) : selAnchorIdx;
    setSelGenerating(true);
    setSelStatusMsg('正在调用 globalThis.STBaiBaiImage.generate()…');
    try {
      await generateChapterIllustration(
        {
          chapterId: currentChapter.chapterId,
          chapterIndex: currentIndex,
          chapterTitle: currentChapter.title,
          paragraphIndex: anchorIdx,
          rawSelection: prompt,
          prompt,
          characterIds: selCharId ? [selCharId] : [],
        },
        {
          onProgress: (info) =>
            setSelStatusMsg(`生成中：${typeof info === 'string' ? info : JSON.stringify(info)}`),
        },
        getSTContext(),
      );
      persistSimNow();
      await refreshIllustrations(currentChapter.chapterId);
      setSelStatusMsg('已生成配图并锚定到所选段落下方（原文未被改动）。');
      onDataChange();
      showToast('配图已插入所选段落下方');
    } catch (err: any) {
      setSelStatusMsg(`生成失败：${err?.message || String(err)}`);
    } finally {
      setSelGenerating(false);
    }
  };

  const handleDeleteBookmark = async (id: string) => {
    await removeBookmark(id, getSTContext());
    persistSimNow();
    setBookmarks(listBookmarks(getSTContext()));
    onDataChange();
    showToast('已删除书签');
  };

  const handleRemoveIllustration = async (chapterId: string, illustrationId: string) => {
    await removeChapterIllustration(chapterId, illustrationId, getSTContext());
    persistSimNow();
    await refreshIllustrations(currentChapter?.chapterId);
    if (lightboxItem?.id === illustrationId) setLightboxItem(null);
    onDataChange();
    showToast('已移除配图');
  };

  const filteredChapters = useMemo(() => {
    const q = tocFilter.trim().toLowerCase();
    return chapters
      .map((ch, idx) => ({ ch, idx }))
      .filter(({ ch }) => !q || ch.title.toLowerCase().includes(q));
  }, [chapters, tocFilter]);

  // Group chapter illustrations by paragraphIndex
  const { anchoredIllustrations, unanchoredIllustrations } = useMemo(() => {
    const map = new Map<number, any[]>();
    const loose: any[] = [];
    for (const ill of chapterIllustrations) {
      if (typeof ill.paragraphIndex === 'number' && ill.paragraphIndex >= 0) {
        const list = map.get(ill.paragraphIndex) || [];
        list.push(ill);
        map.set(ill.paragraphIndex, list);
      } else {
        loose.push(ill);
      }
    }
    return { anchoredIllustrations: map, unanchoredIllustrations: loose };
  }, [chapterIllustrations]);

  if (!open) return null;

  const preset = THEME_PRESETS[settings.theme] || THEME_PRESETS.parchment;
  const bg = settings.useCustomColors ? settings.customBg : preset.bg;
  const ink = settings.useCustomColors ? settings.customText : preset.text;
  const overlayBg = preset.dark ? 'rgba(22, 24, 28, 0.94)' : 'rgba(252, 250, 245, 0.94)';

  const renderIllustrationCard = (ill: any) => {
    const isCollapsed = settings.collapseImages && !expandedImgIds[ill.id];
    if (isCollapsed) {
      return (
        <button
          key={ill.id}
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setExpandedImgIds((prev) => ({ ...prev, [ill.id]: true }));
          }}
          className="my-4 flex w-full items-center justify-between rounded-lg border px-3.5 py-2 text-xs transition-opacity hover:opacity-80"
          style={{ borderColor: preset.border, backgroundColor: preset.surface, color: preset.muted }}
        >
          <span className="flex items-center gap-2 truncate">
            <ImageIcon className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">查看配图：{ill.rawSelection || ill.prompt || '章节插画'}</span>
          </span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0" />
        </button>
      );
    }

    return (
      <figure
        key={ill.id}
        className="my-5 overflow-hidden rounded-xl border"
        style={{ borderColor: preset.border, backgroundColor: preset.surface }}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setLightboxItem(ill);
          }}
          className="group relative block w-full overflow-hidden text-left"
        >
          <img
            src={ill.dataUrl}
            alt={ill.prompt || currentChapter?.title || '章节配图'}
            referrerPolicy="no-referrer"
            className="max-h-[420px] w-full object-cover"
          />
          <span className="absolute right-2.5 top-2.5 flex items-center gap-1 rounded-md bg-black/55 px-2 py-1 text-[11px] text-white opacity-0 transition-opacity group-hover:opacity-100">
            <Maximize2 className="h-3 w-3" />
            放大
          </span>
        </button>
        <figcaption
          className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs"
          style={{ color: preset.muted }}
        >
          <span className="truncate">{ill.rawSelection || ill.prompt || '章节配图'}</span>
          <div className="flex shrink-0 items-center gap-2.5">
            {settings.collapseImages && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setExpandedImgIds((prev) => ({ ...prev, [ill.id]: false }));
                }}
                className="flex items-center gap-0.5 hover:opacity-80"
              >
                <ChevronUp className="h-3.5 w-3.5" />
                收起
              </button>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleRemoveIllustration(ill.chapterId, ill.id);
              }}
              className="hover:opacity-80"
            >
              移除
            </button>
          </div>
        </figcaption>
      </figure>
    );
  };

  const renderArticleContent = () => {
    if (!currentChapter) {
      return (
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
            className="rounded-lg px-5 py-2.5 text-sm font-medium text-white"
            style={{ backgroundColor: preset.accent }}
          >
            导入 TXT 小说
          </button>
        </div>
      );
    }

    return (
      <article
        className="mx-auto w-full select-text"
        style={
          settings.pageTurnMode === 'scroll'
            ? { maxWidth: `${settings.contentWidth}px` }
            : undefined
        }
      >
        <header className="mb-8 pb-5" style={{ borderBottom: `1px solid ${preset.border}` }}>
          <h1
            className="font-semibold leading-snug tracking-tight"
            style={{
              fontFamily: FONT_STACK[settings.fontFamily],
              fontSize: 'clamp(1.45rem, 2.5vw, 1.95rem)',
            }}
          >
            {currentChapter.title}
          </h1>
          <div className="mt-2 flex items-center gap-2 text-xs" style={{ color: preset.muted }}>
            <span>{bookTitle}</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{currentChapter.charCount.toLocaleString()} 字</span>
            <span aria-hidden="true">·</span>
            <span>双击任意段落可选取正文配图</span>
          </div>
        </header>

        {/* Unanchored legacy illustrations at top */}
        {settings.showIllustrations && unanchoredIllustrations.map((ill) => renderIllustrationCard(ill))}

        {/* Verbatim paragraphs + paragraph-anchored illustrations */}
        <div
          style={{
            fontFamily: FONT_STACK[settings.fontFamily],
            fontSize: `${settings.fontSize}px`,
            lineHeight: settings.lineHeight,
          }}
        >
          {paragraphs.map((p) => {
            const anchored = settings.showIllustrations ? anchoredIllustrations.get(p.idx) : undefined;
            if (p.empty) {
              return (
                <div
                  key={p.idx}
                  aria-hidden="true"
                  style={{ height: `${Math.round(settings.paragraphSpacing * 0.6)}px` }}
                />
              );
            }
            return (
              <React.Fragment key={p.idx}>
                <p
                  data-p-idx={p.idx}
                  className="whitespace-pre-wrap break-words"
                  style={{
                    marginBottom: `${settings.paragraphSpacing}px`,
                    textIndent: settings.textIndent ? '2em' : '0',
                  }}
                >
                  {p.text}
                </p>
                {anchored && anchored.map((ill) => renderIllustrationCard(ill))}
              </React.Fragment>
            );
          })}
        </div>

        {/* End-of-chapter quiet switcher */}
        {settings.pageTurnMode === 'scroll' && (
          <footer
            className="mt-14 flex items-center justify-between gap-4 border-t pt-6 pb-8"
            style={{ borderColor: preset.border }}
          >
            <button
              type="button"
              disabled={currentIndex <= 0}
              onClick={(e) => {
                e.stopPropagation();
                goToChapter(currentIndex - 1);
              }}
              className="flex items-center gap-1 rounded-lg border px-4 py-2 text-xs font-medium disabled:opacity-35"
              style={{ borderColor: preset.border }}
            >
              <ChevronLeft className="h-4 w-4" />
              上一章
            </button>
            <span className="text-xs tabular-nums" style={{ color: preset.muted }}>
              本章结束
            </span>
            <button
              type="button"
              disabled={currentIndex >= chapters.length - 1}
              onClick={(e) => {
                e.stopPropagation();
                goToChapter(currentIndex + 1);
              }}
              className="flex items-center gap-1 rounded-lg border px-4 py-2 text-xs font-medium disabled:opacity-35"
              style={{ borderColor: preset.border }}
            >
              下一章
              <ChevronRight className="h-4 w-4" />
            </button>
          </footer>
        )}
      </article>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 overflow-hidden"
      style={{ backgroundColor: bg, color: ink }}
      role="dialog"
      aria-modal="true"
      aria-label="沉浸小说阅读器"
    >
      {/* Fullscreen Reading Canvas (no permanent top bar) */}
      {settings.pageTurnMode === 'scroll' ? (
        <div
          ref={scrollViewportRef}
          onScroll={handleScroll}
          onClick={handleCanvasClick}
          onDoubleClick={handleCanvasDoubleClick}
          className="h-full w-full overflow-y-auto pt-10 pb-14"
          style={{
            paddingLeft: `${settings.horizontalPadding}px`,
            paddingRight: `${settings.horizontalPadding}px`,
          }}
        >
          {renderArticleContent()}
        </div>
      ) : (
        <div
          ref={slideViewportRef}
          onClick={handleCanvasClick}
          onDoubleClick={handleCanvasDoubleClick}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
          className="h-full w-full overflow-hidden pt-9 pb-12"
        >
          <div
            ref={slideTrackRef}
            className="h-full transition-transform duration-300 ease-out"
            style={{
              columnWidth: `calc(100vw - ${settings.horizontalPadding * 2}px)`,
              columnGap: `${settings.horizontalPadding * 2}px`,
              paddingLeft: `${settings.horizontalPadding}px`,
              paddingRight: `${settings.horizontalPadding}px`,
              transform: `translateX(-${slidePage * 100}vw)`,
            }}
          >
            {renderArticleContent()}
          </div>
        </div>
      )}

      {/* Subtle Bottom Status Line */}
      <div
        className="pointer-events-none fixed inset-x-0 bottom-0 z-10 flex h-8 items-center justify-between px-5 text-[11px] tabular-nums"
        style={{ color: preset.muted }}
      >
        <span className="max-w-[55%] truncate">{currentChapter?.title || bookTitle}</span>
        <span>
          {chapters.length > 0
            ? settings.pageTurnMode === 'slide'
              ? `第 ${slidePage + 1} / ${slideTotal} 页 · ${currentIndex + 1}/${chapters.length}`
              : `${currentIndex + 1} / ${chapters.length} · ${scrollPercent}%`
            : ''}
        </span>
      </div>

      {/* Floating Top Bar (tap center to show/hide) */}
      <header
        className={`fixed inset-x-0 top-0 z-30 flex h-14 items-center justify-between gap-2 px-3.5 backdrop-blur-md transition-transform duration-200 ${
          menuOpen ? 'translate-y-0' : '-translate-y-full'
        }`}
        style={{
          backgroundColor: overlayBg,
          borderBottom: `1px solid ${preset.border}`,
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-opacity hover:opacity-75"
            aria-label="退出阅读器"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0">
            <div className="truncate font-editorial text-sm font-semibold leading-tight">{bookTitle}</div>
            <div className="truncate text-[11px]" style={{ color: preset.muted }}>
              {currentChapter?.title || '暂无章节'}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              setDrawerTab('bookmarks');
            }}
            className="flex h-9 items-center gap-1 rounded-lg px-2.5 text-xs transition-opacity hover:opacity-75"
            title="书签"
          >
            <Bookmark className="h-4 w-4" />
            <span className="hidden sm:inline">书签</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenImport();
            }}
            className="flex h-9 items-center gap-1 rounded-lg px-2.5 text-xs transition-opacity hover:opacity-75"
            title="导入 TXT"
          >
            <Upload className="h-4 w-4" />
            <span className="hidden sm:inline">导入</span>
          </button>
        </div>
      </header>

      {/* Floating Bottom Bar (yuedu chapter slider + 4-action grid) */}
      <footer
        className={`fixed inset-x-0 bottom-0 z-30 backdrop-blur-md transition-transform duration-200 ${
          menuOpen ? 'translate-y-0' : 'translate-y-full'
        }`}
        style={{
          backgroundColor: overlayBg,
          borderTop: `1px solid ${preset.border}`,
        }}
      >
        <div className="mx-auto max-w-2xl px-4 pt-3 pb-2">
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={currentIndex <= 0}
              onClick={() => goToChapter(currentIndex - 1)}
              className="shrink-0 text-xs disabled:opacity-35"
            >
              上一章
            </button>
            <input
              type="range"
              min={0}
              max={Math.max(0, chapters.length - 1)}
              value={currentIndex}
              onChange={(e) => goToChapter(Number(e.target.value))}
              className="w-full accent-current"
              style={{ color: preset.accent }}
              aria-label="章节进度"
            />
            <button
              type="button"
              disabled={currentIndex >= chapters.length - 1}
              onClick={() => goToChapter(currentIndex + 1)}
              className="shrink-0 text-xs disabled:opacity-35"
            >
              下一章
            </button>
          </div>
        </div>

        <div
          className="mx-auto grid max-w-2xl grid-cols-4 border-t px-2 py-1.5"
          style={{ borderColor: preset.border }}
        >
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              setDrawerTab('toc');
            }}
            className="flex flex-col items-center gap-1 rounded-lg py-1.5 text-[11px] transition-opacity hover:opacity-75"
          >
            <List className="h-[18px] w-[18px]" />
            <span>目录</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              openSelectionModal();
            }}
            className="flex flex-col items-center gap-1 rounded-lg py-1.5 text-[11px] transition-opacity hover:opacity-75"
            style={{ color: preset.accent }}
          >
            <Sparkles className="h-[18px] w-[18px]" />
            <span>生图</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              setDrawerTab('settings');
            }}
            className="flex flex-col items-center gap-1 rounded-lg py-1.5 text-[11px] transition-opacity hover:opacity-75"
          >
            <Settings2 className="h-[18px] w-[18px]" />
            <span>设置</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              setDrawerTab('gallery');
            }}
            className="flex flex-col items-center gap-1 rounded-lg py-1.5 text-[11px] transition-opacity hover:opacity-75"
          >
            <ImageIcon className="h-[18px] w-[18px]" />
            <span>图库 ({allIllustrations.length})</span>
          </button>
        </div>
      </footer>

      {/* Drawer / Bottom Sheet Backdrop */}
      {drawerTab && (
        <div
          className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[1px]"
          onClick={() => setDrawerTab(null)}
        />
      )}

      {/* Slide-in Drawer (Right on desktop, Bottom sheet on mobile) */}
      {drawerTab && (
        <aside
          className="fixed inset-x-0 bottom-0 z-40 flex max-h-[78vh] flex-col rounded-t-2xl border-t shadow-2xl md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:w-96 md:rounded-none md:border-l md:border-t-0"
          style={{
            backgroundColor: preset.surface,
            borderColor: preset.border,
            color: ink,
          }}
        >
          <div
            className="flex shrink-0 items-center justify-between border-b px-4 py-3.5"
            style={{ borderColor: preset.border }}
          >
            <span className="text-sm font-semibold">
              {drawerTab === 'toc'
                ? `章节目录（${chapters.length}）`
                : drawerTab === 'settings'
                  ? '排版与阅读设置'
                  : drawerTab === 'gallery'
                    ? `全书图库（${allIllustrations.length}）`
                    : `书签（${bookmarks.length}）`}
            </span>
            <button
              type="button"
              onClick={() => setDrawerTab(null)}
              className="flex h-8 w-8 items-center justify-center rounded-lg hover:opacity-75"
              aria-label="关闭面板"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {drawerTab === 'toc' && (
            <>
              <div className="flex flex-col gap-2 p-3">
                <input
                  type="search"
                  value={tocFilter}
                  onChange={(e) => setTocFilter(e.target.value)}
                  placeholder="搜索章节标题…"
                  className="w-full rounded-lg border px-3 py-2 text-xs focus:outline-none"
                  style={{ backgroundColor: bg, borderColor: preset.border, color: ink }}
                />
                <div className="flex gap-1.5">
                  <input
                    type="number"
                    min={1}
                    max={Math.max(1, chapters.length)}
                    value={jumpValue}
                    onChange={(e) => setJumpValue(e.target.value)}
                    placeholder="输入章序"
                    className="w-full rounded-lg border px-3 py-1.5 text-xs tabular-nums focus:outline-none"
                    style={{ backgroundColor: bg, borderColor: preset.border, color: ink }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const n = Number(jumpValue);
                      if (n >= 1) {
                        goToChapter(n - 1);
                        setDrawerTab(null);
                      }
                    }}
                    className="shrink-0 rounded-lg border px-3.5 py-1.5 text-xs"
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
                      setDrawerTab(null);
                    }}
                    className="block w-full truncate rounded-lg px-3 py-2.5 text-left text-xs transition-colors"
                    style={{
                      color: idx === currentIndex ? preset.accent : ch.chapterType === 'volume' ? preset.muted : ink,
                      fontWeight: idx === currentIndex || ch.chapterType === 'volume' ? 600 : 400,
                      backgroundColor: idx === currentIndex ? (preset.dark ? 'rgba(201,147,102,0.14)' : 'rgba(132,58,36,0.09)') : 'transparent',
                    }}
                  >
                    {idx + 1}. {ch.title}
                  </button>
                ))}
                {filteredChapters.length === 0 && (
                  <p className="py-8 text-center text-xs" style={{ color: preset.muted }}>
                    未找到匹配章节
                  </p>
                )}
              </nav>
            </>
          )}

          {drawerTab === 'settings' && (
            <div className="flex-1 space-y-5 overflow-y-auto p-4 text-xs">
              {/* Page turn mode */}
              <div>
                <div className="mb-2" style={{ color: preset.muted }}>
                  翻页模式
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      { key: 'scroll', label: '上下滚动' },
                      { key: 'slide', label: '左右翻页' },
                    ] as const
                  ).map((mode) => (
                    <button
                      key={mode.key}
                      type="button"
                      onClick={() => {
                        patchSettings({ pageTurnMode: mode.key });
                        setSlidePage(0);
                      }}
                      className="rounded-lg border py-2 text-xs font-medium transition-colors"
                      style={{
                        borderColor: settings.pageTurnMode === mode.key ? preset.accent : preset.border,
                        color: settings.pageTurnMode === mode.key ? preset.accent : ink,
                        backgroundColor: settings.pageTurnMode === mode.key ? bg : 'transparent',
                      }}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 9 yuedu Theme Swatches */}
              <div>
                <div className="mb-2" style={{ color: preset.muted }}>
                  纸张与夜间主题（9 款）
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {Object.entries(THEME_PRESETS).map(([key, t]) => {
                    const active = settings.theme === key && !settings.useCustomColors;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => patchSettings({ theme: key as ReaderSettings['theme'], useCustomColors: false })}
                        className="flex items-center justify-center rounded-lg border py-2 text-xs font-medium transition-all"
                        style={{
                          backgroundColor: t.bg,
                          color: t.text,
                          borderColor: active ? t.accent : t.border,
                          boxShadow: active ? `0 0 0 1px ${t.accent}` : 'none',
                        }}
                      >
                        {t.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Fonts */}
              <div>
                <div className="mb-2" style={{ color: preset.muted }}>
                  正文字体
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {FONT_OPTIONS.map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => patchSettings({ fontFamily: opt.key })}
                      className="rounded-lg border px-2 py-2 text-xs transition-colors"
                      style={{
                        borderColor: settings.fontFamily === opt.key ? preset.accent : preset.border,
                        color: settings.fontFamily === opt.key ? preset.accent : ink,
                        backgroundColor: settings.fontFamily === opt.key ? bg : 'transparent',
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Steppers */}
              <div className="space-y-3 border-t pt-4" style={{ borderColor: preset.border }}>
                <NumberStepper
                  label="字号"
                  value={settings.fontSize}
                  displayValue={`${settings.fontSize}px`}
                  min={14}
                  max={32}
                  step={1}
                  borderColor={preset.border}
                  surfaceBg={bg}
                  mutedColor={preset.muted}
                  inkColor={ink}
                  onChange={(fontSize) => patchSettings({ fontSize })}
                />
                <NumberStepper
                  label="行高"
                  value={settings.lineHeight}
                  displayValue={settings.lineHeight.toFixed(1)}
                  min={1.3}
                  max={2.6}
                  step={0.1}
                  borderColor={preset.border}
                  surfaceBg={bg}
                  mutedColor={preset.muted}
                  inkColor={ink}
                  onChange={(lineHeight) => patchSettings({ lineHeight })}
                />
                <NumberStepper
                  label="段间距"
                  value={settings.paragraphSpacing}
                  displayValue={`${settings.paragraphSpacing}px`}
                  min={4}
                  max={36}
                  step={2}
                  borderColor={preset.border}
                  surfaceBg={bg}
                  mutedColor={preset.muted}
                  inkColor={ink}
                  onChange={(paragraphSpacing) => patchSettings({ paragraphSpacing })}
                />
                <NumberStepper
                  label="版心宽度"
                  value={settings.contentWidth}
                  displayValue={`${settings.contentWidth}px`}
                  min={520}
                  max={1080}
                  step={20}
                  borderColor={preset.border}
                  surfaceBg={bg}
                  mutedColor={preset.muted}
                  inkColor={ink}
                  onChange={(contentWidth) => patchSettings({ contentWidth })}
                />
                <NumberStepper
                  label="左右边距"
                  value={settings.horizontalPadding}
                  displayValue={`${settings.horizontalPadding}px`}
                  min={12}
                  max={64}
                  step={4}
                  borderColor={preset.border}
                  surfaceBg={bg}
                  mutedColor={preset.muted}
                  inkColor={ink}
                  onChange={(horizontalPadding) => patchSettings({ horizontalPadding })}
                />
              </div>

              {/* Toggles */}
              <div className="space-y-3 border-t pt-4" style={{ borderColor: preset.border }}>
                <label className="flex items-center justify-between gap-2">
                  <span>段首缩进两字符</span>
                  <input
                    type="checkbox"
                    checked={settings.textIndent}
                    onChange={(e) => patchSettings({ textIndent: e.target.checked })}
                  />
                </label>
                <label className="flex items-center justify-between gap-2">
                  <span>正文中展示关联配图</span>
                  <input
                    type="checkbox"
                    checked={settings.showIllustrations}
                    onChange={(e) => patchSettings({ showIllustrations: e.target.checked })}
                  />
                </label>
                <label className="flex items-center justify-between gap-2">
                  <span>默认折叠配图（防剧透/省视野）</span>
                  <input
                    type="checkbox"
                    checked={settings.collapseImages}
                    onChange={(e) => patchSettings({ collapseImages: e.target.checked })}
                  />
                </label>
                <label className="flex items-center justify-between gap-2">
                  <span>启用自定义背景与文字色</span>
                  <input
                    type="checkbox"
                    checked={settings.useCustomColors}
                    onChange={(e) => patchSettings({ useCustomColors: e.target.checked })}
                  />
                </label>
                {settings.useCustomColors && (
                  <div className="grid grid-cols-2 gap-2.5">
                    <label
                      className="flex items-center justify-between rounded-lg border px-2.5 py-1.5"
                      style={{ borderColor: preset.border }}
                    >
                      <span>背景</span>
                      <input
                        type="color"
                        value={settings.customBg}
                        onChange={(e) => patchSettings({ customBg: e.target.value, useCustomColors: true })}
                      />
                    </label>
                    <label
                      className="flex items-center justify-between rounded-lg border px-2.5 py-1.5"
                      style={{ borderColor: preset.border }}
                    >
                      <span>文字</span>
                      <input
                        type="color"
                        value={settings.customText}
                        onChange={(e) => patchSettings({ customText: e.target.value, useCustomColors: true })}
                      />
                    </label>
                  </div>
                )}
              </div>
            </div>
          )}

          {drawerTab === 'gallery' && (
            <div className="flex-1 overflow-y-auto p-4">
              {allIllustrations.length === 0 ? (
                <div className="py-12 text-center text-xs" style={{ color: preset.muted }}>
                  <ImageIcon className="mx-auto mb-2.5 h-7 w-7 opacity-40" />
                  <p>全书暂无关联配图</p>
                  <p className="mt-1 opacity-80">双击任意段落或点击底部「生图」即可生成</p>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  {allIllustrations.map((ill) => (
                    <div
                      key={ill.id}
                      className="overflow-hidden rounded-xl border"
                      style={{ backgroundColor: bg, borderColor: preset.border }}
                    >
                      <button
                        type="button"
                        onClick={() => setLightboxItem(ill)}
                        className="block w-full"
                      >
                        <img
                          src={ill.dataUrl}
                          alt={ill.prompt || ill.chapterTitle}
                          className="aspect-[4/3] w-full object-cover"
                          referrerPolicy="no-referrer"
                        />
                      </button>
                      <div className="space-y-1.5 p-2 text-[11px]">
                        <div className="truncate font-medium">{ill.chapterTitle}</div>
                        <div className="flex items-center justify-between" style={{ color: preset.muted }}>
                          <button
                            type="button"
                            onClick={() => {
                              const found = chapters.findIndex((c) => c.chapterId === ill.chapterId);
                              goToChapter(found >= 0 ? found : ill.chapterIndex || 0, {
                                paragraphIndex: ill.paragraphIndex,
                              });
                              setDrawerTab(null);
                            }}
                            className="flex items-center gap-0.5 font-medium hover:opacity-80"
                            style={{ color: preset.accent }}
                          >
                            <LocateFixed className="h-3 w-3" />
                            定位
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemoveIllustration(ill.chapterId, ill.id)}
                            className="hover:opacity-80"
                          >
                            移除
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {drawerTab === 'bookmarks' && (
            <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">
              <button
                type="button"
                disabled={!currentChapter}
                onClick={async () => {
                  if (!currentChapter) return;
                  const vp = scrollViewportRef.current;
                  const max = vp ? Math.max(0, vp.scrollHeight - vp.clientHeight) : 1;
                  const ratio = vp && max > 0 ? vp.scrollTop / max : scrollPercent / 100;
                  const firstLine = nonEmptyParagraphs[0]?.text.slice(0, 88) || '';
                  await addBookmark(
                    {
                      chapterId: currentChapter.chapterId,
                      chapterIndex: currentIndex,
                      chapterTitle: currentChapter.title,
                      scrollTop: vp?.scrollTop || 0,
                      scrollRatio: ratio,
                      excerpt: firstLine,
                    },
                    getSTContext(),
                  );
                  persistSimNow();
                  setBookmarks(listBookmarks(getSTContext()));
                  onDataChange();
                  showToast('已添加书签');
                }}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium text-white disabled:opacity-40"
                style={{ backgroundColor: preset.accent }}
              >
                <Plus className="h-3.5 w-3.5" />
                在当前章节添加书签
              </button>

              {bookmarks.length === 0 ? (
                <p className="py-10 text-center text-xs" style={{ color: preset.muted }}>
                  当前书籍暂无书签
                </p>
              ) : (
                <div className="space-y-2.5">
                  {bookmarks.map((bm) => (
                    <div
                      key={bm.id}
                      className="rounded-xl border p-3"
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
                          setDrawerTab(null);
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
        </aside>
      )}

      {/* Selection Modal ("选取正文") — double-click / double-tap or bottom "生图" */}
      {selOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 p-0 sm:items-center sm:p-4">
          <div
            className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-t-2xl border shadow-2xl sm:rounded-2xl"
            style={{ backgroundColor: preset.surface, borderColor: preset.border, color: ink }}
          >
            <div
              className="flex shrink-0 items-center justify-between border-b px-4 py-3.5"
              style={{ borderColor: preset.border }}
            >
              <div>
                <h2 className="text-sm font-semibold">选取正文</h2>
                <p className="text-[11px]" style={{ color: preset.muted }}>
                  点选段落增减范围，可复制、加书签或发送给柏宝绘生成配图
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-lg hover:opacity-75"
                aria-label="关闭选取正文"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
              {/* Preset pills */}
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { key: 'context', label: '上下文范围' },
                    { key: 'paragraph', label: '当前段' },
                    { key: 'chapter', label: '全章' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => applySelectionPreset(item.key, selAnchorIdx)}
                    className="rounded-lg border py-1.5 text-xs font-medium"
                    style={{
                      borderColor: selMode === item.key ? preset.accent : preset.border,
                      color: selMode === item.key ? preset.accent : ink,
                      backgroundColor: selMode === item.key ? bg : 'transparent',
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {/* Clickable paragraph units */}
              <div
                className="max-h-40 space-y-1.5 overflow-y-auto rounded-xl border p-2.5"
                style={{ backgroundColor: bg, borderColor: preset.border }}
              >
                {nonEmptyParagraphs.map((p) => {
                  const selected = selIndices.has(p.idx);
                  return (
                    <button
                      key={p.idx}
                      type="button"
                      onClick={() => toggleParagraphSelection(p.idx)}
                      className="block w-full rounded-lg border px-2.5 py-2 text-left text-xs leading-relaxed transition-colors"
                      style={{
                        borderColor: selected ? preset.accent : 'transparent',
                        backgroundColor: selected
                          ? preset.dark
                            ? 'rgba(201,147,102,0.16)'
                            : 'rgba(132,58,36,0.09)'
                          : 'transparent',
                      }}
                    >
                      {p.text.slice(0, 120)}
                      {p.text.length > 120 ? '…' : ''}
                    </button>
                  );
                })}
              </div>

              {/* Editable selected text / prompt */}
              <div>
                <div className="mb-1 flex items-center justify-between" style={{ color: preset.muted }}>
                  <span>已选内容 / 提示词（可直接编辑）</span>
                  <span className="tabular-nums">{selText.length} 字</span>
                </div>
                <textarea
                  rows={4}
                  value={selText}
                  onChange={(e) => setSelText(e.target.value)}
                  className="w-full rounded-lg border p-2.5 text-xs leading-relaxed focus:outline-none"
                  style={{ backgroundColor: bg, borderColor: preset.border, color: ink }}
                />
              </div>

              {/* BaiBai-Image connector */}
              <div
                className="space-y-2.5 rounded-xl border p-3"
                style={{ backgroundColor: bg, borderColor: preset.border }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold">柏宝绘 (ST-BaiBai-Image)</div>
                    <div className="text-[11px]" style={{ color: preset.muted }}>
                      {baiBaiStatus.label}
                    </div>
                  </div>
                  <label className="flex shrink-0 items-center gap-1.5 text-[11px]">
                    <span>演示模拟</span>
                    <input
                      type="checkbox"
                      checked={mockBaiBaiEnabled}
                      onChange={(e) => onToggleMockBaiBai(e.target.checked)}
                    />
                  </label>
                </div>

                {baiBaiChars.length > 0 && (
                  <select
                    value={selCharId}
                    onChange={(e) => setSelCharId(e.target.value)}
                    className="w-full rounded-lg border px-2.5 py-1.5 text-xs"
                    style={{ backgroundColor: preset.surface, borderColor: preset.border, color: ink }}
                  >
                    <option value="">不指定角色参考</option>
                    {baiBaiChars.map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        {ch.name}
                      </option>
                    ))}
                  </select>
                )}

                {selStatusMsg && (
                  <p className="text-[11px] leading-relaxed" style={{ color: preset.muted }}>
                    {selStatusMsg}
                  </p>
                )}
              </div>
            </div>

            <div
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-4 py-3"
              style={{ borderColor: preset.border }}
            >
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleCopySelection}
                  className="flex items-center gap-1 rounded-lg border px-3 py-2 text-xs hover:opacity-80"
                  style={{ borderColor: preset.border }}
                >
                  <Copy className="h-3.5 w-3.5" />
                  复制
                </button>
                <button
                  type="button"
                  onClick={handleBookmarkFromSelection}
                  className="flex items-center gap-1 rounded-lg border px-3 py-2 text-xs hover:opacity-80"
                  style={{ borderColor: preset.border }}
                >
                  <Bookmark className="h-3.5 w-3.5" />
                  加书签
                </button>
              </div>
              <button
                type="button"
                disabled={!baiBaiStatus.available || selGenerating}
                onClick={handleGenerateFromSelection}
                className="flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-medium text-white disabled:opacity-45"
                style={{ backgroundColor: preset.accent }}
              >
                <Sparkles className="h-3.5 w-3.5" />
                {selGenerating ? '生成中…' : '发送到柏宝绘生图'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Fullscreen Lightbox */}
      {lightboxItem && (
        <div
          className="fixed inset-0 z-[60] flex flex-col items-center justify-center bg-black/90 p-4"
          onClick={() => setLightboxItem(null)}
        >
          <button
            type="button"
            onClick={() => setLightboxItem(null)}
            className="absolute right-4 top-4 flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
            aria-label="关闭大图"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={lightboxItem.dataUrl}
            alt={lightboxItem.prompt || ''}
            referrerPolicy="no-referrer"
            onClick={(e) => e.stopPropagation()}
            className="max-h-[78vh] max-w-full rounded-lg object-contain"
          />
          <p
            onClick={(e) => e.stopPropagation()}
            className="mt-3 max-w-2xl text-center text-xs leading-relaxed text-white/80"
          >
            {lightboxItem.rawSelection || lightboxItem.prompt}
          </p>
        </div>
      )}

      {toast && (
        <div className="fixed bottom-14 left-1/2 z-[70] -translate-x-1/2 rounded-lg bg-stone-900/90 px-4 py-2 text-xs text-stone-100">
          {toast}
        </div>
      )}
    </div>
  );
};
