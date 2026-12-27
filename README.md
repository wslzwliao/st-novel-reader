# st-novel-reader — SillyTavern 独立小说阅读器扩展

`st-novel-reader` 是一个完全独立的 SillyTavern 第三方 UI 扩展，将 SillyTavern 角色聊天记录作为小说章节存储载体，并在独立的沉浸式阅读界面中展示正文。

> 本项目与原有 `yuedu` 仓库完全独立，不会修改、覆盖或干扰原有扩展与酒馆聊天功能。

## 一、核心设计原则

- **一本书 = 一个 SillyTavern 角色聊天记录**
- **一章小说 = 一条 AI 消息 (`is_user: false`, `is_system: false`)**
- **正文零污染**：`message.mes` 默认仅保存原始章节正文，不插入标题、HTML 注释、统计信息或管理字段。
- **元数据完全隔离**：
  - 章节索引信息保存在 `message.extra.st_novel_reader`（含稳定标记 `marker: "ST-NOVEL-READER:CHAPTER"` 与 `contentHash` 完整性校验）。
  - 书籍信息、阅读进度、书签、恢复索引、配图引用保存在 `chat_metadata.st_novel_reader`。
  - 全局阅读排版设置与书架摘要保存在 `extensionSettings["st-novel-reader"]`。
  - 封面和柏宝绘生成的章节配图（`dataUrl`）保存在浏览器 **IndexedDB**（避免把数 MB 图片写入酒馆 JSON 文件导致手机 Termux 卡顿）。
- **三层章节恢复机制**：
  1. 优先读取 `message.extra.st_novel_reader.marker`。
  2. 若 `message.extra` 在导出/导入过程中丢失，自动通过 `chat_metadata.st_novel_reader.recoveryIndex` 的哈希与首尾指纹恢复识别。
  3. 仅当用户手动开启「兼容模式」时，才在消息外层附加 `<!-- ST-NOVEL-READER:CHAPTER -->` 并在阅读渲染时临时剥离。

## 二、目录结构

```text
st-novel-reader/
├── manifest.json
├── index.js
├── style.css
├── README.md
├── modules/
│   ├── chapter-parser.js   # 编码检测（UTF-8/BOM/GBK/GB18030/Big5）与章节切分、拆分/合并
│   ├── importer.js         # 本地 TXT 加载、重复检测、事务式批量写入与回滚
│   ├── storage.js          # SillyTavern 上下文适配、设置/元数据隔离、IndexedDB 媒体库
│   ├── bookmarks.js        # 书签增删查与跳转
│   ├── reader.js           # 三层章节提取、纯 textContent 安全渲染、阅读进度保存
│   ├── integrations.js     # 模块化第三方扩展注册表与事件总线
│   └── baibai-image.js     # 柏宝绘 (ST-BaiBai-Image) 非强制可选适配器
└── ui/
    ├── reader.html         # 独立全屏阅读器与 TXT 导入预览模板
    └── settings.js         # SillyTavern 扩展设置面板挂载
```

## 三、安装方法

### Windows 桌面版

1. 解压 `st-novel-reader.zip`，得到 `st-novel-reader` 文件夹。
2. 将该文件夹复制到 SillyTavern 目录：
   ```text
   SillyTavern/public/scripts/extensions/third-party/st-novel-reader/
   ```
3. 重启 SillyTavern 或刷新浏览器页面。
4. 在「扩展 (Extensions)」面板确认 **ST Novel Reader** 已启用。

### Android Termux

1. 将 `st-novel-reader.zip` 放到手机存储后，在 Termux 执行：
   ```bash
   unzip -o /sdcard/Download/st-novel-reader.zip -d ~/SillyTavern/public/scripts/extensions/third-party/
   ```
2. 重启 SillyTavern 并刷新手机浏览器。
3. 移动端默认开启「批量导入时不向酒馆聊天 DOM 实时渲染」，避免长篇导入卡顿。

## 四、使用流程

1. 在 SillyTavern 中新建或选择一个**专用于本书**的角色与空白聊天记录。
2. 点击右下角「阅读器」按钮，或在「扩展 → ST Novel Reader」点击「打开阅读器」。
3. 点击顶部「导入」，选择本地 `.txt` 小说文件：
   - 自动识别 UTF-8 / UTF-8 BOM / UTF-16 / GB18030 / GBK / Big5 编码。
   - 自动识别 `第X章 / 节 / 回 / 卷 / 部 / 序章 / 楔子 / 前言 / 后记 / 番外 / Chapter` 等标题。
   - 可输入自定义正则表达式并点击「重新识别」。
   - 在预览列表中可修改章名、拆分章节、合并下章、移除多余项。
