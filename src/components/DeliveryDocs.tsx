import React from 'react';
import { Download } from 'lucide-react';

const FILE_MANIFEST = [
  { path: 'manifest.json', desc: 'SillyTavern 扩展清单（最低支持 1.12.0）' },
  { path: 'index.js', desc: '扩展入口、生命周期绑定与 globalThis.STNovelReader API' },
  { path: 'style.css', desc: '完全隔离的 .stnr-* 样式表（兼容桌面与 Termux 移动端）' },
  { path: 'README.md', desc: '安装、使用、兼容性与第三方 API 说明文档' },
  { path: 'modules/chapter-parser.js', desc: 'UTF-8/BOM/GBK/GB18030/Big5 解码、章节切分与无损拆分合并' },
  { path: 'modules/importer.js', desc: 'TXT 导入预览、去重、事务批量写入与失败回滚' },
  { path: 'modules/storage.js', desc: 'ST 上下文适配、metadata 隔离与 IndexedDB 媒体库' },
  { path: 'modules/bookmarks.js', desc: '按书籍独立的书签增删查管理' },
  { path: 'modules/reader.js', desc: '三层章节恢复、textContent 安全渲染与进度跟踪' },
  { path: 'modules/integrations.js', desc: '第三方扩展适配器注册表与事件总线' },
  { path: 'modules/baibai-image.js', desc: '柏宝绘 (ST-BaiBai-Image) 非强制可选适配层' },
  { path: 'ui/reader.html', desc: '独立全屏小说阅读器与 TXT 导入模态框模板' },
  { path: 'ui/settings.js', desc: 'SillyTavern #extensions_settings 设置面板挂载' },
];

export const DeliveryDocs: React.FC = () => {
  return (
    <section className="mx-auto max-w-5xl px-6 py-10">
      <div className="mb-8 flex flex-wrap items-end justify-between gap-4 border-b border-[var(--paper-border)] pb-6">
        <div>
          <h1 className="font-editorial text-3xl font-semibold tracking-tight">安装包交付与接口文档</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-[var(--paper-muted)]">
            完整 SillyTavern 第三方扩展已打包为标准 ZIP 文件，可直接解压到桌面端或 Android Termux 的 <span className="font-code text-xs">public/scripts/extensions/third-party/</span> 目录。
          </p>
        </div>
        <a
          href="/st-novel-reader.zip"
          download="st-novel-reader.zip"
          className="flex items-center gap-2 rounded-md bg-[var(--paper-accent)] px-5 py-2.5 text-xs font-medium text-white hover:opacity-90 whitespace-nowrap"
        >
          <Download className="h-4 w-4" />
          下载 st-novel-reader.zip
        </a>
      </div>

      <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
        <div className="space-y-8 lg:col-span-6">
          <div>
            <h2 className="mb-3 text-base font-semibold">Windows 与 Termux 安装</h2>
            <div className="space-y-4 text-xs leading-relaxed text-[var(--paper-muted)]">
              <div>
                <div className="mb-1.5 font-medium text-[var(--paper-ink)]">Windows 桌面版 SillyTavern</div>
                <p>解压后将 <span className="font-code">st-novel-reader</span> 文件夹放入：</p>
                <pre className="font-code mt-2 overflow-x-auto rounded-md border border-[var(--paper-border)] bg-[var(--paper-surface)] p-3 text-[11px] text-[var(--paper-ink)]">
                  SillyTavern\public\scripts\extensions\third-party\st-novel-reader\
                </pre>
              </div>
              <div>
                <div className="mb-1.5 font-medium text-[var(--paper-ink)]">Android Termux</div>
                <pre className="font-code overflow-x-auto rounded-md border border-[var(--paper-border)] bg-[var(--paper-surface)] p-3 text-[11px] text-[var(--paper-ink)]">
                  unzip -o /sdcard/Download/st-novel-reader.zip -d ~/SillyTavern/public/scripts/extensions/third-party/
                </pre>
              </div>
            </div>
          </div>

          <div>
            <h2 className="mb-3 text-base font-semibold">预留第三方扩展 API</h2>
            <pre className="font-code overflow-x-auto rounded-md border border-[var(--paper-border)] bg-[var(--paper-surface)] p-4 text-[11px] leading-relaxed text-[var(--paper-ink)]">{`// 获取当前书籍与章节快照
globalThis.STNovelReader.getSnapshot();
globalThis.STNovelReader.getChapters();
globalThis.STNovelReader.goToChapter(index);

// 监听阅读器事件
globalThis.STNovelReader.on('chapter:changed', ({ chapter }) => {});

// 注册自定义顶栏按钮
globalThis.STNovelReader.registerToolbarAction({
  id: 'my-tts',
  label: '朗读',
  onClick: ({ chapter }) => { /* 调用朗读插件 */ },
});

// 柏宝绘可选适配（检测 globalThis.STBaiBaiImage）
// getCharacters() / getBackendStatus() / generate() / subscribe()`}</pre>
          </div>
        </div>

        <div className="lg:col-span-6">
          <h2 className="mb-3 text-base font-semibold">扩展包文件清单（13 个文件）</h2>
          <div className="divide-y divide-[var(--paper-border)] rounded-md border border-[var(--paper-border)]">
            {FILE_MANIFEST.map((item) => (
              <div key={item.path} className="px-4 py-2.5 text-xs">
                <div className="font-code font-medium text-[var(--paper-ink)]">st-novel-reader/{item.path}</div>
                <div className="mt-0.5 text-[var(--paper-muted)]">{item.desc}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
};
