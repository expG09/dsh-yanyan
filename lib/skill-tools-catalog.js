/**
 * M14 附带工具管理页的只读目录（纯 ESM，不 import 任何 @deepseek-ai 包）。
 *
 * - `listSkillTools(settings, { moduleEnabled })` → `/api/aux/skill-tools` 的 tools 数组：
 *   `{ id, name, desc, intro, introEn, enabled, active, docPath }`。
 *   - `desc` 直接取工具定义里的 description（单一来源，不另写一份，也不改它）；
 *   - `intro`（中）/ `introEn`（英）是给管理页看的几行短介绍（干什么 / 什么时候用 / 注意点）；
 *   - `enabled` 是单工具开关（settings.skillToolsEnabled[id]）；`active` 还要看总模块开没开；
 *   - **列表不带文档全文**，只给相对路径 `docPath`；全文按需走 `readSkillToolDoc(id)`。
 * - `readSkillToolDoc(id)` 只读插件根下 `skills/<dir>/NOTES.md`，不认识 / 非法 id 返回 null；
 *   路径写死在这张表里（不接受调用方拼路径）。读失败返回 `{ error }`，不抛。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_TOOL_IDS, skillToolEnabled } from './settings.js';
import { buildMemeLookupTool } from './skill-meme.js';

/** 插件根目录（lib/ 的上一级）；文档路径相对它解析。 */
export const SKILL_TOOLS_PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 每个工具的维护文档相对路径 + 短介绍（中 / 英）。
 * 写死相对路径，不拼用户输入；`docPath` 用正斜杠，页面直接展示。
 */
const SKILL_TOOL_META = {
  meme_lookup: {
    docPath: 'skills/meme-lookup/NOTES.md',
    intro: {
      zh: '查梗时用：给一个梗名或网络用语，返回梗Wiki 的标题、摘要、tags 与来源链接（最多 3 条）。梗Wiki 没收录不等于梗不存在，可以换个说法，或去萌娘百科、搜索兜底。',
      en: 'For looking up a meme or piece of internet slang: returns up to 3 cnmeme.wiki entries with title, summary, tags and source links. Not being on cnmeme.wiki does not mean the meme does not exist — rephrase, or fall back to Moegirlpedia / web search.',
    },
  },
};

/** 每个工具的描述都从对应 builder 取（只建定义、不执行），保证与注册时的那份一致。 */
const SKILL_TOOL_DESC = {
  meme_lookup: buildMemeLookupTool().description,
};

/** 目录（按 SKILL_TOOL_IDS 的顺序）：`{ id, name, desc, intro, introEn, docPath }`。 */
export const SKILL_TOOL_CATALOG = Object.freeze(
  SKILL_TOOL_IDS.map((id) => {
    const meta = SKILL_TOOL_META[id];
    return Object.freeze({
      id,
      name: id,
      desc: SKILL_TOOL_DESC[id],
      intro: meta.intro.zh,
      introEn: meta.intro.en,
      docPath: meta.docPath,
    });
  }),
);

/** id → 目录项；不认识返回 null。 */
export function skillToolById(id) {
  return SKILL_TOOL_CATALOG.find((tool) => tool.id === id) ?? null;
}

/**
 * 列表用的工具快照：enabled = 单工具开关；active = 总模块也开着且单工具开着。
 * 不带文档全文。
 */
export function listSkillTools(settings, { moduleEnabled = true } = {}) {
  return SKILL_TOOL_CATALOG.map((tool) => {
    const enabled = skillToolEnabled(settings, tool.id);
    return {
      id: tool.id,
      name: tool.name,
      desc: tool.desc,
      intro: tool.intro,
      introEn: tool.introEn,
      enabled,
      active: moduleEnabled === true && enabled,
      docPath: tool.docPath,
    };
  });
}

/**
 * 按 id 读维护文档全文（只读）。id 必须在目录里，路径只来自 SKILL_TOOL_CATALOG。
 * 返回 `{ id, docPath, absPath, text }`；读失败 `{ id, docPath, absPath, error }`；未知 id → null。
 */
export function readSkillToolDoc(id) {
  const tool = typeof id === 'string' ? skillToolById(id) : null;
  if (!tool) return null;
  const absPath = join(SKILL_TOOLS_PLUGIN_ROOT, ...tool.docPath.split('/'));
  try {
    return { id: tool.id, docPath: tool.docPath, absPath, text: readFileSync(absPath, 'utf8') };
  } catch (err) {
    return { id: tool.id, docPath: tool.docPath, absPath, error: String(err?.message ?? err) };
  }
}
