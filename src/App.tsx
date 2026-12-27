import { useEffect, useState } from 'react';
import { BookOpen, Moon, Plus, Sun, Trash2 } from 'lucide-react';
import { extractChaptersFromChat } from '@/st-novel-reader/modules/reader.js';
import { ensureBookMetadata, saveReadingProgress } from '@/st-novel-reader/modules/storage.js';
import {
  COVER_ASSET,
  bootstrapSimulator,
  buildContextForSession,
  createSimBookChat,
  deleteSimBookChat,
  getActiveSession,
  listSessions,
  resetSimulatorData,
  setMockBaiBaiEnabled,
  switchSimChat,
  persistSimNow,
} from './lib/stSimulator';
import { ReaderOverlay } from './components/ReaderOverlay';
import { ImportWorkbench } from './components/ImportWorkbench';
import { StorageVerifier } from './components/StorageVerifier';
import { DeliveryDocs } from './components/DeliveryDocs';

type ViewTab = 'shelf' | 'import' | 'verify' | 'delivery';

export default function App() {
  const [ready, setReady] = useState(false);
  const [tab, setTab] = useState<ViewTab>('shelf');
  const [readerOpen, setReaderOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [darkMode, setDarkMode] = useState(false);
  const [mockBaiBai, setMockBaiBai] = useState(false);
  const [creatingBook, setCreatingBook] = useState(false);
  const [newBookTitle, setNewBookTitle] = useState('');
  const [newBookAuthor, setNewBookAuthor] = useState('');
  const [coverFailed, setCoverFailed] = useState(false);

  useEffect(() => {
    bootstrapSimulator().then(() => {
      setReady(true);
      setRevision((r) => r + 1);
    });
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

  useEffect(() => {
    setMockBaiBaiEnabled(mockBaiBai);
  }, [mockBaiBai]);

  if (!ready) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--paper-bg)] text-sm text-[var(--paper-muted)]">
        正在初始化本地阅读器预览环境…
      </div>
    );
  }

  const sessions = listSessions();
  const activeSession = getActiveSession();
  const activeCtx = buildContextForSession(activeSession.chatId);
  const activeMeta = ensureBookMetadata(activeCtx);
  const activeChapters = extractChaptersFromChat(activeCtx);
  const totalWords = activeChapters.reduce((sum, c) => sum + c.charCount, 0);
  const lastIdx = Math.max(
    0,
    Math.min(Math.max(0, activeChapters.length - 1), Number(activeMeta.progress?.chapterIndex || 0)),
  );
  const lastChapter = activeChapters[lastIdx] || null;
  const _rev = revision;
  void _rev;

  const bump = () => setRevision((r) => r + 1);

  const handleOpenChapter = (idx: number) => {
    const ch = activeChapters[idx];
    if (ch) {
      saveReadingProgress({ chapterIndex: idx, chapterId: ch.chapterId, scrollTop: 0 }, activeCtx);
      persistSimNow();
      bump();
    }
    setReaderOpen(true);
  };

  const handleCreateBook = () => {
    const title = newBookTitle.trim();
    if (!title) return;
    createSimBookChat(title, newBookAuthor.trim());
    setNewBookTitle('');
    setNewBookAuthor('');
    setCreatingBook(false);
    bump();
  };

  return (
    <div className="min-h-screen bg-[var(--paper-bg)] text-[var(--paper-ink)]">
      {/* Strict 3-zone Top Bar Contract */}
      <header className="sticky top-0 z-30 border-b border-[var(--paper-border)] bg-[var(--paper-bg)]/95 backdrop-blur-sm">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-8 px-6">
          <button
            type="button"
            onClick={() => setTab('shelf')}
            className="font-display-serif text-xl font-semibold tracking-tight whitespace-nowrap shrink-0"
          >
            st-novel-reader
          </button>

          <nav className="hidden items-center gap-6 text-sm md:flex">
            {[
              { id: 'shelf', label: '书架' },
              { id: 'import', label: '导入 TXT' },
              { id: 'verify', label: '存储校验' },
              { id: 'delivery', label: '下载与接口' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id as ViewTab)}
                className={`border-b-2 py-1 text-sm transition-colors whitespace-nowrap shrink-0 ${
                  tab === item.id
                    ? 'border-[var(--paper-accent)] font-medium text-[var(--paper-ink)]'
                    : 'border-transparent text-[var(--paper-muted)] hover:text-[var(--paper-ink)]'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setReaderOpen(true)}
              className="rounded-md bg-[var(--paper-accent)] px-4 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90 whitespace-nowrap shrink-0"
            >
              打开阅读器
            </button>
          </div>
        </div>
      </header>

      {/* Mobile Tab Row */}
      <nav className="flex items-center gap-5 overflow-x-auto border-b border-[var(--paper-border)] px-6 py-2.5 text-xs md:hidden">
        {[
          { id: 'shelf', label: '书架' },
          { id: 'import', label: '导入 TXT' },
          { id: 'verify', label: '存储校验' },
          { id: 'delivery', label: '下载与接口' },
        ].map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id as ViewTab)}
            className={`whitespace-nowrap shrink-0 ${
              tab === item.id ? 'font-semibold text-[var(--paper-accent)]' : 'text-[var(--paper-muted)]'
            }`}
          >
            {item.label}
          </button>
        ))}
      </nav>

      {/* Page Body */}
      <main>
        {tab === 'shelf' && (
          <div className="mx-auto max-w-6xl px-6 py-10 md:py-14">
            {/* Editorial Active Book Hero */}
            <section className="grid grid-cols-1 items-stretch gap-10 border-b border-[var(--paper-border)] pb-12 lg:grid-cols-12">
              <div className="flex justify-center lg:col-span-4 lg:justify-start">
                <div className="aspect-[3/4] w-full max-w-[280px] overflow-hidden rounded-md border border-[var(--paper-border)] bg-[var(--paper-surface)]">
                  {activeSession.cover && !coverFailed ? (
                    <img
                      src={activeSession.cover}
                      alt={activeMeta.title || activeSession.characterName}
                      referrerPolicy="no-referrer"
                      onError={() => setCoverFailed(true)}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex h-full flex-col justify-between bg-[var(--paper-surface)] p-6">
                      <span className="text-xs text-[var(--paper-muted)]">SillyTavern 角色聊天书目</span>
                      <div className="font-editorial text-2xl font-semibold leading-snug">
                        {activeMeta.title || activeSession.characterName}
                      </div>
                      <span className="text-xs text-[var(--paper-muted)] tabular-nums">
                        {activeChapters.length} 章
                      </span>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-col justify-between lg:col-span-8">
                <div>
                  <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-[var(--paper-muted)]">
                    <span>SillyTavern 第三方扩展</span>
                    <span aria-hidden="true">·</span>
                    <span>一本书对应一个角色聊天</span>
                    <span aria-hidden="true">·</span>
                    <span>正文与元数据分离</span>
                  </div>

                  <h1 className="font-editorial text-3xl font-semibold tracking-tight text-balance sm:text-4xl lg:text-5xl">
                    {activeMeta.title || activeSession.characterName}
                  </h1>

                  <p className="mt-4 max-w-2xl text-sm leading-relaxed text-[var(--paper-muted)]">
                    每章小说作为一条独立 AI 消息完整保存在聊天记录中，阅读器通过独立界面展示正文、管理目录、进度、书签，并预留了柏宝绘（ST-BaiBai-Image）等第三方扩展的模块化对接接口。
                  </p>

                  <dl className="mt-8 grid grid-cols-2 gap-6 border-t border-[var(--paper-border)] pt-6 sm:grid-cols-4">
                    <div>
                      <dt className="text-xs text-[var(--paper-muted)]">章节总数</dt>
                      <dd className="mt-1 text-xl font-semibold tabular-nums">{activeChapters.length}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--paper-muted)]">总字数</dt>
                      <dd className="mt-1 text-xl font-semibold tabular-nums">{totalWords.toLocaleString()}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--paper-muted)]">已存书签</dt>
                      <dd className="mt-1 text-xl font-semibold tabular-nums">{activeMeta.bookmarks?.length || 0}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-[var(--paper-muted)]">上次阅读</dt>
                      <dd className="mt-1 truncate text-sm font-medium">
                        {lastChapter ? lastChapter.title : '尚未开始'}
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="mt-8 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setReaderOpen(true)}
                    className="flex items-center gap-2 rounded-md bg-[var(--paper-accent)] px-5 py-2.5 text-sm font-medium text-white hover:opacity-90 whitespace-nowrap"
                  >
                    <BookOpen className="h-4 w-4" />
                    {lastChapter ? '继续阅读' : '进入阅读器'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab('import')}
                    className="rounded-md border border-[var(--paper-border)] px-4 py-2.5 text-sm hover:bg-[var(--paper-surface)] whitespace-nowrap"
                  >
                    导入 TXT
                  </button>
                  <a
                    href="/st-novel-reader.zip"
                    download="st-novel-reader.zip"
                    className="rounded-md border border-[var(--paper-border)] px-4 py-2.5 text-sm hover:bg-[var(--paper-surface)] whitespace-nowrap"
                  >
                    下载扩展 ZIP
                  </a>
                </div>
              </div>
            </section>

            {/* Shelf / Character Chat Switcher */}
            <section className="border-b border-[var(--paper-border)] py-10">
              <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="text-base font-semibold">角色聊天书架</h2>
                  <p className="mt-0.5 text-xs text-[var(--paper-muted)]">
                    切换不同书籍（即切换 SillyTavern 角色聊天），进度、书签与配图相互独立。
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <label className="flex cursor-pointer items-center gap-1.5 text-[var(--paper-muted)]">
                    <input
                      type="checkbox"
                      checked={mockBaiBai}
                      onChange={(e) => setMockBaiBai(e.target.checked)}
                    />
                    模拟柏宝绘 API
                  </label>
                  <button
                    type="button"
                    onClick={() => setDarkMode((d) => !d)}
                    className="flex items-center gap-1.5 text-[var(--paper-muted)] hover:text-[var(--paper-ink)] whitespace-nowrap"
                  >
                    {darkMode ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
                    {darkMode ? '日间外观' : '夜间外观'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setCreatingBook((v) => !v)}
                    className="flex items-center gap-1 font-medium text-[var(--paper-accent)] whitespace-nowrap"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    新建书籍聊天
                  </button>
                </div>
              </div>

              {creatingBook && (
                <div className="mb-5 flex flex-wrap items-center gap-2 rounded-md border border-[var(--paper-border)] bg-[var(--paper-surface)] p-3">
                  <input
                    type="text"
                    value={newBookTitle}
                    onChange={(e) => setNewBookTitle(e.target.value)}
                    placeholder="书名 / 角色名"
                    className="min-w-[180px] flex-1 rounded-md border border-[var(--paper-border)] bg-[var(--paper-bg)] px-3 py-1.5 text-xs"
                  />
                  <input
                    type="text"
                    value={newBookAuthor}
                    onChange={(e) => setNewBookAuthor(e.target.value)}
                    placeholder="作者（可选）"
                    className="w-40 rounded-md border border-[var(--paper-border)] bg-[var(--paper-bg)] px-3 py-1.5 text-xs"
                  />
                  <button
                    type="button"
                    onClick={handleCreateBook}
                    className="rounded-md bg-[var(--paper-accent)] px-4 py-1.5 text-xs font-medium text-white"
                  >
                    创建并切换
                  </button>
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {sessions.map((s) => {
                  const ctx = buildContextForSession(s.chatId);
                  const meta = ensureBookMetadata(ctx);
                  const chCount = extractChaptersFromChat(ctx).length;
                  const isActive = s.chatId === activeSession.chatId;
                  return (
                    <div
                      key={s.chatId}
                      className={`flex flex-col justify-between rounded-md border p-4 transition-colors ${
                        isActive
                          ? 'border-[var(--paper-accent)] bg-[var(--paper-surface)]'
                          : 'border-[var(--paper-border)] hover:bg-[var(--paper-surface)]/60'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          switchSimChat(s.chatId);
                          setCoverFailed(false);
                          bump();
                        }}
                        className="text-left"
                      >
                        <div className="font-editorial text-lg font-semibold">
                          {meta.title || s.characterName}
                        </div>
                        <div className="mt-1 flex items-center gap-2 text-xs text-[var(--paper-muted)] tabular-nums">
                          <span>{chCount} 章</span>
                          <span aria-hidden="true">·</span>
                          <span>{meta.bookmarks?.length || 0} 书签</span>
                          <span aria-hidden="true">·</span>
                          <span>{isActive ? '当前打开' : '点击切换'}</span>
                        </div>
                      </button>

                      {sessions.length > 1 && (
                        <div className="mt-3 flex justify-end border-t border-[var(--paper-border)] pt-2">
                          <button
                            type="button"
                            onClick={() => {
                              deleteSimBookChat(s.chatId);
                              bump();
                            }}
                            className="flex items-center gap-1 text-[11px] text-[var(--paper-muted)] hover:text-red-600"
                          >
                            <Trash2 className="h-3 w-3" />
                            移除模拟聊天
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Chapter Directory Preview */}
            <section className="py-10">
              <div className="mb-4 flex items-center justify-between">
                <h2 className="text-base font-semibold">目录速览</h2>
                <button
                  type="button"
                  onClick={async () => {
                    await resetSimulatorData();
                    setCoverFailed(false);
                    bump();
                  }}
                  className="text-xs text-[var(--paper-muted)] hover:text-[var(--paper-ink)]"
                >
                  重置示例数据
                </button>
              </div>
              {activeChapters.length === 0 ? (
                <p className="rounded-md border border-[var(--paper-border)] p-8 text-center text-sm text-[var(--paper-muted)]">
                  当前角色聊天记录为空。点击上方“导入 TXT”开始导入你的第一本书。
                </p>
              ) : (
                <div className="divide-y divide-[var(--paper-border)] border-t border-b border-[var(--paper-border)]">
                  {activeChapters.map((ch, idx) => (
                    <button
                      key={ch.chapterId}
                      type="button"
                      onClick={() => handleOpenChapter(idx)}
                      className="flex w-full items-center justify-between gap-4 py-3 text-left transition-colors hover:bg-[var(--paper-surface)]/60"
                    >
                      <div className="flex min-w-0 items-baseline gap-4">
                        <span className="w-8 shrink-0 text-xs text-[var(--paper-muted)] tabular-nums">
                          {String(idx + 1).padStart(2, '0')}
                        </span>
                        <span className={`truncate font-editorial text-base ${ch.chapterType === 'volume' ? 'font-semibold' : ''}`}>
                          {ch.title}
                        </span>
                      </div>
                      <span className="shrink-0 text-xs text-[var(--paper-muted)] tabular-nums">
                        {ch.charCount.toLocaleString()} 字
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {tab === 'import' && (
          <ImportWorkbench
            activeChatName={activeMeta.title || activeSession.characterName}
            onImportComplete={() => {
              bump();
            }}
          />
        )}

        {tab === 'verify' && <StorageVerifier revision={revision} onDataChange={bump} />}

        {tab === 'delivery' && <DeliveryDocs />}
      </main>

      <footer className="border-t border-[var(--paper-border)] py-6">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-6 text-xs text-[var(--paper-muted)]">
          <span>st-novel-reader · SillyTavern 1.12.0+ · Windows / Android Termux</span>
          <a href="/st-novel-reader.zip" download="st-novel-reader.zip" className="hover:text-[var(--paper-ink)]">
            下载安装压缩包（st-novel-reader.zip）
          </a>
        </div>
      </footer>

      <ReaderOverlay
        open={readerOpen}
        revision={revision}
        mockBaiBaiEnabled={mockBaiBai}
        onToggleMockBaiBai={setMockBaiBai}
        onClose={() => setReaderOpen(false)}
        onOpenImport={() => setTab('import')}
        onDataChange={bump}
      />
    </div>
  );
}
