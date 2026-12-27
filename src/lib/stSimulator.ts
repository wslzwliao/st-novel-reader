/**
 * Faithful SillyTavern Host Simulator backed by localStorage.
 * Allows running and verifying the exact `st-novel-reader` ES modules
 * right in the browser preview without modifying any extension code.
 */

import { parseChapters } from '@/st-novel-reader/modules/chapter-parser.js';
import { commitImportToChat } from '@/st-novel-reader/modules/importer.js';

const SIM_STORAGE_KEY = 'stnr_sim_host_v1';

export const COVER_ASSET = '/src/assets/images/novel_cover_mist_lantern_1798357445231.jpg';
export const SCENE_LIBRARY_ASSET = '/src/assets/images/chapter_scene_rainy_library_1798357445345.jpg';
export const SCENE_HARBOR_ASSET = '/src/assets/images/chapter_scene_harbor_dawn_1798357444862.jpg';

export interface SimChatSession {
  chatId: string;
  characterId: number;
  characterName: string;
  cover?: string;
  author?: string;
  chat: any[];
  chatMetadata: Record<string, any>;
}

export interface SimHostState {
  activeChatId: string;
  chats: Record<string, SimChatSession>;
  extensionSettings: Record<string, any>;
}

export const SAMPLE_NOVEL_TXT = `雾山灯影录
作者：江屿（示例测试文本）
本书用于验证 st-novel-reader 的编码检测、章节识别、元数据隔离及正文完整性校验。

第一卷 青岚雨夜

序章 渡口孤灯
暮秋的雨下得极细，落在青石渡口上没有声音，只在灯笼照亮的水洼里荡开一圈圈银白色的纹路。
摆渡人把蓑衣挂在檐下，抬头望向对岸连绵的雾山。山脊尽头那座旧亭子里，今夜比往常早了一刻钟亮起灯火。
“潮涨之前，还有一位客人要来。”他低声自语，顺手拨亮了船头的油灯。

第一章 雨夜书房
　　林舟推开木门时，屋里正弥漫着陈年宣纸与松烟墨混合的气息。
　　高大的拱形木窗外雨丝斜织，水珠顺着玻璃缓缓滑落，把庭院里的竹影折成断断续续的青色。书桌中央那盏黄铜油灯安静地燃着，光晕正好铺满摊开的线装手稿。

“这封信是午后送到的。”窗边的老人没有回头，指尖轻轻按着一只没有落款的牛皮纸袋，“邮戳来自北港，可上面的火漆却还是十年前旧馆的纹样。”

林舟走近两步，将伞倚在门框边。瓷杯里的热茶升起一缕细白雾气，在灯罩旁微微打转后散进阴影。
他没有急着拆信，而是先翻开了桌角那本厚重的目录册。泛黄的纸页间夹着一枚干枯的银杏叶，叶脉下面用铅笔写着一行极小的字：

“卷三缺页，待雨歇后往雾山亭核对。”

　　窗外忽然滚过一声极远的闷雷，书架最上层的玻璃门跟着轻响了一下。林舟合上册子，终于伸手揭开了信封背面的火漆。

第002章 北港来信
　　信纸只有半张，折痕整齐，像是写信人在船舱窄桌上反复斟酌后才落笔。
　　“见字如面。灯塔修缮已近尾声，潮汐表却多出了三天空白。若旧馆仍留有戊辰年航海志，请于立冬前带至北港三号码头。切记勿走官道。”

读完最后一句，林舟抬头看向老人：“三号码头十年前不是已经封闭了吗？”
老人缓缓转过身，眼底映着跳跃的灯火：“正因为封闭了，才会有人把账本藏在那里。”

他拉开书桌最底层的抽屉，取出一枚磨得发亮的铜钥匙，放在信纸旁边。钥匙齿痕很深，柄端刻着一个已经模糊的“潮”字。
雨声渐密。窗台上那只停摆了半年的座钟，在二人沉默的片刻里，忽然发出了一声清脆的滴答。

第三节 雾山石亭
天色未明，山道上的石阶已经被露水打湿。林舟提着油纸灯笼沿溪而上，两侧竹林不时掠过一阵潮冷的山风。
转过第三道石弯时，雾气忽然薄了些。那座半隐在崖壁旁的六角石亭静静立在水边，亭心悬着的纸灯透出温润的琥珀光，把下方迂回的溪流照得像一条缓缓流动的绸带。

亭中石桌上放着一只青釉茶壶，壶身仍带着余温。旁边压着一册包了蓝布封皮的旧笔记本，封面上用毛笔端端正正写着四个字——《雾山抄本》。

番外 黎明前的航标
多年以后，当北港三号码头重新亮起灯塔的光束时，渔船上年轻的水手们已经很少提起那个雨夜。
只有老灯塔守夜人还记得，每个大雾弥漫的清晨，木栈道尽头总会有个穿灰布长衫的旅人，安静地翻看手里那本没有封面的旧书，直到海面第一艘渡船鸣响汽笛。

后记
感谢阅读示例章节。你可以随时打开顶部“存储校验”，查看每条 AI 消息的原文 message.mes 是否与这里显示的文字逐字一致。`;