4. 点击「确认导入到当前聊天」后，程序按事务逐章写入聊天记录并校验正文哈希。若 `saveChat()` 失败，将自动回滚，不会留下半成品。
5. 阅读期间自动保存进度；支持暖纸/纯白/羊皮/护眼/夜间主题、字体、字号、行距、段距、宽度、自定义颜色、书签与键盘左右键翻章。

## 五、已核实的 SillyTavern 兼容性说明

- **最低支持版本**：SillyTavern `1.12.0`
- **核实并使用的官方接口**：
  - `SillyTavern.getContext()`
  - `chat` 消息数组（`name`, `is_user`, `is_system`, `send_date`, `mes`, `extra`）
  - `chatMetadata`（兼容 `chat_metadata`）
  - `extensionSettings`（兼容 `extension_settings`）
  - `saveSettingsDebounced()`（兼容 `saveSettings()`）
  - `saveChat()`（兼容 `saveChatConditional()`）
  - `addOneMessage()`（可选，仅在关闭抑制渲染且章节 ≤ 25 时调用）
  - `eventSource` + `eventTypes` / `event_types`（`CHAT_CHANGED`, `MESSAGE_DELETED`, `MESSAGE_EDITED`）
- **未修改任何 SillyTavern 核心源码**，无外部 npm/CDN 运行时依赖。

## 六、第三方扩展 API 与柏宝绘适配

扩展启动后会在全局暴露 `globalThis.STNovelReader`：

```js
// 读取当前状态
globalThis.STNovelReader.getSnapshot();
globalThis.STNovelReader.getChapters();
globalThis.STNovelReader.goToChapter(index);
globalThis.STNovelReader.listBookmarks();

// 监听生命周期事件
const off = globalThis.STNovelReader.on('chapter:changed', ({ chapter, index }) => {});

// 在阅读器顶栏注册自定义操作按钮
globalThis.STNovelReader.registerToolbarAction({
  id: 'my-ext-action',
  label: '朗读',
  title: '使用 TTS 朗读当前章节',
  onClick: ({ chapter }) => { /* ... */ },
});

// 注册适配器
globalThis.STNovelReader.registerAdapter({
  id: 'my-adapter',
  name: '我的扩展',
  capabilities: ['tts'],
  isAvailable: () => Boolean(globalThis.MyExt),
});
```

### 柏宝绘 (`ST-BaiBai-Image`) 对接说明

- 项目地址：<https://github.com/baibai-git/ST-BaiBai-Image>
- 本扩展**不强制依赖**柏宝绘；仅在运行时检测 `globalThis.STBaiBaiImage`。
- 当检测到可用接口时，按以下防御式策略调用：
  - `getBackendStatus()`：读取生图后端状态。
  - `getCharacters()`：读取角色外貌库列表。
  - `subscribe(cb)`：可选订阅生成状态事件。
  - `generate(options, callbacks)`：由用户在「配图」侧栏手动触发，返回 `dataUrl` 后存入 IndexedDB，并在 `chat_metadata.st_novel_reader.illustrations[chapterId]` 中记录引用，**不修改正文**。

## 七、已知限制与注意事项

1. **柏宝绘接口细节差异**：由于不同版本的 `ST-BaiBai-Image` 在 `generate(options, callbacks)` 的入参字段与返回对象上可能略有差异，`modules/baibai-image.js` 已做了多种返回字段（字符串、`dataUrl`、`image`、`url`、`result.dataUrl`）的兼容提取。如你的本地柏宝绘版本有私有字段约定，只需调整该文件内的 `options` 映射即可。
2. **IndexedDB 清理风险**：封面与章节配图存放在当前浏览器域名下的 IndexedDB。清除浏览器站点数据或更换设备访问时，小说正文和文字元数据仍在酒馆聊天 JSON 中完好保留，但本地配图缓存需要重新生成或备份。
3. **超大章节渲染**：单章数十万字仍可正常读取和保存；为保证手机 Termux 浏览流畅，建议单章控制在常见网络小说长度（2,000–20,000 字）或使用导入预览中的「拆分」功能。
4. **重复导入检测**：开启「跳过重复章节」时按 `contentHash` 精准去重；关闭后允许显式追加。
5. **跨设备同步**：书籍正文、进度、书签和目录恢复索引随 SillyTavern 聊天 JSON 同步；但若 `settings.json` 未同步，阅读排版偏好需在各设备单独设置一次。
