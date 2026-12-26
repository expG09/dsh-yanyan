#!/usr/bin/env node
/**
 * M15 一次性迁移：把旧 todo.jsonl（例如空号 T3/T4/T5/T6）按现存行序重编号为 T1..Tn，
 * 同步 counters.T = 当前条数（旧值大也不留空号），index.todo 不一致时只改那个计数。
 *
 * 只碰 coreDir 下的 handover/todo.jsonl、counters.json、index.json；写之前把原文件复制到
 * backupDir（同目录已有同名且内容不同的备份就报错，不覆盖旧备份）。任何一行不是合法 JSON 对象
 * 就拒绝迁移，不丢内容。默认不碰其它真实文件。
 *
 * 用法（在 G:\yanyan-workspace 下）：
 *   node dsh-yanyan/scripts/migrate-todo-renumber.mjs \
 *     --dir G:\yanyan-workspace\yanyan-core --backup G:\yanyan-workspace\_tmp\m15\backup [--dry-run]
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renumberTodo } from '../lib/core-store.js';

const DEFAULT_DIR = 'G:\\yanyan-workspace\\yanyan-core';
const DEFAULT_BACKUP = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '_tmp', 'm15', 'backup');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-m15-${process.pid}`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, file);
}

/** 严格读 JSONL：每一非空行都必须是 JSON 对象；坏行直接拒绝迁移（不静默丢内容）。 */
function readTodoStrict(file) {
  const text = readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  const items = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '') continue;
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (error) {
      throw new Error(`${file}:${i + 1} 不是合法 JSON（${error.message}），拒绝迁移以免丢内容`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`${file}:${i + 1} 顶层不是对象，拒绝迁移以免丢内容`);
    }
    items.push(parsed);
  }
  return items;
}

function readJsonObject(file, label) {
  if (!existsSync(file)) return { exists: false, value: null, valid: false };
  let value;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return { exists: true, value: null, valid: false, error: error.message };
  }
  if (!isPlainObject(value)) {
    return { exists: true, value: null, valid: false, error: `${label} 顶层不是对象` };
  }
  return { exists: true, value, valid: true };
}

/** 复制原文件到备份；已存在且字节相同就复用，不同则报错（绝不覆盖最初的备份）。 */
function backupOnce(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  if (existsSync(dest)) {
    const oldBytes = readFileSync(dest);
    const newBytes = readFileSync(src);
    if (!oldBytes.equals(newBytes)) {
      throw new Error(`备份文件已存在且内容不同，未覆盖：${dest}（请换一个 --backup 目录）`);
    }
    return dest;
  }
  copyFileSync(src, dest);
  return dest;
}

export function migrateTodoRenumber(options = {}) {
  const dir = resolve(options.dir ?? DEFAULT_DIR);
  const backupDir = resolve(options.backupDir ?? DEFAULT_BACKUP);
  const dryRun = Boolean(options.dryRun);
  const warnings = [];

  const todoFile = join(dir, 'handover', 'todo.jsonl');
  const countersFile = join(dir, 'counters.json');
  const indexFile = join(dir, 'index.json');
  if (!existsSync(todoFile)) throw new Error(`找不到待做文件：${todoFile}`);

  const beforeItems = readTodoStrict(todoFile);
  const afterItems = renumberTodo(beforeItems);
  const beforeIds = beforeItems.map((item) => (typeof item.id === 'string' ? item.id : null));
  const afterIds = afterItems.map((item) => item.id);
  const todoChanged = beforeItems.some((item, index) => item.id !== afterItems[index].id);

  const countersRead = readJsonObject(countersFile, 'counters.json');
  if (countersRead.exists && !countersRead.valid) {
    throw new Error(`counters.json 无法解析或不是对象（${countersRead.error}），拒绝迁移`);
  }
  const countersBefore = countersRead.exists ? countersRead.value : { A: 0, B: 0, C: 0, D: 0 };
  const countersAfter = { ...countersBefore, T: afterItems.length };
  const countersChanged = countersRead.exists ? countersBefore.T !== afterItems.length : true;

  const indexRead = readJsonObject(indexFile, 'index.json');
  let indexAfter = null;
  let indexChanged = false;
  if (indexRead.exists && indexRead.valid) {
    indexAfter = { ...indexRead.value, todo: afterItems.length };
    indexChanged = indexRead.value.todo !== afterItems.length;
  } else if (indexRead.exists) {
    warnings.push(`index.json 损坏，未改它：${indexRead.error}`);
  }

  const backup = { todo: null, counters: null, index: null };
  if (!dryRun) {
    if (todoChanged) backup.todo = backupOnce(todoFile, join(backupDir, 'todo.jsonl'));
    if (countersChanged) backup.counters = backupOnce(countersFile, join(backupDir, 'counters.json'));
    if (indexChanged) backup.index = backupOnce(indexFile, join(backupDir, 'index.json'));
    if (todoChanged) {
      atomicWrite(todoFile, afterItems.map((item) => JSON.stringify(item)).join('\n') + (afterItems.length ? '\n' : ''));
    }
    if (countersChanged) {
      atomicWrite(countersFile, `${JSON.stringify(countersAfter, null, 2)}\n`);
    }
    if (indexChanged) {
      atomicWrite(indexFile, `${JSON.stringify(indexAfter, null, 2)}\n`);
    }
  }

  return {
    ok: true,
    dryRun,
    dir,
    backupDir,
    todoCount: afterItems.length,
    beforeIds,
    afterIds,
    todoChanged,
    counters: {
      beforeT: countersRead.exists ? countersBefore.T ?? null : null,
      afterT: afterItems.length,
      changed: countersChanged,
    },
    index: { changed: indexChanged },
    backup,
    warnings,
  };
}

function parseArgs(argv) {
  const out = { dir: DEFAULT_DIR, backup: DEFAULT_BACKUP, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir') out.dir = argv[++i];
    else if (arg === '--backup') out.backup = argv[++i];
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  if (typeof out.dir !== 'string' || out.dir.trim() === '') throw new Error('--dir 需要路径');
  if (typeof out.backup !== 'string' || out.backup.trim() === '') throw new Error('--backup 需要路径');
  return out;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log('用法：node scripts/migrate-todo-renumber.mjs --dir <coreDir> --backup <backupDir> [--dry-run]');
    } else {
      const report = migrateTodoRenumber({ dir: args.dir, backupDir: args.backup, dryRun: args.dryRun });
      console.log(JSON.stringify(report, null, 2));
    }
  } catch (error) {
    console.error(`M15 迁移失败：${error.message}`);
    process.exitCode = 1;
  }
}