function createEmptySimState(): SimHostState {
  return {
    activeChatId: 'chat_mist_lantern',
    chats: {
      chat_mist_lantern: {
        chatId: 'chat_mist_lantern',
        characterId: 0,
        characterName: '雾山灯影录',
        cover: COVER_ASSET,
        author: '江屿',
        chat: [],
        chatMetadata: {},
      },
      chat_empty_slot: {
        chatId: 'chat_empty_slot',
        characterId: 1,
        characterName: '新建空白书架',
        author: '',
        chat: [],
        chatMetadata: {},
      },
    },
    extensionSettings: {},
  };
}

let simState: SimHostState = createEmptySimState();
let bootstrapped = false;
const simListeners = new Map<string, Set<(...args: any[]) => void>>();

function persistSim() {
  try {
    localStorage.setItem(SIM_STORAGE_KEY, JSON.stringify(simState));
  } catch {
    // ignore quota errors in preview
  }
}

export function getSimState(): SimHostState {
  return simState;
}

export function getActiveSession(): SimChatSession {
  if (!simState.chats[simState.activeChatId]) {
    simState.activeChatId = Object.keys(simState.chats)[0];
  }
  return simState.chats[simState.activeChatId];
}

export function listSessions(): SimChatSession[] {
  return Object.values(simState.chats);
}

export function buildContextForSession(sessionId?: string) {
  const session = sessionId && simState.chats[sessionId] ? simState.chats[sessionId] : getActiveSession();
  return {
    chat: session.chat,
    chatMetadata: session.chatMetadata,
    chat_metadata: session.chatMetadata,
    extensionSettings: simState.extensionSettings,
    extension_settings: simState.extensionSettings,
    characterId: session.characterId,
    this_chid: session.characterId,
    characters: listSessions().map((s) => ({ name: s.characterName })),
    name2: session.characterName,
    name1: 'Reader',
    chatId: session.chatId,
    getCurrentChatId: () => session.chatId,
    saveSettingsDebounced: () => persistSim(),
    saveSettings: () => persistSim(),
    saveChat: async () => persistSim(),
    saveChatConditional: async () => persistSim(),
    addOneMessage: () => {},
    eventTypes: {
      CHAT_CHANGED: 'chat_id_changed',
      MESSAGE_DELETED: 'message_deleted',
      MESSAGE_EDITED: 'message_edited',
    },
    eventSource: {
      on: (evt: string, fn: (...args: any[]) => void) => {
        if (!simListeners.has(evt)) simListeners.set(evt, new Set());
        simListeners.get(evt)!.add(fn);
      },
      off: (evt: string, fn: (...args: any[]) => void) => {
        simListeners.get(evt)?.delete(fn);
      },
      emit: (evt: string, payload?: any) => {
        simListeners.get(evt)?.forEach((fn) => fn(payload));
      },
    },
  };
}

export function mountGlobalSillyTavernMock() {
  (globalThis as any).SillyTavern = {
    getContext: () => buildContextForSession(),
  };
}

