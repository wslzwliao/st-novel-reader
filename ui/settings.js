/**
 * st-novel-reader: SillyTavern Extensions Drawer Settings Panel
 * Mounts inside `#extensions_settings2` (fallback `#extensions_settings`).
 */

import { listAdapters } from '../modules/integrations.js';
import { ensureExtensionSettings, getSTContext, updateReaderSettings } from '../modules/storage.js';

const PANEL_ID = 'stnr-extension-settings-panel';

export function mountSettingsPanel({ onOpenReader, onOpenImport }) {
  if (document.getElementById(PANEL_ID)) return;

  const container =
    document.getElementById('extensions_settings2') ||
    document.getElementById('extensions_settings');
  if (!container) return;

  const ctx = getSTContext();
  const settings = ensureExtensionSettings(ctx);
  const adapters = listAdapters();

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
  desc.textContent = '将当前 SillyTavern 角色聊天记录作为小说章节库，正文完整保留，元信息与正文完全分离。';

  const btnRow = document.createElement('div');
  btnRow.className = 'stnr-st-actions';

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'menu_button stnr-st-btn';
  openBtn.textContent = '打开阅读器';
  openBtn.addEventListener('click', () => onOpenReader?.());

  const importBtn = document.createElement('button');
  importBtn.type = 'button';
  importBtn.className = 'menu_button stnr-st-btn';
  importBtn.textContent = '导入 TXT 小说';
  importBtn.addEventListener('click', () => onOpenImport?.());

  btnRow.append(openBtn, importBtn);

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
      '批量导入时不向酒馆聊天 DOM 实时渲染（推荐，适合 Termux 长篇）',
      settings.reader.suppressChatDomDuringImport,
      (checked) => {
        updateReaderSettings({ suppressChatDomDuringImport: checked }, getSTContext());
      },
    ),
  );

  toggles.appendChild(
    buildCheckboxRow(
      '兼容模式：在正文前写入可剥离 HTML 注释标记（默认关闭以保持正文 100% 纯净）',
      settings.reader.writeLegacyMarker,
      (checked) => {
        updateReaderSettings({ writeLegacyMarker: checked }, getSTContext());
      },
    ),
  );

  const adapterLine = document.createElement('div');
  adapterLine.className = 'stnr-st-adapters';
  adapterLine.textContent = adapters.length
    ? `已注册适配器：${adapters.map((a) => `${a.name}（${a.available ? '可用' : '未安装'}）`).join(' / ')}`
    : '当前未注册外部适配器';

  content.append(desc, btnRow, toggles, adapterLine);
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
