#!/usr/bin/env node
/**
 * 预建 / 刷新联想索引（2026-12-22，对应 T1 的「第一步」）。
 *
 * 读 coreDir 里的 D 区条目 + 交接待做/每日 + 人物 + 日记 + 想说，算好向量写进
 * <coreDir>/recall-index.json。平时插件 pre-step 也会增量刷新；这个脚本用于首次预建
 * 或离线重建（免得第一轮等嵌入）。
 *
 * 用法：
 *   node scripts/build-recall-index.mjs
 *   node scripts/build-recall-index.mjs --dir G:\yanyan-workspace\yanyan-core
 *   可选：--model qwen3-embedding:0.6b --url http://127.0.0.1:11434
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../lib/core-store.js';
import { DEFAULT_SETTINGS, normalizeSettings } from '../lib/settings.js';
import { recallIndexPath, refreshRecallIndex } from '../lib/core-recall.js';

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function loadSettings() {
  try {
    const raw = JSON.parse(readFileSync(join(homedir(), '.dsh', 'aux-settings.json'), 'utf8'));
    return normalizeSettings(raw, DEFAULT_SETTINGS);
  } catch {
    return DEFAULT_SETTINGS;
  }
}

const settings = loadSettings();
const dir = arg('--dir', settings.coreDir);
const model = arg('--model', settings.recallModel);
const url = arg('--url', settings.recallUrl);
const store = createStore(dir);
const started = Date.now();
const result = await refreshRecallIndex({
  store,
  settings: { ...settings, recallModel: model, recallUrl: url },
  now: () => new Date(),
});
const total = Object.keys(result.index.items).length;
console.log(`联想索引：${total} 条（这次新嵌入 ${result.embedded} 条）· ${Date.now() - started}ms`);
console.log(`索引文件：${recallIndexPath(store)}`);
console.log(`模型：${result.index.model} · 更新时间：${result.index.updatedAt ?? '(未变)'}`);
