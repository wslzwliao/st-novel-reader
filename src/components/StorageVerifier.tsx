import React, { useState } from 'react';
import { CheckCircle2, Play, ShieldAlert, XCircle } from 'lucide-react';
import { extractChaptersFromChat } from '@/st-novel-reader/modules/reader.js';
import { ensureBookMetadata, getSTContext } from '@/st-novel-reader/modules/storage.js';
import { stripChapterExtraForRecoveryTest } from '../lib/stSimulator';
import { runExtensionVerificationSuite, type TestCaseResult } from '../lib/testRunner';

interface StorageVerifierProps {
  revision: number;
  onDataChange: () => void;
}

export const StorageVerifier: React.FC<StorageVerifierProps> = ({ revision, onDataChange }) => {
  const [results, setResults] = useState<TestCaseResult[]>([]);
  const [running, setRunning] = useState(false);
  const [selectedMsgIdx, setSelectedMsgIdx] = useState(0);

  const ctx = getSTContext();
  const chat: any[] = Array.isArray(ctx?.chat) ? ctx.chat : [];
  const bookMeta = ensureBookMetadata(ctx);
  const extracted = extractChaptersFromChat(ctx);
  const activeMsg = chat[selectedMsgIdx] || chat[0] || null;
  const _rev = revision;
  void _rev;

  const handleRunSuite = async () => {
    setRunning(true);
    const out = await runExtensionVerificationSuite();
    setResults(out);
    setRunning(false);
  };

  const passedCount = results.filter((r) => r.passed).length;

  return (
    <section className="mx-auto max-w-5xl px-6 py-10">
      <div className="mb-8 border-b border-[var(--paper-border)] pb-6">
        <h1 className="font-editorial text-3xl font-semibold tracking-tight">存储隔离校验与自动化测试</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[var(--paper-muted)]">
          直接检视模拟 SillyTavern 宿主中的原始聊天消息对象，验证小说正文 <span className="font-code text-xs">message.mes</span> 与阅读器元数据是否完全分离，并一键执行核心模块回归测试。
        </p>
      </div>

      {/* Automated Test Suite */}
      <div className="mb-12">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold">核心模块验证套件（10 项）</h2>
            <p className="text-xs text-[var(--paper-muted)]">
              涵盖编码解码、章节正则、拆分合并、200 章批量导入、回滚保护、去重、metadata 丢失恢复、跨书隔离与扩展事件总线。
            </p>
          </div>
          <button
            type="button"
            disabled={running}
            onClick={handleRunSuite}
            className="flex items-center gap-1.5 rounded-md bg-[var(--paper-accent)] px-4 py-2 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50 whitespace-nowrap"
          >
            <Play className="h-3.5 w-3.5" />
            {running ? '执行中…' : '运行全部测试'}
          </button>
        </div>

        {results.length > 0 && (
          <div className="overflow-hidden rounded-md border border-[var(--paper-border)]">
            <div className="flex items-center justify-between border-b border-[var(--paper-border)] bg-[var(--paper-surface)] px-4 py-2.5 text-xs tabular-nums">
              <span className="font-medium">
                结果：{passedCount} / {results.length} 通过
              </span>
              <span className="text-[var(--paper-muted)]">
                总耗时 {results.reduce((s, r) => s + r.durationMs, 0)} ms
              </span>
            </div>
            <div className="divide-y divide-[var(--paper-border)]">
              {results.map((item) => (
                <div key={item.id} className="flex items-start justify-between gap-4 px-4 py-3 text-xs">
                  <div className="flex items-start gap-2.5">
                    {item.passed ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700 dark:text-emerald-400" />
                    ) : (
                      <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600 dark:text-red-400" />
                    )}
                    <div>
                      <div className="font-medium">{item.name}</div>
                      <div className="mt-0.5 text-[var(--paper-muted)]">{item.detail}</div>
                    </div>
                  </div>
                  <span className="shrink-0 text-[var(--paper-muted)] tabular-nums">{item.durationMs} ms</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Live Raw Storage Inspector */}
      <div>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold">当前聊天记录原始结构检视</h2>
            <p className="text-xs text-[var(--paper-muted)] tabular-nums">
              消息数 {chat.length} · 已识别章节 {extracted.length} · 书签 {bookMeta.bookmarks?.length || 0} · 恢复索引 {bookMeta.recoveryIndex?.length || 0}
            </p>
          </div>
          {activeMsg && (
            <button
              type="button"
              onClick={() => {
                stripChapterExtraForRecoveryTest(selectedMsgIdx);
                onDataChange();
              }}
              className="flex items-center gap-1.5 rounded-md border border-[var(--paper-border)] px-3 py-1.5 text-xs hover:bg-[var(--paper-surface)]"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              模拟清空该章 message.extra
            </button>
          )}
        </div>

        {chat.length === 0 ? (
          <p className="rounded-md border border-[var(--paper-border)] p-8 text-center text-xs text-[var(--paper-muted)]">
            当前角色聊天为空，请先导入小说或切换到示例书籍。
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <div className="lg:col-span-4">
              <div className="max-h-96 overflow-y-auto rounded-md border border-[var(--paper-border)] divide-y divide-[var(--paper-border)]">
                {extracted.map((ch) => (
                  <button
                    key={ch.chapterId}
                    type="button"
                    onClick={() => setSelectedMsgIdx(ch.messageIndex)}
                    className={`block w-full px-3.5 py-2.5 text-left text-xs transition-colors ${
                      selectedMsgIdx === ch.messageIndex
                        ? 'bg-[var(--paper-surface)] font-semibold'
                        : 'hover:bg-[var(--paper-surface)]/50'
                    }`}
                  >
                    <div className="truncate">#{ch.messageIndex} · {ch.title}</div>
                    <div className="mt-0.5 text-[11px] font-normal text-[var(--paper-muted)]">
                      识别来源：{ch.recoveredFrom} · {ch.charCount} 字
                    </div>
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-4 lg:col-span-8">
              <div className="overflow-hidden rounded-md border border-[var(--paper-border)]">
                <div className="border-b border-[var(--paper-border)] bg-[var(--paper-surface)] px-3.5 py-2 text-xs font-medium">
                  message.mes（纯原始正文，无任何扩展标记）
                </div>
                <pre className="font-editorial max-h-44 overflow-auto whitespace-pre-wrap p-3.5 text-xs leading-relaxed">
                  {activeMsg?.mes}
                </pre>
              </div>

              <div className="overflow-hidden rounded-md border border-[var(--paper-border)]">
                <div className="border-b border-[var(--paper-border)] bg-[var(--paper-surface)] px-3.5 py-2 text-xs font-medium">
                  message.extra.st_novel_reader（独立元数据）
                </div>
                <pre className="font-code max-h-44 overflow-auto p-3.5 text-[11px] leading-relaxed">
                  {activeMsg?.extra?.st_novel_reader
                    ? JSON.stringify(activeMsg.extra.st_novel_reader, null, 2)
                    : 'null（extra 已被清空——阅读器仍可通过下方 chat_metadata.recoveryIndex 正常识别此章）'}
                </pre>
              </div>

              <div className="overflow-hidden rounded-md border border-[var(--paper-border)]">
                <div className="border-b border-[var(--paper-border)] bg-[var(--paper-surface)] px-3.5 py-2 text-xs font-medium">
                  chat_metadata.st_novel_reader（进度 / 书签 / 配图引用 / 恢复索引）
                </div>
                <pre className="font-code max-h-48 overflow-auto p-3.5 text-[11px] leading-relaxed">
                  {JSON.stringify(bookMeta, null, 2)}
                </pre>
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
