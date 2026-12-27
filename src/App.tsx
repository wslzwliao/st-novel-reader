import React, { useState } from 'react';
import { BookOpen, Check, Copy, Download } from 'lucide-react';

const REPO_URL = 'https://github.com/wslzwliao/st-novel-reader.git';

export function App() {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(REPO_URL);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <main className="min-h-screen bg-[var(--paper-bg)] px-6 py-16 text-[var(--paper-ink)]">
      <div className="mx-auto max-w-2xl">
        <header className="mb-10 border-b border-[var(--paper-border)] pb-8">
          <div className="mb-4 flex items-center gap-2.5 text-[var(--paper-accent)]">
            <BookOpen className="h-5 w-5" />
            <span className="font-code text-xs tracking-wide">SillyTavern Extension · v1.2.3</span>
          </div>
          <h1 className="font-editorial text-4xl font-semibold tracking-tight">ST Novel Reader</h1>
          <p className="mt-3 text-sm leading-relaxed text-[var(--paper-muted)]">
            仓库已切换为纯扩展根目录结构，可直接填入 Git 地址安装到 SillyTavern 或 TauriTavern，无需再填写分支。
          </p>
        </header>

        <section className="mb-8 rounded-xl border border-[var(--paper-border)] bg-[var(--paper-surface)] p-5">
          <div className="mb-2 text-xs font-medium text-[var(--paper-muted)]">Git 安装地址（分支留空）</div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="font-code min-w-0 flex-1 truncate rounded-lg border border-[var(--paper-border)] bg-[var(--paper-bg)] px-3 py-2 text-xs">
              {REPO_URL}
            </code>
            <button
              type="button"
              onClick={handleCopy}
              className="flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--paper-border)] bg-[var(--paper-bg)] px-3.5 py-2 text-xs font-medium hover:opacity-80"
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? '已复制' : '复制'}
            </button>
          </div>
          <div className="mt-4">
            <a
              href="/st-novel-reader.zip"
              download="st-novel-reader.zip"
              className="inline-flex items-center gap-2 rounded-lg bg-[var(--paper-accent)] px-4 py-2 text-xs font-medium text-white hover:opacity-90"
            >
              <Download className="h-3.5 w-3.5" />
              下载离线安装包（st-novel-reader.zip）
            </a>
          </div>
        </section>

        <section className="space-y-2.5 text-sm leading-relaxed text-[var(--paper-muted)]">
          <p className="font-medium text-[var(--paper-ink)]">包含内容</p>
          <ul className="list-disc space-y-1.5 pl-5 text-xs">
            <li>全屏「书架 / 设置」总菜单，支持管理多本书籍与切换默认进入位置</li>
            <li>无缝三章窗口滚动 + 防闪现左右滑动翻页（9 款主题、自定义字体与配色）</li>
            <li>支持本地 TXT（自动检测 UTF-8 / GBK / GB18030 / Big5）与 EPUB（零依赖解压 + 目录提取）</li>
            <li>原生事件接入 <code>damoshen123/st-chatu8</code>（支持简洁 / 插件预设模式切换、重绘、改词与版本历史），保留斜杠命令兜底</li>
            <li>内置「检查更新 / 手动更新」按钮，兼容桌面版酒馆、Termux 与 TauriTavern（Android）</li>
          </ul>
        </section>
      </div>
    </main>
  );
}

export default App;
