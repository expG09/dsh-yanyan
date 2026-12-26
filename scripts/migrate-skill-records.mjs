#!/usr/bin/env node
/**
 * M4 追加 · 旧《技能修改记录》md → `<coreDir>/skill-records/` 的一次性导入脚本。
 *
 * 默认 dry-run（只读源、只报数，不创建/不改目标目录）；加 --apply 才写。
 * 可重复跑：按每条旧记录的 `legacy.source` 去重，第二次 --apply 新增 0 条。
 *
 * 来源（默认）：<coreDir 的上一级>/report-cache/技能修改记录/
 *   - `<技能名>.md`：按 `## ` 小节拆成多条（每条 after.content 是小节原文，含标题行）；
 *     开头标题/引文也保留为一条。时间从标题里尽力解析，解析不出用文件 mtime。
 *   - `_索引.md`：表格行按「技能」列拆到各技能（after.content 是原始整行）；
 *     整份索引原样存进 `_index.jsonl` 一条（不丢信息）。
 * 目标（默认）：<coreDir>/skill-records/（不放在 .dsh/skills 里）。
 *
 * 用法：
 *   node scripts/migrate-skill-records.mjs                   # dry-run（coreDir 从 ~/.dsh/aux-settings.json 读）
 *   node scripts/migrate-skill-records.mjs --apply           # 真写（只追加新记录）
 *   node scripts/migrate-skill-records.mjs --from <dir> --to <recordsDir> --apply --json
 *   node scripts/migrate-skill-records.mjs --core <coreDir> [--json]
 *
 * 只 import node 内置模块与相对路径的 ../lib/skill-records.js、../lib/settings.js。
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { importLegacySkillRecords } from '../lib/skill-records.js';
import { DEFAULT_SETTINGS, readSettings } from '../lib/settings.js';

export const USAGE = [
  '用法: node scripts/migrate-skill-records.mjs [选项]',
  '',
  '  --from <dir>     旧记录目录（默认: <coreDir 的上一级>/report-cache/技能修改记录）',
  '  --to <dir>       目标记录目录（默认: <coreDir>/skill-records）',
  '  --core <dir>     coreDir（默认从 ~/.dsh/aux-settings.json 的 coreDir 读，读不到用 lib/settings.js 默认）',
  '  --apply          真写（默认 dry-run，不创建目录、不写文件）',
  '  --json           输出 JSON（方便核对/落日志）',
  '  --help           看这段',
].join('\n');

export function defaultCoreDir() {
  const settingsFile = join(homedir(), '.dsh', 'aux-settings.json');
  const loaded = readSettings(settingsFile, DEFAULT_SETTINGS);
  const coreDir = loaded && typeof loaded.coreDir === 'string' && loaded.coreDir.trim() !== ''
    ? loaded.coreDir.trim()
    : DEFAULT_SETTINGS.coreDir;
  return resolve(coreDir);
}

export function parseArgs(argv) {
  const args = { apply: false, json: false, help: false, from: '', to: '', core: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--apply') args.apply = true;
    else if (flag === '--json') args.json = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else if (flag === '--from' || flag === '--to' || flag === '--core') {
      const value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`${flag} 需要一个目录参数`);
      args[flag.slice(2)] = value;
      i += 1;
    } else {
      throw new Error(`未知参数：${flag}`);
    }
  }
  return args;
}

/** 运行一次导入；返回 summary（不打印、不退出）。 */
export function runMigration(options = {}) {
  const coreDir = resolve(options.coreDir || defaultCoreDir());
  const recordsDir = options.recordsDir ? resolve(options.recordsDir) : join(coreDir, 'skill-records');
  const legacyDir = options.legacyDir
    ? resolve(options.legacyDir)
    : join(dirname(coreDir), 'report-cache', '技能修改记录');
  if (!existsSync(legacyDir)) {
    throw new Error(`旧技能修改记录目录不存在：${legacyDir}`);
  }
  const result = importLegacySkillRecords({
    legacyDir,
    recordsDir,
    apply: options.apply === true,
  });
  return { ...result, coreDir };
}

export function formatSummary(summary) {
  const lines = [];
  lines.push(`旧技能修改记录 ${summary.apply ? '导入（已写盘）' : 'dry-run（未写盘；加 --apply 才写）'}`);
  lines.push(`  来源：${summary.legacyDir}`);
  lines.push(`  目标：${summary.recordsDir}`);
  lines.push(
    `  计划 ${summary.planned} 条；本次${summary.apply ? '写入' : '将写入'} ${summary.added} 条；已存在跳过 ${summary.skipped} 条`,
  );
  lines.push('  按技能（计划 / 新增 / 跳过）：');
  for (const item of summary.skills) {
    lines.push(`    ${item.skillId}: ${item.planned} / ${item.added} / ${item.skipped}`);
  }
  const warnings = summary.warnings ?? [];
  if (warnings.length > 0) {
    lines.push(`  警告（${warnings.length}）：`);
    for (const warning of warnings.slice(0, 20)) lines.push(`    - ${warning}`);
  }
  return lines.join('\n');
}

export function cli(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`[技能记录迁移] 参数错误：${error.message}\n\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  try {
    const summary = runMigration({
      apply: args.apply,
      legacyDir: args.from,
      recordsDir: args.to,
      coreDir: args.core,
    });
    process.stdout.write(
      args.json ? `${JSON.stringify(summary, null, 2)}\n` : `${formatSummary(summary)}\n`,
    );
  } catch (error) {
    process.stderr.write(`[技能记录迁移] 失败：${error && error.stack ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) cli(process.argv.slice(2));