export async function bootstrapSimulator(): Promise<SimHostState> {
  if (bootstrapped) {
    mountGlobalSillyTavernMock();
    return simState;
  }
  bootstrapped = true;

  try {
    const raw = localStorage.getItem(SIM_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.chats && Object.keys(parsed.chats).length > 0) {
        simState = parsed;
        mountGlobalSillyTavernMock();
        return simState;
      }
    }
  } catch {
    // fallback to clean seed
  }

  simState = createEmptySimState();
  mountGlobalSillyTavernMock();

  // Seed initial sample novel using the ACTUAL extension parser + importer
  const parsed = parseChapters(SAMPLE_NOVEL_TXT);
  await commitImportToChat(
    {
      chapters: parsed.chapters,
      bookTitle: '雾山灯影录',
      author: '江屿',
      sourceFileName: '雾山灯影录.txt',
      sourceEncoding: 'utf-8',
      sourceHash: 'seed_mist_lantern_v1',
      allowDuplicateConfirm: true,
    },
    () => {},
    buildContextForSession('chat_mist_lantern'),
  );
  persistSim();
  return simState;
}

export function switchSimChat(chatId: string) {
  if (!simState.chats[chatId]) return;
  simState.activeChatId = chatId;
  mountGlobalSillyTavernMock();
  persistSim();
  simListeners.get('chat_id_changed')?.forEach((fn) => fn(chatId));
}

export function createSimBookChat(title: string, author = ''): SimChatSession {
  const id = `chat_${Date.now().toString(36)}`;
  const nextCharId = Object.keys(simState.chats).length;
  const session: SimChatSession = {
    chatId: id,
    characterId: nextCharId,
    characterName: title.trim() || `新书籍 ${nextCharId + 1}`,
    author: author.trim(),
    chat: [],
    chatMetadata: {},
  };
  simState.chats[id] = session;
  simState.activeChatId = id;
  mountGlobalSillyTavernMock();
  persistSim();
  return session;
}

export function deleteSimBookChat(chatId: string) {
  const ids = Object.keys(simState.chats);
  if (ids.length <= 1) return;
  delete simState.chats[chatId];
  if (simState.activeChatId === chatId) {
    simState.activeChatId = Object.keys(simState.chats)[0];
  }
  mountGlobalSillyTavernMock();
  persistSim();
}

export function persistSimNow() {
  persistSim();
}

export function stripChapterExtraForRecoveryTest(messageIndex: number) {
  const session = getActiveSession();
  const msg = session.chat[messageIndex];
  if (!msg) return false;
  delete msg.extra;
  persistSim();
  return true;
}

export async function resetSimulatorData() {
  localStorage.removeItem(SIM_STORAGE_KEY);
  bootstrapped = false;
  return bootstrapSimulator();
}

/**
 * Enable or disable a faithful mock of `globalThis.STBaiBaiImage`
 * so users can verify both installed & uninstalled states live.
 */
export function setMockBaiBaiEnabled(enabled: boolean) {
  if (!enabled) {
    delete (globalThis as any).STBaiBaiImage;
    return;
  }

  let toggleIdx = 0;
  (globalThis as any).STBaiBaiImage = {
    getCharacters: async () => [
      { id: 'char_linzhou', name: '林舟', tags: '青年旅人, 灰布长衫, 提灯' },
      { id: 'char_elder', name: '守馆老人', tags: '白发, 旧眼镜, 书房' },
      { id: 'char_ferryman', name: '摆渡人', tags: '蓑衣, 竹笠, 秋雨' },
    ],
    getBackendStatus: async () => ({
      ready: true,
      backend: 'ComfyUI (模拟后端)',
      label: '已检测到 STBaiBaiImage（演示模拟）',
    }),
    subscribe: () => () => {},
    generate: async (options: any, callbacks?: any) => {
      callbacks?.onProgress?.('25% 解析提示词');
      await new Promise((r) => setTimeout(r, 260));
      callbacks?.onProgress?.('70% 绘制场景细节');
      await new Promise((r) => setTimeout(r, 320));
      const useLibrary = String(options?.prompt || '').includes('书房') || String(options?.prompt || '').includes('窗') || toggleIdx % 2 === 0;
      toggleIdx++;
      const assetUrl = useLibrary ? SCENE_LIBRARY_ASSET : SCENE_HARBOR_ASSET;
      // Return real local image asset URL wrapped nicely (compatible with dataUrl/url fallback)
      callbacks?.onProgress?.('100% 完成');
      return {
        dataUrl: assetUrl,
        backend: 'ST-BaiBai-Image Simulator',
        seed: 20261226 + toggleIdx,
      };
    },
  };
}
