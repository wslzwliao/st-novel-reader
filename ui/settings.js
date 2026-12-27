/**
 * st-novel-reader: SillyTavern Extensions Drawer Settings Panel
 * Mounts inside `#extensions_settings2` (fallback `#extensions_settings`).
 */

import { getAvailableImageProviders } from '../modules/image-provider.js';
import { ensureExtensionSettings, getSTContext, updateReaderSettings } from '../modules/storage.js';
import {
  FALLBACK_VERSION,
  checkRemoteUpdate,
  getLocalVersion,
  triggerExtensionUpdate,
} from '../modules/updater.js';

const PANEL_ID = 'stnr-extension-settings-panel';

export function mountSettingsPanel({ onOpenHub, onOpenReader, onOpenImport }) {
  if (document.getElementById(PANEL_ID)) return;

  const container =
    document.getElementById('extensions_settings2') ||
    document.getElementById('extensions_settings');
  if (!container) return;

  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);

  const wrapper = document.createElement('div');
  wrapper.id = PANEL_ID;
  wrapper.className = 'stnr-st-settings';

  const header = document.createElement('div');
  header.className = 'inline-drawer';

  const toggle = document.createElement('div');
  toggle.className = 'inline-drawer-toggle inline-drawer-header';
  const title = document.createElement('b');
  title.textContent = 'ST Novel Reader（小说阅读器）';
  const chevron = document.createElement('div');
  chevron.className = 'inline-drawer-icon fa-solid fa-circle-chevron-down down';
  toggle.append(title, chevron);

  const content = document.createElement('div');
  content.className = 'inline-drawer-content';

  const desc = document.createElement('p');
  desc.className = 'stnr-st-desc';
  desc.textContent = '将 SillyTavern 角色聊天作为小说章节库，正文完整保留，书架、进度、排版与生图插件全部独立管理。';

  const btnRow = document.createElement('div');
  btnRow.className = 'stnr-st-actions';

  const hubBtn = document.createElement('button');
  hubBtn.type = 'button';
  hubBtn.className = 'menu_button stnr-st-btn';
  hubBtn.textContent = '书架与总设置';
  hubBtn.addEventListener('click', () => onOpenHub?.('bookshelf'));

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'menu_button stnr-st-btn';
  openBtn.textContent = '继续阅读';
  openBtn.addEventListener('click', () => onOpenReader?.());

  const importBtn = document.createElement('button');
  importBtn.type = 'button';
  importBtn.className = 'menu_button stnr-st-btn';
  importBtn.textContent = '导入 TXT / EPUB';
  importBtn.addEventListener('click', () => onOpenImport?.());

  btnRow.append(hubBtn, openBtn, importBtn);

  const toggles = document.createElement('div');
  toggles.className = 'stnr-st-toggles';

  toggles.appendChild(
    buildCheckboxRow(
      '在聊天顶部显示阅读器入口按钮',
      settings.reader.showEntryButton,
      (checked) => {
        updateReaderSettings({ showEntryButton: checked }, getSTContext());
        const fab = document.getElementById('stnr-floating-entry');
        if (fab) fab.hidden = !checked;
      },
    ),
  );

  toggles.appendChild(
    buildCheckboxRow(
      '点击入口按钮默认打开书架首页（关闭则直接继续阅读当前书）',
      settings.reader.entryTarget !== 'reader',
      (checked) => {
        updateReaderSettings({ entryTarget: checked ? 'bookshelf' : 'reader' }, getSTContext());
      },
    ),
  );

  toggles.appendChild(
    buildCheckboxRow(
      '批量导入时不向酒馆聊天 DOM 实时渲染（推荐，适合长篇和手机端）',
      settings.reader.suppressChatDomDuringImport,
      (checked) => {
        updateReaderSettings({ suppressChatDomDuringImport: checked }, getSTContext());
      },
    ),
  );

  toggles.appendChild(
    buildCheckboxRow(
      '兼容模式：在正文前写入可剥离 HTML 注释标记（默认关闭）',
      settings.reader.writeLegacyMarker,
      (checked) => {
        updateReaderSettings({ writeLegacyMarker: checked }, getSTContext());
      },
    ),
  );

  // Version & manual update controls
  const updaterBox = document.createElement('div');
  updaterBox.className = 'stnr-st-updater';

  const updaterMeta = document.createElement('div');
  updaterMeta.className = 'stnr-st-updater-head';
  const versionLabel = document.createElement('span');
  versionLabel.textContent = `当前版本：v${FALLBACK_VERSION}`;
  getLocalVersion().then((v) => {
    versionLabel.textContent = `当前版本：v${v}`;
  });
  updaterMeta.appendChild(versionLabel);

  const updaterBtns = document.createElement('div');
  updaterBtns.className = 'stnr-st-actions';

  const checkBtn = document.createElement('button');
  checkBtn.type = 'button';
  checkBtn.className = 'menu_button stnr-st-btn';
  checkBtn.textContent = '检查更新';

  const updateBtn = document.createElement('button');
  updateBtn.type = 'button';
  updateBtn.className = 'menu_button stnr-st-btn';
  updateBtn.textContent = '手动更新';

  const reloadBtn = document.createElement('button');
  reloadBtn.type = 'button';
  reloadBtn.className = 'menu_button stnr-st-btn';
  reloadBtn.textContent = '刷新页面';
  reloadBtn.hidden = true;
  reloadBtn.addEventListener('click', () => window.location.reload());

  updaterBtns.append(checkBtn, updateBtn, reloadBtn);

  const updaterStatus = document.createElement('div');
  updaterStatus.className = 'stnr-st-updater-status';
  updaterStatus.textContent = '来源分支：main';

  checkBtn.addEventListener('click', async () => {
    checkBtn.disabled = true;
    updaterStatus.textContent = '正在检查远端版本…';
    try {
      const res = await checkRemoteUpdate();
      updaterStatus.textContent = res.message;
    } finally {
      checkBtn.disabled = false;
    }
  });

  updateBtn.addEventListener('click', async () => {
    updateBtn.disabled = true;
    checkBtn.disabled = true;
    updaterStatus.textContent = '正在调用酒馆扩展更新接口…';
    try {
      const res = await triggerExtensionUpdate(getSTContext());
      updaterStatus.textContent = res.message;
      if (res.needsReload) reloadBtn.hidden = false;
    } finally {
      updateBtn.disabled = false;
      checkBtn.disabled = false;
    }
  });

  updaterBox.append(updaterMeta, updaterBtns, updaterStatus);

  const providerLine = document.createElement('div');
  providerLine.className = 'stnr-st-adapters';
  const providers = getAvailableImageProviders();
  providerLine.textContent = providers.length
    ? `检测到外部生图插件：${providers.map((p) => `${p.name}（${p.available ? '可用' : '不可用'}）`).join(' / ')}`
    : '未检测到外部生图插件（可在书架 → 设置 → 生图插件 中选择）';

  content.append(desc, btnRow, toggles, updaterBox, providerLine);
  header.append(toggle, content);
  wrapper.appendChild(header);
  container.appendChild(wrapper);
}

function buildCheckboxRow(labelText, initialValue, onChange) {
  const row = document.createElement('label');
  row.className = 'stnr-st-check';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = Boolean(initialValue);
  input.addEventListener('change', () => onChange(input.checked));
  const span = document.createElement('span');
  span.textContent = labelText;
  row.append(input, span);
  return row;
}
