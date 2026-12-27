/**
 * Interactive browser verification suite running directly against the real
 * `st-novel-reader` ES modules.
 */

import {
  computeContentHash,
  decodeTextBytes,
  mergeChapterWithNext,
  parseChapters,
  splitChapterAtOffset,
} from '@/st-novel-reader/modules/chapter-parser.js';
import { commitImportToChat, detectDuplicateImport } from '@/st-novel-reader/modules/importer.js';
import { extractChaptersFromChat } from '@/st-novel-reader/modules/reader.js';
import { addBookmark, listBookmarks } from '@/st-novel-reader/modules/bookmarks.js';
import {
  getBaiBaiBackendStatus,
  getBaiBaiCharacters,
  isBaiBaiAvailable,
} from '@/st-novel-reader/modules/baibai-image.js';
import { emit, on } from '@/st-novel-reader/modules/integrations.js';

export interface TestCaseResult {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
  durationMs: number;
}

function makeTempContext(chatId: string, name: string, failSave = false) {
  return {
    chat: [] as any[],
    chatMetadata: {} as Record<string, any>,
    extensionSettings: {} as Record<string, any>,
    characterId: 0,
    characters: [{ name }],
    name2: name,
    chatId,
    getCurrentChatId: () => chatId,
    saveSettingsDebounced: () => {},
    saveChat: async () => {
      if (failSave) throw new Error('模拟磁盘保存失败');
    },
  };
}

