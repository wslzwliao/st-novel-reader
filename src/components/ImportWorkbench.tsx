import React, { useRef, useState } from 'react';
import { FileText, Merge, Scissors, Trash2, Upload } from 'lucide-react';
import {
  DEFAULT_CHAPTER_PATTERNS,
  mergeChapterWithNext,
  removePreviewChapter,
  renameChapter,
  splitChapterAtOffset,
  type ParsedChapter,
} from '@/st-novel-reader/modules/chapter-parser.js';
import {
  buildImportPreview,
  commitImportToChat,
  detectDuplicateImport,
  loadTxtSource,
} from '@/st-novel-reader/modules/importer.js';
import { getSTContext } from '@/st-novel-reader/modules/storage.js';
import { SAMPLE_NOVEL_TXT, persistSimNow } from '../lib/stSimulator';

interface ImportWorkbenchProps {
  activeChatName: string;
  onImportComplete: () => void;
}

export const ImportWorkbench: React.FC<ImportWorkbenchProps> = ({ activeChatName, onImportComplete }) => {
  const [fileName, setFileName] = useState('');
  const [encoding, setEncoding] = useState('auto');
  const [detectedEncoding, setDetectedEncoding] = useState('');
  const [rawBytes, setRawBytes] = useState<Uint8Array | null>(null);
  const [sourceHash, setSourceHash] = useState('');
  const [bookTitle, setBookTitle] = useState('');
  const [customRegex, setCustomRegex] = useState('');
  const [chapters, setChapters] = useState<ParsedChapter[]>([]);
  const [parseError, setParseError] = useState<string | null>(null);
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [progress, setProgress] = useState<{ current: number; total: number; percent: number; title?: string } | null>(null);
  const [resultMsg, setResultMsg] = useState<string | null>(null);
  const [commitError, setCommitError] = useState<string | null>(null);

  // Manual cursor-based split editor state
  const [splitIndex, setSplitIndex] = useState<number | null>(null);
  const [splitOffset, setSplitOffset] = useState(0);
  const [splitNewTitle, setSplitNewTitle] = useState('');
  const splitAreaRef = useRef<HTMLTextAreaElement | null>(null);

  const reparseFromBytes = async (bytes: Uint8Array, name: string, enc: string, regex: string) => {
    setCommitError(null);
    setResultMsg(null);
    const loaded = await loadTxtSource(bytes, enc, name);
    const preview = buildImportPreview(loaded.text, {
      patterns: DEFAULT_CHAPTER_PATTERNS,
      customRegex: regex,
    });
    setFileName(loaded.fileName);
    setDetectedEncoding(loaded.encoding);
    setSourceHash(loaded.sourceHash);
    setChapters(preview.chapters);
    setParseError(preview.error);
    if (!bookTitle) setBookTitle(loaded.suggestedTitle);
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const loaded = await loadTxtSource(file, encoding);
      const preview = buildImportPreview(loaded.text, {
        patterns: DEFAULT_CHAPTER_PATTERNS,
        customRegex,
      });
      setRawBytes(loaded.bytes);
      setFileName(loaded.fileName);
      setDetectedEncoding(loaded.encoding);
      setSourceHash(loaded.sourceHash);
      setBookTitle(loaded.suggestedTitle);
      setChapters(preview.chapters);
      setParseError(preview.error);
      setResultMsg(null);
      setCommitError(null);
    } catch (err: any) {
      setParseError(err?.message || String(err));
    }
  };

  const handleLoadSample = async () => {
    const bytes = new TextEncoder().encode(SAMPLE_NOVEL_TXT);
    setRawBytes(bytes);
    setBookTitle('雾山灯影录（测试导入）');
    await reparseFromBytes(bytes, '雾山灯影录_测试.txt', 'auto', customRegex);
  };

  const handleOpenSplit = (idx: number) => {
    const ch = chapters[idx];
    if (!ch) return;
    const mid = Math.floor(ch.content.length / 2);
    setSplitIndex(idx);
    setSplitOffset(mid);
    setSplitNewTitle('');
    requestAnimationFrame(() => {
      if (splitAreaRef.current) {
        splitAreaRef.current.focus();
        splitAreaRef.current.setSelectionRange(mid, mid);
      }
    });
  };

  const handleConfirmImport = async () => {
    if (chapters.length === 0) return;
    setCommitError(null);
    setResultMsg(null);
    setProgress({ current: 0, total: chapters.length, percent: 5, title: '准备导入…' });
    try {
      const res = await commitImportToChat(
        {
          chapters,
          bookTitle: bookTitle.trim() || fileName.replace(/\.txt$/i, '') || '未命名书籍',
          sourceFileName: fileName,
          sourceEncoding: detectedEncoding || encoding,
          sourceHash,
          skipDuplicates,
          allowDuplicateConfirm: !skipDuplicates,
        },
        (p) => setProgress(p),
        getSTContext(),
      );
      persistSimNow();
      setResultMsg(
        `导入完成：已写入 ${res.importedCount} 章到「${activeChatName}」，跳过重复 ${res.skippedCount} 章，正文哈希校验${res.integrityVerified ? '全部通过' : '发现差异'}。`,
      );
      onImportComplete();
    } catch (err: any) {
      setCommitError(err?.message || String(err));
      setProgress(null);
    }
  };

  const dupInfo = chapters.length > 0 ? detectDuplicateImport(chapters, sourceHash, getSTContext()) : null;
  const totalChars = chapters.reduce((sum, ch) => sum + ch.charCount, 0);

  return (
    <section className="mx-auto max-w-5xl px-6 py-10">
      <div className="mb-8 border-b border-[var(--paper-border)] pb-6">
        <h1 className="font-editorial text-3xl font-semibold tracking-tight">TXT 小说导入与章节预览</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[var(--paper-muted)]">
          当前目标角色聊天：<span className="font-medium text-[var(--paper-ink)]">{activeChatName}</span>。导入过程直接调用扩展核心模块 <span className="font-code text-xs">chapter-parser.js</span> 与 <span className="font-code text-xs">importer.js</span>，确认前不会改动任何聊天记录。
        </p>
      </div>

      {/* Upload & Rule Controls */}
      <div className="grid grid-cols-1 gap-4 border-b border-[var(--paper-border)] pb-8 md:grid-cols-12">
        <div className="md:col-span-5">
          <label className="mb-1.5 block text-xs text-[var(--paper-muted)]">选择本地 TXT 文件</label>
          <div className="flex items-center gap-2">
            <label className="flex cursor-pointer items-center gap-2 rounded-md border border-[var(--paper-border)] bg-[var(--paper-surface)] px-4 py-2 text-xs font-medium hover:opacity-85 whitespace-nowrap">
              <Upload className="h-3.5 w-3.5" />
              选择文件
              <input type="file" accept=".txt,text/plain" onChange={handleFileChange} className="hidden" />
            </label>
            <button
              type="button"
              onClick={handleLoadSample}
              className="flex items-center gap-1.5 rounded-md border border-[var(--paper-border)] px-3.5 py-2 text-xs hover:bg-[var(--paper-surface)] whitespace-nowrap"
            >
              <FileText className="h-3.5 w-3.5" />
              载入示例 TXT
            </button>
          </div>
        </div>

        <div className="md:col-span-3">
          <label className="mb-1.5 block text-xs text-[var(--paper-muted)]">文件编码</label>
          <select
            value={encoding}
            onChange={(e) => {
              const next = e.target.value;
              setEncoding(next);
              if (rawBytes) reparseFromBytes(rawBytes, fileName, next, customRegex);
            }}
            className="w-full rounded-md border border-[var(--paper-border)] bg-[var(--paper-bg)] px-3 py-2 text-xs"
          >
            <option value="auto">自动检测（UTF-8 / GBK / Big5）</option>
            <option value="utf-8">UTF-8</option>
            <option value="gb18030">GB18030</option>
            <option value="gbk">GBK</option>
            <option value="big5">Big5</option>
            <option value="utf-16le">UTF-16LE</option>
          </select>
        </div>

        <div className="md:col-span-4">
          <label className="mb-1.5 block text-xs text-[var(--paper-muted)]">书籍名称（仅写入 metadata）</label>
          <input
            type="text"
            value={bookTitle}
            onChange={(e) => setBookTitle(e.target.value)}
            placeholder="默认取文件名"
            className="w-full rounded-md border border-[var(--paper-border)] bg-[var(--paper-bg)] px-3 py-2 text-xs"
          />
        </div>

        <div className="md:col-span-10">
          <label className="mb-1.5 block text-xs text-[var(--paper-muted)]">自定义章节标题正则（留空使用内置多规则）</label>
          <input
            type="text"
            value={customRegex}
            onChange={(e) => setCustomRegex(e.target.value)}
            placeholder="例如：^\s*第[0-9一二三四五六七八九十]+[章节回]\s*.*$"
            className="font-code w-full rounded-md border border-[var(--paper-border)] bg-[var(--paper-bg)] px-3 py-2 text-xs"
          />
        </div>

        <div className="flex items-end md:col-span-2">
          <button
            type="button"
            disabled={!rawBytes}
            onClick={() => rawBytes && reparseFromBytes(rawBytes, fileName, encoding, customRegex)}
            className="w-full rounded-md border border-[var(--paper-border)] px-3 py-2 text-xs font-medium hover:bg-[var(--paper-surface)] disabled:opacity-40 whitespace-nowrap"
          >
            重新识别
          </button>
        </div>
      </div>

      {/* Preview Summary */}
      <div className="flex flex-wrap items-center justify-between gap-4 py-5 text-xs text-[var(--paper-muted)]">
        <div className="flex flex-wrap items-center gap-2 tabular-nums">
          {fileName ? (
            <>
              <span className="text-[var(--paper-ink)]">{fileName}</span>
              <span aria-hidden="true">·</span>
              <span>编码 {detectedEncoding}</span>
              <span aria-hidden="true">·</span>
              <span>识别 {chapters.length} 章</span>
              <span aria-hidden="true">·</span>
              <span>正文共 {totalChars.toLocaleString()} 字</span>
              {dupInfo?.hasDuplicates && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-amber-700 dark:text-amber-400">
                    检测到 {dupInfo.duplicateChapterCount} 个重复章节
                  </span>
                </>
              )}
            </>
          ) : (
            <span>请选择本地 TXT 文件，或点击“载入示例 TXT”查看章节切分与手动调整功能。</span>
          )}
        </div>

        <div className="flex items-center gap-4">
          <label className="flex items-center gap-1.5 text-xs text-[var(--paper-ink)]">
            <input
              type="checkbox"
              checked={skipDuplicates}
              onChange={(e) => setSkipDuplicates(e.target.checked)}
            />
            跳过重复章节
          </label>
          <button
            type="button"
            disabled={chapters.length === 0}
            onClick={handleConfirmImport}
            className="rounded-md bg-[var(--paper-accent)] px-4 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-40 whitespace-nowrap"
          >
            确认导入到当前聊天
          </button>
        </div>
      </div>

      {parseError && (
        <div className="mb-4 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          {parseError}
        </div>
      )}

      {commitError && (
        <div className="mb-4 rounded-md border border-red-300 bg-red-50 px-4 py-3 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          {commitError}
        </div>
      )}

      {resultMsg && (
        <div className="mb-4 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 text-xs text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
          {resultMsg}
        </div>
      )}

      {progress && (
        <div className="mb-6 rounded-md border border-[var(--paper-border)] bg-[var(--paper-surface)] p-4">
          <div className="mb-2 flex justify-between text-xs tabular-nums">
            <span>{progress.title || '正在导入…'}</span>
            <span>
              {progress.current} / {progress.total} ({progress.percent}%)
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--paper-border)]">
            <div
              className="h-full bg-[var(--paper-accent)] transition-[width] duration-150"
              style={{ width: `${progress.percent}%` }}
            />
          </div>
        </div>
      )}

      {/* Manual Split Position Editor */}
      {splitIndex !== null && chapters[splitIndex] && (
        <div className="mb-6 rounded-md border border-[var(--paper-border)] bg-[var(--paper-surface)] p-4">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold">
              手动拆分章节 #{splitIndex + 1}：{chapters[splitIndex].title}
            </h3>
            <button type="button" onClick={() => setSplitIndex(null)} className="text-xs text-[var(--paper-muted)]">
              取消
            </button>
          </div>
          <p className="mb-3 text-xs text-[var(--paper-muted)]">
            在下方文本框点击或移动光标到要分割的位置，可自定义新章节标题后执行无损拆分。
          </p>
          <input
            type="text"
            value={splitNewTitle}
            onChange={(e) => setSplitNewTitle(e.target.value)}
            placeholder="新章节标题（留空将自动从分割后首行推断）"
            className="mb-2 w-full rounded-md border border-[var(--paper-border)] bg-[var(--paper-bg)] px-3 py-2 text-xs"
          />
          <textarea
            ref={splitAreaRef}
            rows={7}
            readOnly
            value={chapters[splitIndex].content}
            onClick={(e) => setSplitOffset(e.currentTarget.selectionStart || 0)}
            onKeyUp={(e) => setSplitOffset(e.currentTarget.selectionStart || 0)}
            className="font-editorial w-full rounded-md border border-[var(--paper-border)] bg-[var(--paper-bg)] p-3 text-sm leading-relaxed"
          />
          <div className="mt-3 flex items-center justify-between text-xs tabular-nums">
            <span className="text-[var(--paper-muted)]">
              当前光标偏移：{splitOffset} / {chapters[splitIndex].content.length} 字符
            </span>
            <button
              type="button"
              onClick={() => {
                setChapters((prev) => splitChapterAtOffset(prev, splitIndex, splitOffset, splitNewTitle));
                setSplitIndex(null);
              }}
              className="rounded-md bg-[var(--paper-accent)] px-4 py-1.5 font-medium text-white"
            >
              在此处拆分章节
            </button>
          </div>
        </div>
      )}

      {/* Chapter Preview Table */}
      {chapters.length > 0 && (
        <div className="overflow-hidden rounded-md border border-[var(--paper-border)]">
          <div className="divide-y divide-[var(--paper-border)]">
            {chapters.map((ch, idx) => (
              <div key={ch.tempId} className="flex flex-wrap items-center gap-3 bg-[var(--paper-bg)] px-4 py-3 sm:flex-nowrap">
                <span className="w-8 shrink-0 text-xs text-[var(--paper-muted)] tabular-nums">
                  {String(idx + 1).padStart(2, '0')}
                </span>
                <input
                  type="text"
                  value={ch.title}
                  onChange={(e) => setChapters((prev) => renameChapter(prev, idx, e.target.value))}
                  className="min-w-0 flex-1 rounded border border-transparent bg-transparent px-2 py-1 text-sm hover:border-[var(--paper-border)] focus:border-[var(--paper-accent)] focus:outline-none"
                />
                <span className="shrink-0 text-xs text-[var(--paper-muted)] tabular-nums">
                  {ch.charCount.toLocaleString()} 字
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={ch.charCount < 2}
                    onClick={() => handleOpenSplit(idx)}
                    className="flex items-center gap-1 rounded px-2 py-1 text-xs text-[var(--paper-muted)] hover:bg-[var(--paper-surface)] hover:text-[var(--paper-ink)] disabled:opacity-35"
                    title="手动拆分章节"
                  >
                    <Scissors className="h-3.5 w-3.5" />
                    拆分
                  </button>
                  <button
                    type="button"
                    disabled={idx >= chapters.length - 1}
                    onClick={() => setChapters((prev) => mergeChapterWithNext(prev, idx, true))}
                    className="flex items-center gap-1 rounded px-2 py-1 text-xs text-[var(--paper-muted)] hover:bg-[var(--paper-surface)] hover:text-[var(--paper-ink)] disabled:opacity-35"
                    title="合并下一章"
                  >
                    <Merge className="h-3.5 w-3.5" />
                    合并
                  </button>
                  <button
                    type="button"
                    onClick={() => setChapters((prev) => removePreviewChapter(prev, idx))}
                    className="rounded p-1 text-[var(--paper-muted)] hover:bg-[var(--paper-surface)] hover:text-red-600"
                    title="移除章节"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