export async function runExtensionVerificationSuite(): Promise<TestCaseResult[]> {
  const results: TestCaseResult[] = [];

  const run = async (id: string, name: string, fn: () => Promise<string> | string) => {
    const start = performance.now();
    try {
      const detail = await fn();
      results.push({ id, name, passed: true, detail, durationMs: Math.round(performance.now() - start) });
    } catch (err: any) {
      results.push({
        id,
        name,
        passed: false,
        detail: err?.message || String(err),
        durationMs: Math.round(performance.now() - start),
      });
    }
  };

  await run('encoding-bom', 'UTF-8 BOM 自动检测与剥离', () => {
    const enc = new TextEncoder().encode('序章 开始\n正文内容。');
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc]);
    const res = decodeTextBytes(bytes, 'auto');
    if (res.encoding !== 'utf-8-bom' || !res.bomRemoved) throw new Error(`识别结果异常：${res.encoding}`);
    return `识别为 ${res.encoding}，已无损剥离 BOM`;
  });

  await run('encoding-gbk', 'GBK / GB18030 中文老 TXT 解码', () => {
    // "第一章\n第一段" in GBK
    const gbkBytes = new Uint8Array([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2, 0x0a, 0xb5, 0xda, 0xd2, 0xbb, 0xb6, 0xce]);
    const res = decodeTextBytes(gbkBytes, 'auto');
    if (!res.text.startsWith('第一章')) throw new Error(`解码结果不匹配：${res.text}`);
    return `识别为 ${res.encoding} → "${res.text.replace('\n', ' / ')}"`;
  });

  await run('chapter-regex', '多格式章节识别（卷/章/节/回/部/序/番外/Chapter）', () => {
    const txt = [
      '简介段落。',
      '第一卷 风起',
      '序章 启程',
      '正文A',
      '第001章 初见',
      '正文B',
      '第三节 夜雨',
      '正文C',
      '第十回 终局',
      '正文D',
      '第三部 远行',
      '番外 故人',
      '正文E',
      '后记',
      '正文F',
      'Chapter 2 Return',
      'Body text.',
    ].join('\n');
    const res = parseChapters(txt);
    if (res.error || res.chapters.length !== 10) {
      throw new Error(`预期 10 项，实际 ${res.chapters.length}（错误：${res.error}）`);
    }
    return `成功识别 ${res.chapters.length} 项，含前言与中英混合章节`;
  });

  await run('split-merge', '手动拆分与合并无损校验', () => {
    const sample = parseChapters('第一章 测试\n第一句。第二句。第三句。');
    const split = splitChapterAtOffset(sample.chapters, 0, 4, '第一章（续）');
    if (split[0].content + split[1].content !== sample.chapters[0].content) {
      throw new Error('拆分后字符不一致');
    }
    const merged = mergeChapterWithNext(split, 0, false);
    if (merged[0].content !== sample.chapters[0].content) {
      throw new Error('合并后字符不一致');
    }
    return '拆分与合并前后正文逐字一致';
  });

  await run('batch-200', '200 章批量导入与正文零污染校验', async () => {
    const lines: string[] = [];
    for (let i = 1; i <= 200; i++) {
      lines.push(`第${String(i).padStart(3, '0')}章 篇章${i}`);
      lines.push(`正文内容 ${i}。\n保留“标点”与换行！\n`);
    }
    const parsed = parseChapters(lines.join('\n'));
    const ctx = makeTempContext('t_200', '长篇测试');
    const res = await commitImportToChat(
      { chapters: parsed.chapters, bookTitle: '长篇测试', sourceHash: 'hash_200' },
      () => {},
      ctx,
    );
    if (res.importedCount !== 200 || !res.integrityVerified) throw new Error('导入数量或校验失败');
    for (let i = 0; i < 200; i++) {
      if (ctx.chat[i].mes !== parsed.chapters[i].content) throw new Error(`第 ${i + 1} 章正文被改动`);
      if (ctx.chat[i].mes.includes('ST-NOVEL-READER')) throw new Error('元数据标记混入了正文');
    }
    return '200 条 AI 消息逐字校验通过，正文零标记污染';
  });

  await run('rollback', '保存失败事务回滚测试', async () => {
    const parsed = parseChapters('第一章 测试\n内容一\n第二章 测试\n内容二');
    const ctx = makeTempContext('t_rb', '回滚测试', true);
    let threw = false;
    try {
      await commitImportToChat({ chapters: parsed.chapters, bookTitle: '回滚' }, () => {}, ctx);
    } catch {
      threw = true;
    }
    if (!threw || ctx.chat.length !== 0) throw new Error('失败后未回滚干净');
    return 'saveChat() 报错时已完整回滚，残留消息数 = 0';
  });

  await run('duplicate', '重复导入检测与跳过', async () => {
    const parsed = parseChapters('第一章 唯一\n这是唯一正文内容。');
    const ctx = makeTempContext('t_dup', '去重测试');
    await commitImportToChat({ chapters: parsed.chapters, bookTitle: '去重', sourceHash: 'same_src' }, () => {}, ctx);
    const dup = detectDuplicateImport(parsed.chapters, 'same_src', ctx);
    if (!dup.hasDuplicates) throw new Error('未能检出重复章节');
    const skip = await commitImportToChat(
      { chapters: parsed.chapters, bookTitle: '去重', sourceHash: 'same_src', skipDuplicates: true },
      () => {},
      ctx,
    );
    if (skip.importedCount !== 0 || skip.skippedCount !== 1) throw new Error('跳过重复失败');
    return '重复章节已准确拦截并跳过';
  });

  await run('recovery', 'message.extra 丢失恢复测试', async () => {
    const parsed = parseChapters('第一章 恢复测试\n这是一段用于验证恢复索引的完整正文。');
    const ctx = makeTempContext('t_rec', '恢复测试');
    await commitImportToChat({ chapters: parsed.chapters, bookTitle: '恢复测试' }, () => {}, ctx);
    delete ctx.chat[0].extra;
    const recovered = extractChaptersFromChat(ctx);
    if (recovered.length !== 1 || recovered[0].recoveredFrom !== 'recoveryIndex') {
      throw new Error('未能从 recoveryIndex 恢复章节');
    }
    if (computeContentHash(recovered[0].content) !== parsed.chapters[0].contentHash) {
      throw new Error('恢复正文哈希不一致');
    }
    return '成功通过 chat_metadata.recoveryIndex 恢复章节及原文';
  });

  await run('isolation', '跨书签与聊天记录隔离', async () => {
    const ctxA = makeTempContext('book_a', '甲书');
    const ctxB = makeTempContext('book_b', '乙书');
    await addBookmark({ chapterId: 'c1', chapterIndex: 0, chapterTitle: '甲书第一章' }, ctxA);
    if (listBookmarks(ctxA).length !== 1 || listBookmarks(ctxB).length !== 0) {
      throw new Error('跨书籍书签发生串数据');
    }
    return '不同书籍（聊天）进度与书签完全独立';
  });

  await run('integrations', '第三方事件总线与柏宝绘状态探测', async () => {
    let seen = false;
    const unsub = on('verify:ping', (v: any) => {
      seen = v === 'pong';
    });
    emit('verify:ping', 'pong');
    unsub();
    if (!seen) throw new Error('事件总线未触发');
    const available = isBaiBaiAvailable();
    const status = await getBaiBaiBackendStatus();
    const chars = await getBaiBaiCharacters();
    return `事件总线正常 · 柏宝绘${available ? `可用（${chars.length} 角色，${status.label}）` : '未启用（降级正常）'}`;
  });

  return results;
}
