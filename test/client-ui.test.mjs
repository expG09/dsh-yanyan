/**
 * M11 设置页 UI 冒烟（普通 node，不用真 DSH、不用浏览器）：
 * 用最小假 React 渲染 client.js 的设置页，验证「模块」10 个开关与「会话压缩」设置：
 *   - 默认全开 / compactMode=off / compactStartPercent=40（旧设置缺这些字段时也一样）；
 *   - 改 → 暂存 → 保存（POST /api/aux/settings 带 modules / compactMode / compactStartPercent）；
 *   - 起始水位只收 0–100 整数、模式只认三档（错就地拦住，不发请求）；
 *   - 中英字典 key 完全对齐、模块 id 与 lib/settings.js 的 MODULE_IDS 一致；
 *   - 宿主 locale 可用时走 ctx.locale（register + bind），不可用/抛错时中文兜底；
 *   - locale/zh.json 与 locale/en.json 的 meta 键一致、简介提到新设置。
 * fetch 全部是内存假数据；不读写真实设置 / 数据。
 *
 * 跑法：`node test/client-ui.test.mjs`
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_SETTINGS, MODULE_IDS as HOST_MODULE_IDS, normalizeSettings } from '../lib/settings.js';
import { listSkillTools } from '../lib/skill-tools-catalog.js';
import { createToolRegistry } from '../lib/tool-registry.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'client.js'), 'utf8');

/** 设置页里模块的展示顺序（M11 开发文档的顺序；与宿主 MODULE_IDS 只是集合相等、顺序不同）。 */
const DISPLAY_ORDER = [
  'aux-state',
  'aux-clock',
  'aux-reminders',
  'core-wiring',
  'core-api',
  'core-tools',
  'skill-admin',
  'doctor',
  'core-compact',
  'skill-tools',
  'core-recall',
  'idle-heartbeat',
];

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

/* ---------- 最小假 React（hooks 按组件路径存档；与 _tmp/m6-client-smoke.mjs 同一套） ---------- */
function createRuntime() {
  const instances = new Map();
  let currentInst = null;
  let hookIndex = 0;
  let effects = [];
  let dirty = false;
  let rootElement = null;

  const sameDeps = (a, b) =>
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));

  const React = {
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity);
      const p = props || {};
      if (!('children' in p)) p.children = flat.length <= 1 ? flat[0] : flat;
      return { type, props: p, children: flat };
    },
    useState(init) {
      const inst = currentInst;
      const i = hookIndex++;
      if (!(i in inst.hooks)) inst.hooks[i] = { value: typeof init === 'function' ? init() : init };
      const cell = inst.hooks[i];
      const set = (v) => {
        const next = typeof v === 'function' ? v(cell.value) : v;
        if (!Object.is(next, cell.value)) {
          cell.value = next;
          dirty = true;
        }
      };
      return [cell.value, set];
    },
    useRef(init) {
      const inst = currentInst;
      const i = hookIndex++;
      if (!(i in inst.hooks)) inst.hooks[i] = { current: init };
      return inst.hooks[i];
    },
    useEffect(fn, deps) {
      const inst = currentInst;
      const i = hookIndex++;
      const prev = inst.hooks[i];
      if (!prev || !sameDeps(prev.deps, deps)) {
        inst.hooks[i] = { deps };
        effects.push({ fn, inst, i });
      }
    },
    useCallback(fn, deps) {
      const inst = currentInst;
      const i = hookIndex++;
      const prev = inst.hooks[i];
      if (!prev || !sameDeps(prev.deps, deps)) {
        inst.hooks[i] = { deps, fn };
        return fn;
      }
      return prev.fn;
    },
  };

  function expand(node, path) {
    if (node === null || node === undefined || node === false || node === true) return null;
    if (typeof node === 'string' || typeof node === 'number') return { text: String(node), children: [] };
    if (Array.isArray(node)) {
      const out = [];
      node.forEach((child, i) => {
        const sub = expand(child, path + '.' + i);
        if (Array.isArray(sub)) out.push(...sub);
        else if (sub) out.push(sub);
      });
      return out;
    }
    if (typeof node.type === 'function') {
      let inst = instances.get(path);
      if (!inst) {
        inst = { hooks: [] };
        instances.set(path, inst);
      }
      const prevInst = currentInst;
      const prevIndex = hookIndex;
      currentInst = inst;
      hookIndex = 0;
      let out;
      try {
        out = node.type(node.props || {});
      } finally {
        currentInst = prevInst;
        hookIndex = prevIndex;
      }
      return expand(out, path + '.out');
    }
    const children = [];
    node.children.forEach((child, i) => {
      const sub = expand(child, path + '.' + i);
      if (Array.isArray(sub)) children.push(...sub);
      else if (sub) children.push(sub);
    });
    return { type: node.type, props: node.props || {}, text: '', children };
  }

  async function settle() {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  }

  async function commit() {
    let tree = null;
    for (let round = 0; round < 40; round += 1) {
      dirty = false;
      effects = [];
      tree = expand(rootElement, 'root');
      const fx = effects;
      effects = [];
      for (const e of fx) e.fn();
      await settle();
      if (!dirty) return tree;
    }
    throw new Error('too many re-renders');
  }

  function textOf(node) {
    if (!node) return '';
    if (node.text) return node.text;
    return (node.children || []).map(textOf).join(' ');
  }

  function findButtons(node, out = []) {
    if (!node) return out;
    if (node.type === 'button') out.push(node);
    for (const c of node.children || []) findButtons(c, out);
    return out;
  }

  function findInputs(node, out = []) {
    if (!node) return out;
    if (['input', 'textarea', 'select'].includes(node.type)) out.push(node);
    for (const c of node.children || []) findInputs(c, out);
    return out;
  }

  async function mount(element) {
    rootElement = element;
    return commit();
  }
  async function rerender() {
    return commit();
  }
  return { React, mount, rerender, textOf, findButtons, findInputs };
}

/* ---------- 加载 client.js ---------- */
function loadPlugin(runtime) {
  let config = null;
  const win = { __ModuleLoader__: { load(c) { config = c; } } };
  // eslint-disable-next-line no-new-func
  new Function('window', source)(win);
  assert.ok(config, 'window.__ModuleLoader__.load 应被调用');
  assert.equal(config.id, 'dsh-yanyan');
  return config.factory((name) => {
    if (name === 'react') return runtime.React;
    throw new Error('未知 require: ' + name);
  });
}

/**
 * 旧设置（M11 之前）：不带 modules / compactMode / compactStartPercent，
 * 但故意留着旧三档提醒字段（handoverPercent 等）——验证撤 UI 后不读写也不覆盖它们。
 */
const baseSettings = {
  scopeSessions: [],
  clockFile: 'C:\\fake\\clock.md',
  clockIntervalHours: 6,
  handoverDir: '',
  injectPerTurn: true,
  handoverTemplateEnabled: true,
  compactSoonHandoverEnabled: true,
  nearlyFullHandoverEnabled: true,
  handoverPercent: 50,
  compactSoonPercent: 75,
  nearlyFullPercent: 90,
  sessionExtras: {},
  coreDir: 'C:\\fake\\core',
  coreABudgetTokens: 4096,
  coreInjectA: true,
  coreBStart: true,
  coreBWatermark: true,
  coreInjectC: true,
};

/**
 * 挂一块设置页（Panel → 切到「设置」tab）。fetch 全内存：
 * GET/POST /api/aux/settings、GET /core/stats、GET /core/entries；其它一律 404。
 */
async function openSettings({ locale, settings } = {}) {
  const rt = createRuntime();
  const plugin = loadPlugin(rt);
  const calls = [];
  let stored = JSON.parse(JSON.stringify({ ...baseSettings, ...(settings || {}) }));
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

  globalThis.fetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const path = String(url).split('?')[0];
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/api/aux/settings') {
      return json(200, { ok: true, settings: JSON.parse(JSON.stringify(stored)) });
    }
    if (method === 'POST' && path === '/api/aux/settings') {
      stored = { ...stored, ...(body || {}) };
      return json(200, { ok: true, settings: JSON.parse(JSON.stringify(stored)) });
    }
    if (method === 'GET' && path === '/api/aux/core/stats') {
      return json(200, {
        ok: true,
        a: { tokens: 0, limit: 4096, overBudget: false },
        zones: { A: { total: 0, enabled: 0 }, B: { total: 0, enabled: 0 }, C: { total: 0, enabled: 0 }, D: { total: 0, enabled: 0 } },
        warnings: [],
      });
    }
    if (method === 'GET' && path === '/api/aux/core/entries') return json(200, { ok: true, entries: [], warnings: [] });
    return json(404, { ok: false, error: 'mock 404 ' + method + ' ' + path });
  };

  const registrations = [];
  const slots = {
    inject(name, fn) { fn(); },
    register(meta, render) { registrations.push({ meta, render }); },
  };
  const ctx = { get(name) { return name === 'slots' ? slots : undefined; } };
  if (locale) {
    ctx.locale = locale;
    ctx.effect = (fn) => fn();
  }
  plugin.apply(ctx);

  const section = registrations.find((r) => r.meta.name === 'settings.section');
  assert.ok(section, 'settings.section 应注册');
  const tree0 = await rt.mount(section.render());
  const tab = rt.findButtons(tree0).find((b) => rt.textOf(b).trim() === '设置');
  assert.ok(tab, '应有「设置」tab');
  tab.props.onClick();
  const tree = await rt.rerender();
  const readStored = () => JSON.parse(JSON.stringify(stored));
  return { rt, tree, calls, readStored };
}

/**
 * v3 拆包后的「工具」tab 冒烟：fetch 全内存。
 * 工具列表用真实 listSkillTools + 一个假注册表（三件假工具——核心不再知道具体工具，扩展登记什么就显示什么）；
 * GET /api/aux/skill-tools/<id>/doc 返回登记项 readDoc() 的文本；
 * POST /api/aux/settings 用 normalizeSettings 合并。
 */
const TOOLS_FIXTURE = [
  {
    id: 'alpha_tool',
    title: { zh: '甲工具 · alpha_tool', en: 'Alpha tool · alpha_tool' },
    params: { zh: '参数甲（必填）', en: 'param alpha (required)' },
    intro: { zh: '甲的中文介绍：第一件假扩展工具。', en: 'Alpha english intro: the first fake extension tool.' },
    docPath: 'docs/alpha/NOTES.md',
    doc: '# alpha 维护笔记\n第一件假工具的文档。',
  },
  {
    id: 'beta_tool',
    title: { zh: '乙工具 · beta_tool', en: 'Beta tool · beta_tool' },
    params: { zh: '参数乙（可选）', en: 'param beta (optional)' },
    intro: { zh: '乙的中文介绍：第二件假扩展工具。', en: 'Beta english intro: the second fake extension tool.' },
    docPath: 'docs/beta/NOTES.md',
    doc: '# beta 维护笔记\n第二件假工具的文档。',
  },
  {
    id: 'gamma_tool',
    title: { zh: '丙工具 · gamma_tool', en: 'Gamma tool · gamma_tool' },
    params: { zh: '参数丙', en: 'param gamma' },
    intro: { zh: '丙的中文介绍：第三件假扩展工具。', en: 'Gamma english intro: the third fake extension tool.' },
    docPath: 'docs/gamma/NOTES.md',
    doc: '# gamma 维护笔记\n第三件假工具的文档。',
  },
];
const toolsRegistry = createToolRegistry();
for (const t of TOOLS_FIXTURE) {
  toolsRegistry.register({
    id: t.id,
    title: t.title,
    params: t.params,
    intro: t.intro,
    docPath: t.docPath,
    description: t.id + ' 的短描述',
    readDoc: () => t.doc,
    build: () => ({ name: t.id, description: t.id + ' 的短描述', parameters: {}, execute: async () => ({ ok: true }) }),
  });
}

async function openTools({ locale, settings, moduleEnabled = true } = {}) {
  const rt = createRuntime();
  const plugin = loadPlugin(rt);
  const calls = [];
  const normalize = (s) => normalizeSettings(s, DEFAULT_SETTINGS);
  let stored = normalize({ ...baseSettings, ...(settings || {}) });
  const moduleOn = moduleEnabled !== false;
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

  globalThis.fetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const path = String(url).split('?')[0];
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/api/aux/skill-tools') {
      return json(200, {
        ok: moduleOn,
        moduleEnabled: moduleOn,
        ...(moduleOn ? {} : { disabled: true, error: '模块已关闭：skill-tools' }),
        tools: listSkillTools(stored, { moduleEnabled: moduleOn, registry: toolsRegistry }),
      });
    }
    const docRoute = /^\/api\/aux\/skill-tools\/([^/]+)\/doc$/.exec(path);
    if (method === 'GET' && docRoute) {
      const id = decodeURIComponent(docRoute[1]);
      const tool = toolsRegistry.get(id);
      if (!tool) return json(404, { ok: false, error: '未知工具：' + id });
      return json(200, { ok: true, id, path: tool.docPath, text: tool.readDoc() });
    }
    if (method === 'GET' && path === '/api/aux/settings') {
      return json(200, { ok: true, settings: JSON.parse(JSON.stringify(stored)) });
    }
    if (method === 'POST' && path === '/api/aux/settings') {
      stored = normalize({ ...stored, ...(body || {}) });
      return json(200, { ok: true, settings: JSON.parse(JSON.stringify(stored)) });
    }
    if (method === 'GET' && path === '/api/aux/core/stats') {
      return json(200, {
        ok: true,
        a: { tokens: 0, limit: 4096, overBudget: false },
        zones: { A: { total: 0, enabled: 0 }, B: { total: 0, enabled: 0 }, C: { total: 0, enabled: 0 }, D: { total: 0, enabled: 0 } },
        warnings: [],
      });
    }
    if (method === 'GET' && path === '/api/aux/core/entries') return json(200, { ok: true, entries: [], warnings: [] });
    return json(404, { ok: false, error: 'mock 404 ' + method + ' ' + path });
  };

  const registrations = [];
  const slots = {
    inject(name, fn) { fn(); },
    register(meta, render) { registrations.push({ meta, render }); },
  };
  const ctx = { get(name) { return name === 'slots' ? slots : undefined; } };
  if (locale) {
    ctx.locale = locale;
    ctx.effect = (fn) => fn();
  }
  plugin.apply(ctx);

  const section = registrations.find((r) => r.meta.name === 'settings.section');
  assert.ok(section, 'settings.section 应注册');
  const tree0 = await rt.mount(section.render());
  const wantLabel = locale ? 'Tools' : '工具';
  const tab = rt.findButtons(tree0).find((b) => rt.textOf(b).trim() === wantLabel);
  assert.ok(tab, '应有「' + wantLabel + '」tab');
  tab.props.onClick();
  const tree = await rt.rerender();
  const readStored = () => JSON.parse(JSON.stringify(stored));
  return { rt, tree, calls, readStored };
}

/** 挂主面板（默认核心 tab），用内存里的条目列表驱动。 */
async function openCore(entries) {
  const rt = createRuntime();
  const plugin = loadPlugin(rt);
  const calls = [];
  const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  globalThis.fetch = async (url, opts = {}) => {
    const method = opts.method || 'GET';
    const path = String(url).split('?')[0];
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/api/aux/core/stats') {
      return json(200, {
        ok: true,
        a: { tokens: 0, limit: 4096, overBudget: false },
        zones: { A: { total: entries.length, enabled: entries.length }, B: { total: 0, enabled: 0 }, C: { total: 0, enabled: 0 }, D: { total: 0, enabled: 0 } },
        warnings: [],
      });
    }
    if (method === 'GET' && path === '/api/aux/core/entries') return json(200, { ok: true, entries: entries.map((e) => ({ ...e })), warnings: [] });
    return json(404, { ok: false, error: 'mock 404 ' + method + ' ' + path });
  };
  const registrations = [];
  const slots = {
    inject(name, fn) { fn(); },
    register(meta, render) { registrations.push({ meta, render }); },
  };
  plugin.apply({ get(name) { return name === 'slots' ? slots : undefined; } });
  const main = registrations.find((r) => r.meta.name === 'main');
  assert.ok(main, 'main 应注册');
  const tree = await rt.mount(main.render());
  return { rt, tree, calls };
}

const switchesOf = (s) => s.rt.findButtons(s.tree).filter((b) => b.props.role === 'switch');
/** 按节点类型收集（如 'pre'）——用于断言文档只读展示用的 pre 节点。 */
const nodesOfType = (node, type, out = []) => {
  if (!node) return out;
  if (node.type === type) out.push(node);
  for (const c of node.children || []) nodesOfType(c, type, out);
  return out;
};
const selectOf = (s) => s.rt.findInputs(s.tree).find((i) => i.type === 'select');
const numberInputsOf = (s) => s.rt.findInputs(s.tree).filter((i) => i.type === 'input' && i.props.type === 'number');
/** 数字框顺序：时钟间隔、A 区预算、收尾起始水位、留原文条数、原文字数上限、联想 5 项（两路阈值 + 条数 + 字数 + 超时）、空闲心跳分钟数。 */
const compactStartOf = (s) => {
  const nums = numberInputsOf(s);
  assert.equal(nums.length, 11, '设置页应有 11 个数字输入框（原 3 个 + 留原文 2 个 + 联想 5 个 + 空闲心跳 1 个）');
  return nums[2];
};
const compactTailCountOf = (s) => numberInputsOf(s)[3];
const compactTailCharsOf = (s) => numberInputsOf(s)[4];
const saveButtonOf = (s) => s.rt.findButtons(s.tree).find((b) => s.rt.textOf(b).trim() === '保存');
const postsOf = (s) => s.calls.filter((c) => c.method === 'POST' && c.path === '/api/aux/settings');
/** 设置页四个 textarea：先是「特殊提醒」，第二个是「会话压缩」里的「收尾提醒内容」，第三个是「获得心跳的会话 id」，第四个是「心跳提醒内容」。 */
const reminderTextareaOf = (s) => {
  const areas = s.rt.findInputs(s.tree).filter((i) => i.type === 'textarea');
  assert.equal(areas.length, 4, '设置页应有 4 个 textarea（特殊提醒 + 收尾提醒内容 + 获得心跳的会话 id + 心跳提醒内容）');
  return areas[1];
};

/** 修改草稿并重渲染（用于 input/select 的 onChange）。 */
async function edit(s, node, value) {
  node.props.onChange({ target: { value } });
  s.tree = await s.rt.rerender();
}

/** 点「保存」并等异步保存落完。 */
async function save(s) {
  const btn = saveButtonOf(s);
  assert.ok(btn, '应有「保存」按钮');
  await btn.props.onClick();
  s.tree = await s.rt.rerender();
}

try {
  /* 1) 字典：register 拿到的 zh / en key 完全对齐、非空；模块 id 与宿主清单一致 */
  let captured = null;
  {
    const rt = createRuntime();
    const plugin = loadPlugin(rt);
    const slots = { inject(name, fn) { fn(); }, register() {} };
    plugin.apply({
      get(name) { return name === 'slots' ? slots : undefined; },
      locale: { register(ns, dicts) { captured = { ns, dicts }; return () => {}; } },
      effect(fn) { fn(); },
    });
  }
  await test('字典注册：namespace + zh/en key 完全对齐 + 11 个模块与宿主清单一致', () => {
    assert.ok(captured, '应调 ctx.locale.register');
    assert.equal(captured.ns, 'yanyanCoreSettings');
    const zh = captured.dicts.zh;
    const en = captured.dicts.en;
    assert.ok(zh && en, '中英两本字典都应存在');
    const zhKeys = Object.keys(zh).sort();
    const enKeys = Object.keys(en).sort();
    assert.deepEqual(zhKeys, enKeys, 'zh/en 的 key 必须一致（缺一个都算漏）');
    assert.equal(zhKeys.length, 73, '字典 key 数 = v3 拆包把 12 个写死的工具标题/参数 key 移走后剩 73 个（中英同 key）');
    for (const key of zhKeys) {
      assert.equal(typeof zh[key], 'string', key + ' zh 应为字符串');
      assert.equal(typeof en[key], 'string', key + ' en 应为字符串');
      assert.ok(zh[key].trim().length > 0, key + ' zh 不应为空');
      assert.ok(en[key].trim().length > 0, key + ' en 不应为空');
    }
    const idsFromDict = [...new Set(zhKeys
      .map((k) => /^modules\.(.+)\.name$/.exec(k))
      .filter(Boolean)
      .map((m) => m[1]))];
    assert.deepEqual([...idsFromDict].sort(), [...HOST_MODULE_IDS].sort(), '字典里的模块 id 应与 lib/settings.js 的 MODULE_IDS 一致');
    assert.deepEqual([...idsFromDict].sort(), [...DISPLAY_ORDER].sort());
    for (const id of HOST_MODULE_IDS) {
      assert.ok(zhKeys.includes('modules.' + id + '.desc'), '缺 ' + id + ' 的说明');
      assert.ok(enKeys.includes('modules.' + id + '.desc'));
    }
    for (const k of ['modules.title', 'modules.hint', 'compact.title', 'compact.modeLabel', 'compact.modeHint',
      'compact.mode.off', 'compact.mode.dry', 'compact.mode.live', 'compact.startLabel', 'compact.startHint',
      'compact.startInvalid', 'compact.modeInvalid',
      'compact.reminderTextLabel', 'compact.reminderTextHint', 'compact.reminderTextPlaceholder',
      'compact.tailCountLabel', 'compact.tailCountHint', 'compact.tailCharsLabel', 'compact.tailCharsHint',
      'compact.tailCountInvalid', 'compact.tailCharsInvalid']) {
      assert.ok(zhKeys.includes(k), '缺 key ' + k);
    }
    assert.ok(!zhKeys.includes('compact.legacyHint'), '旧三档让位的文案 key 已删');
    assert.notEqual(zh['modules.title'], en['modules.title'], '中英不该是同一串');
    assert.ok(zh['compact.startHint'].includes('40–41、50–51'), '起始水位说明要带 40–41、50–51 的档位例子');
    assert.ok(zh['compact.startHint'].includes('每 +10% 一档'), '起始水位说明要写每 +10% 一档');
    assert.ok(zh['compact.startHint'].includes('带内每轮提醒收尾'), '带内每轮提醒');
    assert.ok(zh['compact.modeHint'].includes('提醒不随它开关'), '要说明提醒跟模式无关');
    assert.ok(zh['compact.modeHint'].includes('收尾带提醒归 aux-reminders 管，跟 compactMode、core-compact 都无关'), '提醒归 aux-reminders 管，与 compactMode/core-compact 无关');
    assert.ok(zh['modules.core-compact.desc'].includes('只管压缩'), 'core-compact 说明：只管压缩');
    assert.ok(zh['modules.core-compact.desc'].includes('收尾带提醒归 aux-reminders 管，照旧'), 'core-compact 关掉后提醒照旧');
    assert.ok(zh['modules.core-compact.desc'].includes('关掉后不压缩、不备份、不清会话'), 'core-compact 关掉只停压缩');
    assert.ok(zh['modules.aux-reminders.desc'].includes('收尾带提醒'), 'aux-reminders 说明为当前真实内容');
    assert.ok(!zh['modules.aux-reminders.desc'].includes('技能提醒'), 'M17：技能提醒已退役，说明不再提');
    assert.ok(!zh['modules.aux-reminders.desc'].includes('交接催写') && !zh['modules.aux-reminders.desc'].includes('换会话'), 'aux-reminders 不再提已废除的交接催写/换会话');
    assert.ok(en['compact.modeHint'].includes('Reminders do not depend on it'), '英文模式说明也要写清提醒跟模式无关');
    assert.ok(en['compact.modeHint'].includes('handled by the aux-reminders module, regardless of compactMode or core-compact'), '英文提醒归属');
    assert.ok(en['modules.core-compact.desc'].includes('Compression only'), '英文 core-compact 说明');
    assert.ok(en['modules.core-compact.desc'].includes('wrap-up band reminders belong to aux-reminders and keep working'), '英文 core-compact 关掉提醒照旧');
    assert.ok(en['modules.aux-reminders.desc'].includes('wrap-up band reminders'), '英文 aux-reminders 说明为当前真实内容');
    assert.ok(!/skill reminders/i.test(en['modules.aux-reminders.desc']), 'M17：英文也不再提技能提醒');
    assert.ok(!/session-rotation|handover nudges/i.test(en['modules.aux-reminders.desc']), '英文不再提换会话/交接催写');
    assert.ok(zh['modules.skill-tools.desc'].includes('扩展') && zh['modules.skill-tools.desc'].includes('dsh-yanyan-comfy'), 'skill-tools 中文说明：v3 拆包后由扩展登记工具');
    assert.ok(en['modules.skill-tools.desc'].includes('extension package') && en['modules.skill-tools.desc'].includes('dsh-yanyan-comfy'), 'skill-tools 英文说明：扩展包登记工具');
    assert.equal(zh['compact.reminderTextLabel'], '收尾提醒内容', '收尾提醒内容标题');
    assert.equal(zh['compact.reminderTextPlaceholder'], '留空用默认文案', '占位写留空用默认文案');
    assert.ok(zh['compact.reminderTextHint'].includes('留空用默认文案'), '提示也写留空用默认文案');
    assert.ok(en['compact.reminderTextPlaceholder'].includes('Leave empty to use the default text'), '英文占位');
    for (const key of zhKeys) {
      assert.ok(!zh[key].includes('让位'), '不再出现「旧三档让位」口径：' + key);
      assert.ok(!zh[key].includes('三档'), '不再提旧三档：' + key);
      assert.ok(!zh[key].includes('换会话'), '不再提已移除的换会话提醒：' + key);
      assert.ok(!zh[key].includes('交接催写'), '不再提已移除的交接催写：' + key);
    }
    for (const key of enKeys) {
      assert.ok(!/session-rotation|handover nudges/i.test(en[key]), '英文不再提已移除的换会话/交接催写：' + key);
    }
  });

  /* 2) 默认渲染：旧设置（缺新字段）→ 全开 / off / 40 */
  const sDefault = await openSettings();
  await test('默认渲染：旧设置缺字段 → 10 个模块全开、compactMode=off、compactStartPercent=40', () => {
    const t = sDefault.rt.textOf(sDefault.tree);
    assert.ok(t.includes('模块'), '应有「模块」区块');
    assert.ok(t.includes('会话压缩'), '应有「会话压缩」区块');
    for (const id of DISPLAY_ORDER) assert.ok(t.includes(id), '应显示模块 ' + id);
    const sw = switchesOf(sDefault);
    assert.equal(sw.length, 13, '12 个模块开关（含空闲心跳与联想）+ 1 个原有的「水位注入」开关');
    sw.slice(0, 10).forEach((b, i) => {
      assert.equal(b.props['aria-checked'], true, DISPLAY_ORDER[i] + ' 默认应开');
      assert.equal(sDefault.rt.textOf(b).trim(), '已开启');
    });
    assert.ok(t.includes('记住每日自检上次跑到哪，以及各会话固定区（B 区）注入到哪'), '每项要有人话说明');
    assert.ok(t.includes('只管压缩：dry 只记账、live 备份成功后真清会话，以及清理前备份；关掉后不压缩、不备份、不清会话。收尾带提醒归 aux-reminders 管，照旧。'), 'core-compact 说明：只管压缩，提醒归 aux-reminders');
    assert.ok(t.includes('提醒不随它开关——收尾带提醒归 aux-reminders 管，跟 compactMode、core-compact 都无关。'), '模式说明要写清提醒归属');
    const sel = selectOf(sDefault);
    assert.ok(sel, '应有压缩模式下拉');
    assert.equal(sel.props.value, 'off', '默认 off');
    assert.deepEqual(sel.children.map((o) => o.props.value), ['off', 'dry', 'live'], '三选一 off/dry/live');
    assert.ok(sDefault.rt.textOf(sel).includes('off · 关闭'));
    assert.ok(sDefault.rt.textOf(sel).includes('dry · 只演练'));
    assert.ok(sDefault.rt.textOf(sel).includes('live · 真清'));
    assert.ok(numberInputsOf(sDefault).some((i) => i.props.value === '40'), '起始水位默认显示 40');
    assert.ok(t.includes('每 +10% 一档（40–41、50–51…），带内每轮提醒收尾'), '起始水位说明要带档位说明');
    assert.ok(t.includes('默认 40；填 0 = 关掉收尾带'), '0 = 关的说明');
    assert.ok(t.includes('带内每轮提醒收尾'), '带内每轮提醒说明');
    assert.ok(t.includes('折叠后保留最近对话条数'), '有保留对话条数标签');
    assert.ok(t.includes('原文总字数上限'), '有原文总字数上限标签');
    assert.equal(compactTailCountOf(sDefault).props.value, '6', '保留最近对话条数默认显示 6');
    assert.equal(compactTailCharsOf(sDefault).props.value, '1500', '原文总字数上限默认显示 1500');
    assert.ok(t.includes('默认 6，可填 0–50'), '条数说明写默认与范围');
    assert.ok(t.includes('默认 1500，可填 0–20000'), '字数说明写默认与范围');
    assert.ok(!t.includes('提醒总结'), '旧三档提醒 UI 已撤：不应再有「提醒总结」');
    assert.ok(!t.includes('即将折叠 · 提醒总结'), '旧折叠档 UI 已撤');
    assert.ok(!t.includes('即将用完 · 提醒总结'), '旧用完档 UI 已撤');
    assert.ok(!t.includes('带交接区指引'), '旧三档的勾已撤');
    assert.ok(!t.includes('让位'), '不再有旧三档让位文案');
    const checkboxes = sDefault.rt.findInputs(sDefault.tree).filter((i) => i.type === 'input' && i.props.type === 'checkbox');
    assert.equal(checkboxes.length, 11, '4 个核心注入开关 + 4 个联想来源 + 2 个联想开关 + 1 个空闲心跳高峰开关');
    assert.equal(numberInputsOf(sDefault).length, 11, '时钟间隔 / A 区预算 / 收尾起始水位 / 留原文条数 / 原文字数上限 + 5 个联想数字框（两路阈值 + 条数 + 字数 + 超时）+ 空闲心跳分钟数');
    assert.ok(t.includes('按问题联想') && t.includes('按思考联想'), '两种联想分开显示');
    assert.ok(t.includes('问题联想的相似度阈值') && t.includes('思考联想的相似度阈值'), '两种阈值分开显示');
    assert.ok(numberInputsOf(sDefault).some((i) => i.props.value === '0.5'), '问题阈值默认显示 0.50（数字 0.5）');
    assert.ok(numberInputsOf(sDefault).some((i) => i.props.value === '0.7'), '思考阈值默认显示 0.70（数字 0.7）');
    assert.ok(t.includes('A 区 · 每轮') && t.includes('C 区 · 每 X 轮'), '核心注入开关照旧保留');
    const reminderArea = reminderTextareaOf(sDefault);
    assert.equal(reminderArea.props.value, '', '收尾提醒内容默认空串（旧设置缺字段）');
    assert.equal(reminderArea.props.placeholder, '留空用默认文案', '占位：留空用默认文案');
    assert.ok(t.includes('收尾提醒内容'), '有「收尾提醒内容」标签');
    assert.ok(t.includes('自定义收尾带提醒的正文。留空用默认文案；填了就用你写的这段。'), '有收尾提醒内容提示');
    assert.equal(postsOf(sDefault).length, 0, '只加载/暂存不该发 POST');
  });

  /* 3) 暂存 → 保存：切 core-compact、模式 live、起始 55 → POST 正确 */
  {
    const s = await openSettings();
    const before = sDefault.rt.textOf(sDefault.tree);
    await test('暂存与保存：关 core-compact + live + 55 → POST 整表 modules / compactMode / compactStartPercent', async () => {
      // 先确认「改之前」的暂存值没串到别处（另开了一块页面）
      assert.ok(before.includes('模块'));
      const compactIdx = DISPLAY_ORDER.indexOf('core-compact');
      switchesOf(s)[compactIdx].props.onClick();
      s.tree = await s.rt.rerender();
      assert.equal(switchesOf(s)[compactIdx].props['aria-checked'], false, '点一下 core-compact 暂存为关');
      assert.equal(s.rt.textOf(switchesOf(s)[compactIdx]).trim(), '已关闭');
      assert.equal(postsOf(s).length, 0, '暂存阶段不发请求');

      await edit(s, selectOf(s), 'live');
      assert.equal(compactStartOf(s).props.value, '40', '起始水位输入框默认 40');
      await edit(s, compactStartOf(s), '55');
      assert.equal(selectOf(s).props.value, 'live');
      assert.ok(numberInputsOf(s).some((i) => i.props.value === '55'));
      assert.equal(postsOf(s).length, 0);

      await save(s);
      const post = postsOf(s).at(-1);
      assert.ok(post, '保存应 POST /api/aux/settings');
      const expectedModules = Object.fromEntries(DISPLAY_ORDER.map((id) => [id, id !== 'core-compact']));
      assert.deepEqual(post.body.modules, expectedModules, '十个模块整表提交，只有 core-compact 关');
      assert.deepEqual(Object.keys(post.body.modules).sort(), [...HOST_MODULE_IDS].sort());
      assert.equal(post.body.compactMode, 'live');
      assert.equal(post.body.compactStartPercent, 55);
      assert.equal(typeof post.body.compactStartPercent, 'number');
      assert.equal(post.body.clockIntervalHours, 6, '原有设置照旧带上');
      assert.equal(post.body.recallQuestionEnabled, true, '按问题联想开关默认开');
      assert.equal(post.body.recallThinkingEnabled, true, '按思考联想开关默认开');
      assert.equal(post.body.recallQuestionThreshold, 0.5, '问题阈值默认 0.50');
      assert.equal(post.body.recallThinkingThreshold, 0.7, '思考阈值默认 0.70');
      assert.ok(!('recallThreshold' in post.body), '旧的单个阈值不再提交');
      for (const oldKey of ['handoverPercent', 'handoverTemplateEnabled', 'compactSoonPercent',
        'compactSoonHandoverEnabled', 'nearlyFullPercent', 'nearlyFullHandoverEnabled']) {
        assert.ok(!(oldKey in post.body), '旧三档字段已撤，不提交：' + oldKey);
      }
      const storedAfter = s.readStored();
      assert.equal(storedAfter.handoverPercent, 50, '旧值原地保留：handoverPercent');
      assert.equal(storedAfter.compactSoonPercent, 75, '旧值原地保留：compactSoonPercent');
      assert.equal(storedAfter.nearlyFullPercent, 90, '旧值原地保留：nearlyFullPercent');
      assert.equal(storedAfter.handoverTemplateEnabled, true, '旧勾原样保留');
      assert.equal(storedAfter.compactSoonHandoverEnabled, true);
      assert.equal(storedAfter.nearlyFullHandoverEnabled, true);
      const t = s.rt.textOf(s.tree);
      assert.ok(t.includes('已保存'), '保存后应显示已保存');
      assert.equal(switchesOf(s)[compactIdx].props['aria-checked'], false, '保存后回填仍是关');
      assert.equal(selectOf(s).props.value, 'live', '保存后回填 live');
      assert.ok(numberInputsOf(s).some((i) => i.props.value === '55'), '保存后回填 55');
      // 再点一次 core-compact → 开，保存 → 全开
      switchesOf(s)[compactIdx].props.onClick();
      s.tree = await s.rt.rerender();
      await save(s);
      assert.deepEqual(postsOf(s).at(-1).body.modules, Object.fromEntries(DISPLAY_ORDER.map((id) => [id, true])));
    });
  }

  /* 4) 校验：起始水位只收 0–100 整数；模式只认三档；错就拦住、不发请求 */
  {
    const s = await openSettings();
    await test('校验：起始水位 35.5 / 101 / 空 被拦，模式非法被拦，都不发请求', async () => {
      const startInput = () => compactStartOf(s);
      assert.equal(startInput().props.value, '40');
      let postsBefore = postsOf(s).length;
      for (const bad of ['35.5', '101', '', '-1']) {
        await edit(s, startInput(), bad);
        await save(s);
        assert.ok(s.rt.textOf(s.tree).includes('收尾起始水位必须是 0–100 之间的整数'), `起始值 ${JSON.stringify(bad)} 应被拦`);
        assert.equal(postsOf(s).length, postsBefore, `起始值 ${JSON.stringify(bad)} 不应发请求`);
      }
      await edit(s, startInput(), '40');
      await edit(s, selectOf(s), 'bogus');
      await save(s);
      assert.ok(s.rt.textOf(s.tree).includes('压缩模式只能是 off / dry / live'), '非法模式应被拦');
      assert.equal(postsOf(s).length, postsBefore, '非法模式不应发请求');
    });
  }

  /* 5) 边界合法值：0 = 关闭收尾带；dry 可保存；模块可单独开关 */
  {
    const s = await openSettings();
    await test('边界：起始 0 合法（0=关）、dry 可保存；单个模块关闭只改自己', async () => {
      await edit(s, selectOf(s), 'dry');
      assert.equal(compactStartOf(s).props.value, '40');
      await edit(s, compactStartOf(s), '0');
      await save(s);
      const post = postsOf(s).at(-1);
      assert.ok(post, '应发保存请求');
      assert.equal(post.body.compactStartPercent, 0, '0 原样提交（不是被当成缺省）');
      assert.equal(post.body.compactMode, 'dry');
      assert.ok(s.rt.textOf(s.tree).includes('已保存'));
      // 只关 aux-state，其余仍开
      const idx = DISPLAY_ORDER.indexOf('aux-state');
      switchesOf(s)[idx].props.onClick();
      s.tree = await s.rt.rerender();
      await save(s);
      const post2 = postsOf(s).at(-1);
      assert.deepEqual(post2.body.modules, Object.fromEntries(DISPLAY_ORDER.map((id) => [id, id !== 'aux-state'])));
      assert.equal(post2.body.compactMode, 'dry', '模块改动不影响已保存的模式');
      assert.equal(post2.body.compactStartPercent, 0);
      assert.equal(numberInputsOf(s).some((i) => i.props.value === '0'), true, '0 回填后仍显示 0');
    });
  }

  /* 5c) 2026-12-25 清理前留最近几句对话原文：条数 / 字数上限 */
  {
    const s = await openSettings();
    await test('清理前留原文 UI：默认 6 条 / 1500 字；可保存并回填；0 合法；越界/小数/空被拦', async () => {
      const count = () => compactTailCountOf(s);
      const chars = () => compactTailCharsOf(s);
      assert.equal(count().props.value, '6');
      assert.equal(chars().props.value, '1500');
      assert.equal(count().props.min, 0);
      assert.equal(count().props.max, 50);
      assert.equal(chars().props.min, 0);
      assert.equal(chars().props.max, 20000);
      await edit(s, count(), '2');
      await edit(s, chars(), '800');
      await save(s);
      const post = postsOf(s).at(-1);
      assert.ok(post, '应发保存请求');
      assert.equal(post.body.compactTailCount, 2);
      assert.equal(post.body.compactTailMaxChars, 800);
      assert.equal(typeof post.body.compactTailCount, 'number');
      assert.equal(typeof post.body.compactTailMaxChars, 'number');
      assert.equal(count().props.value, '2');
      assert.equal(chars().props.value, '800');
      let postsBefore = postsOf(s).length;
      await edit(s, count(), '6');
      for (const bad of ['-1', '51', '1.5', '']) {
        await edit(s, count(), bad);
        await save(s);
        assert.ok(s.rt.textOf(s.tree).includes('保留最近对话条数必须是 0–50 的整数'), `条数 ${JSON.stringify(bad)} 应被拦`);
        assert.equal(postsOf(s).length, postsBefore, `条数 ${JSON.stringify(bad)} 不应发请求`);
      }
      await edit(s, count(), '6');
      for (const bad of ['-1', '20001', '1.5', '']) {
        await edit(s, chars(), bad);
        await save(s);
        assert.ok(s.rt.textOf(s.tree).includes('原文总字数上限必须是 0–20000 的整数'), `字数 ${JSON.stringify(bad)} 应被拦`);
        assert.equal(postsOf(s).length, postsBefore, `字数 ${JSON.stringify(bad)} 不应发请求`);
      }
      await edit(s, chars(), '1500');
      await edit(s, count(), '0');
      await edit(s, chars(), '0');
      await save(s);
      const zero = postsOf(s).at(-1);
      assert.equal(zero.body.compactTailCount, 0, '0 原样提交（= 不留原文）');
      assert.equal(zero.body.compactTailMaxChars, 0, '0 原样提交（= 不留原文）');
      assert.equal(count().props.value, '0');
      assert.equal(chars().props.value, '0');
    });
  }

  /* 5b) 空闲心跳：分钟数校验 + 会话 id 解析 + 保存回填 */
  {
    const s = await openSettings();
    await test('空闲心跳 UI：默认 10 分钟；分钟数 1–1440 校验；会话 id 逗号/换行解析，保存与回填', async () => {
      const idleNum = () => numberInputsOf(s)[10];
      const idleArea = () => s.rt.findInputs(s.tree).filter((i) => i.type === 'textarea')[2];
      const idleText = () => s.rt.findInputs(s.tree).filter((i) => i.type === 'textarea')[3];
      assert.equal(idleNum().props.value, '10', '默认 10 分钟');
      assert.equal(idleArea().props.value, '', '默认没有会话（空 = 谁都不叫）');
      assert.equal(idleText().props.value, '', '默认心跳文案留空（= 用内置默认）');
      await edit(s, idleNum(), '15');
      await edit(s, idleArea(), 'session-a, session-b\nsession-a');
      await edit(s, idleText(), '自定义：自己定这一跳做什么');
      await save(s);
      const post = postsOf(s).at(-1);
      assert.ok(post, '应发保存请求');
      assert.equal(post.body.idleHeartbeatMinutes, 15);
      assert.deepEqual(post.body.idleHeartbeatSessions, ['session-a', 'session-b'], '逗号/换行分隔，去重');
      assert.equal(post.body.idleHeartbeatPeakEnabled, false, '默认不勾：高峰时段也心跳 false');
      assert.equal(post.body.idleHeartbeatText, '自定义：自己定这一跳做什么', '心跳文案原样提交');
      assert.equal(idleNum().props.value, '15', '保存后回填 15');
      assert.ok(idleArea().props.value.includes('session-a'), '保存后回填会话 id');
      assert.equal(idleText().props.value, '自定义：自己定这一跳做什么', '保存后回填心跳文案');
      const peakBox = () => s.rt.findInputs(s.tree).filter((i) => i.type === 'input' && i.props.type === 'checkbox').at(-1);
      assert.equal(peakBox().props.checked, false, '高峰开关默认不勾');
      await edit(s, peakBox(), true);
      await save(s);
      assert.equal(postsOf(s).at(-1).body.idleHeartbeatPeakEnabled, true, '勾上后保存为 true');
      assert.equal(peakBox().props.checked, true, '保存后回填勾选');
      const postsBefore = postsOf(s).length;
      for (const bad of ['0', '1441', '1.5', '']) {
        await edit(s, idleNum(), bad);
        await save(s);
        assert.ok(s.rt.textOf(s.tree).includes('空闲心跳分钟数必须是 1–1440 的整数'), `分钟 ${JSON.stringify(bad)} 应被拦`);
        assert.equal(postsOf(s).length, postsBefore, `分钟 ${JSON.stringify(bad)} 不应发请求`);
      }
    });
  }

  /* 6) 英文 locale：ctx.locale.bind 返回英文取词 → 新区块显示英文 */
  {
    const enLocale = {
      register(ns, dicts) { assert.equal(ns, 'yanyanCoreSettings'); assert.ok(dicts.en); return () => {}; },
      bind(ns) { assert.equal(ns, 'yanyanCoreSettings'); return (key) => captured.dicts.en[key] ?? key; },
    };
    const s = await openSettings({ locale: enLocale });
    await test('英文 locale：模块 / 压缩区块走 ctx.locale.bind 的英文文案', () => {
      const t = s.rt.textOf(s.tree);
      assert.ok(t.includes('Modules'), '英文区块标题');
      assert.ok(t.includes('Session compaction'), '英文压缩标题');
      assert.ok(t.includes('Compaction mode (cleaning only)'), '英文模式标签');
      assert.ok(t.includes('Wrap-up start watermark (%)'), '英文起始水位标签');
      assert.ok(t.includes('Twelve modules, each with its own switch: idle-heartbeat and core-recall are off by default'), '英文模块说明');
      assert.ok(t.includes('State · aux-state'), '英文模块名');
      assert.ok(t.includes('Remembers where the daily check'), '英文模块人话说明');
      assert.ok(t.includes('off · disabled'));
      assert.ok(t.includes('dry · dry run (logs only, no cleaning)'));
      assert.ok(t.includes('live · clean for real (after backup succeeds)'));
      assert.ok(t.includes('From this watermark on, one band per +10% (40–41, 50–51, …) reminds you to wrap up, every turn inside the band.'));
      assert.ok(t.includes('Reminders do not depend on it — wrap-up band reminders are handled by the aux-reminders module, regardless of compactMode or core-compact.'), '英文提醒归属说明');
      assert.ok(t.includes('Compression only: dry runs that only log, live cleaning after a backup succeeds, and pre-cleanup backups.'), '英文 core-compact 说明');
      assert.ok(t.includes('wrap-up band reminders belong to aux-reminders and keep working'), '英文 core-compact 关掉后提醒照旧');
      assert.ok(!t.includes('reminder summary'), '英文也不再提旧三档');
      assert.ok(t.includes('Wrap-up reminder text'), '英文「收尾提醒内容」标签');
      assert.ok(t.includes('Custom text for the wrap-up band reminders. Leave empty to use the default text; otherwise this text is used.'), '英文提示');
      assert.equal(reminderTextareaOf(s).props.value, '', '英文下默认空串');
      assert.equal(reminderTextareaOf(s).props.placeholder, 'Leave empty to use the default text', '英文占位');
      assert.ok(!t.includes('状态记录 · aux-state'), '英文下不应混入中文模块名');
      assert.equal(selectOf(s).props.value, 'off');
      switchesOf(s).slice(0, 10).forEach((b) => assert.equal(s.rt.textOf(b).trim(), 'On', '英文按钮应为 On'));
    });
  }

  /* 7) locale 服务抛错 / 不可用：中文兜底，设置页照常渲染 */
  {
    const brokenLocale = {
      register() { throw new Error('locale boom'); },
      bind() { throw new Error('should not be reached'); },
    };
    const s = await openSettings({ locale: brokenLocale });
    await test('locale 注册抛错：不拦住设置页，中文文案兜底', () => {
      const t = s.rt.textOf(s.tree);
      assert.ok(t.includes('状态记录 · aux-state'));
      assert.ok(t.includes('会话压缩'));
      assert.ok(t.includes('收尾起始水位（%）'));
      assert.equal(selectOf(s).props.value, 'off');
      assert.equal(switchesOf(s).length, 13);
    });
  }

  /* 8) 撤旧三档 UI：设置页不再有旧三档输入/勾；保存不提交、不覆盖宿主旧字段；只有收尾起始水位 */
  {
    const s = await openSettings();
    await test('旧三档 UI 已撤：无提醒总结输入与勾选，只剩收尾起始水位；保存不提交也不覆盖旧三档字段', async () => {
      const t = s.rt.textOf(s.tree);
      assert.ok(!t.includes('提醒总结'), '无旧三档标题');
      assert.ok(!t.includes('带交接区指引'), '无旧三档的勾');
      assert.ok(!t.includes('让位'), '无旧三档让位说明');
      assert.ok(t.includes('收尾起始水位（%）'), '保留收尾起始水位');
      assert.ok(t.includes('带内每轮提醒收尾'), '带内每轮提醒说明');
      assert.equal(numberInputsOf(s).length, 11, '数字框 11 个（3 原有 + 留原文 2 + 5 联想 + 空闲心跳 1）');
      const checkboxes = s.rt.findInputs(s.tree).filter((i) => i.type === 'input' && i.props.type === 'checkbox');
      assert.equal(checkboxes.length, 11, '复选 11 个：核心注入开关 4 个 + 联想来源 4 个 + 联想两路开关 2 个 + 空闲心跳高峰开关 1 个');
      assert.equal(compactStartOf(s).props.value, '40');
      // 不动任何东西直接保存：旧三档字段不在请求里，宿主设置里的旧值也保持原样
      await save(s);
      const post = postsOf(s).at(-1);
      assert.ok(post, '应发保存请求');
      for (const oldKey of ['handoverPercent', 'handoverTemplateEnabled', 'compactSoonPercent',
        'compactSoonHandoverEnabled', 'nearlyFullPercent', 'nearlyFullHandoverEnabled']) {
        assert.ok(!(oldKey in post.body), '不提交旧三档字段：' + oldKey);
      }
      assert.equal(post.body.compactStartPercent, 40);
      assert.equal(post.body.compactMode, 'off');
      const stored = s.readStored();
      assert.equal(stored.handoverPercent, 50, '旧三档字段未被覆盖');
      assert.equal(stored.compactSoonPercent, 75);
      assert.equal(stored.nearlyFullPercent, 90);
      // 改起始水位后再存：仍旧不碰旧三档字段
      await edit(s, compactStartOf(s), '60');
      await save(s);
      const post2 = postsOf(s).at(-1);
      assert.equal(post2.body.compactStartPercent, 60);
      assert.ok(!('handoverPercent' in post2.body));
      assert.equal(s.readStored().handoverPercent, 50, '改起始水位也不影响旧字段');
    });
  }

  /* 9) 收尾提醒内容：载入 settings.compactReminderText → 改 → 保存（原样带换行）→ 回填；清空提交 '' */
  {
    const seeded = '先写交接再收尾。\n别漏了。';
    const s = await openSettings({ settings: { compactReminderText: seeded } });
    await test('收尾提醒内容：初始载入 settings.compactReminderText、留空用默认、改后保存原样提交并回填、清空提交空串', async () => {
      assert.equal(reminderTextareaOf(s).props.value, seeded, '初始载入 settings.compactReminderText（含换行）');
      assert.equal(reminderTextareaOf(s).props.placeholder, '留空用默认文案');
      const t0 = s.rt.textOf(s.tree);
      assert.ok(t0.includes('收尾提醒内容') && t0.includes('自定义收尾带提醒的正文。留空用默认文案；填了就用你写的这段。'));
      assert.equal(numberInputsOf(s).length, 11, '加文本框不改变数字框（11 个）');
      assert.ok(reminderTextareaOf(s).props.value !== '', '已填了自定义内容');
      // 改文案（含换行与首尾空格）→ 暂存不发请求 → 保存
      const custom = '  第一行：先写交接\n第二行：再收尾  ';
      await edit(s, reminderTextareaOf(s), custom);
      assert.equal(postsOf(s).length, 0, '暂存阶段不发请求');
      assert.equal(reminderTextareaOf(s).props.value, custom);
      await save(s);
      const post = postsOf(s).at(-1);
      assert.ok(post, '应发保存请求');
      assert.equal(post.body.compactReminderText, custom, '原样提交（不 trim、换行保留）');
      assert.equal(typeof post.body.compactReminderText, 'string');
      assert.equal(post.body.compactStartPercent, 40, '起始水位照旧带上');
      assert.equal(post.body.compactMode, 'off', '模式照旧带上');
      assert.equal(post.body.clockIntervalHours, 6, '其它字段不被覆盖');
      assert.equal(Object.keys(post.body.modules).length, 12, 'modules 整表照旧带上（12 个：含 core-recall 与 idle-heartbeat）');
      assert.equal(s.readStored().compactReminderText, custom, '假宿主收到并回吐自定义文案');
      assert.ok(s.rt.textOf(s.tree).includes('已保存'));
      assert.equal(reminderTextareaOf(s).props.value, custom, '保存后按服务端返回回填自定义文案');
      // 清空 → 提交 ''（字符串），回填为空
      await edit(s, reminderTextareaOf(s), '');
      await save(s);
      const post2 = postsOf(s).at(-1);
      assert.equal(post2.body.compactReminderText, '', '清空提交空串 = 用默认文案');
      assert.equal(typeof post2.body.compactReminderText, 'string');
      assert.equal(post2.body.compactStartPercent, 40);
      assert.equal(reminderTextareaOf(s).props.value, '');
      assert.equal(reminderTextareaOf(s).props.placeholder, '留空用默认文案');
    });
  }

  /* 10) locale/*.json 的 meta：中英同 key，简介补上模块开关 + 压缩设置 */
  await test('locale/*.json：meta 键齐全且中英一致，简介提到模块开关与压缩设置', () => {
    const zh = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'));
    const en = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'));
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), 'zh/en locale 顶层 key 应一致');
    assert.deepEqual(Object.keys(zh.meta).sort(), Object.keys(en.meta).sort(), 'meta 下 key 应一致');
    for (const k of ['title', 'description', 'detail']) {
      assert.equal(typeof zh.meta[k], 'string');
      assert.equal(typeof en.meta[k], 'string');
      assert.ok(zh.meta[k].trim().length > 0 && en.meta[k].trim().length > 0);
    }
    assert.ok(zh.meta.description.includes('模块') && zh.meta.description.includes('会话压缩'), 'zh 简介应提到模块与会话压缩');
    assert.ok(zh.meta.description.includes('compactMode') && zh.meta.description.includes('compactStartPercent'), 'zh 简介应提到两个压缩设置键');
    assert.ok(en.meta.description.includes('Modules') && en.meta.description.includes('Session compaction'), 'en 简介应提到 Modules 与 Session compaction');
    assert.ok(en.meta.description.includes('compactMode') && en.meta.description.includes('compactStartPercent'), 'en 简介应提到两个压缩设置键');
    assert.ok(zh.meta.description.includes('compactReminderText') && en.meta.description.includes('compactReminderText'), '中英简介都应提到 compactReminderText');
  });

  /* 11) v3「工具」tab：三张工具卡（名字 / 短介绍 / 参数 / 描述）全部来自扩展登记项；单工具开关保存；点「查看文档」才拉文档并只读展开 */
  {
    const s = await openTools();
    await test('v3 工具 tab：三张工具卡来自扩展登记项（标题/介绍/参数/描述）；单工具开关 POST skillToolsEnabled 整表；点「查看文档」才拉文档用只读 pre 展开', async () => {
      const t = s.rt.textOf(s.tree);
      assert.ok(t.includes('总模块 skill-tools：已开启'), '顶部显示总模块状态');
      assert.ok(t.includes('总模块是总闸'), '总模块说明（总闸）');
      assert.ok(t.includes('已经挂上后再关掉的，调用会报「工具已关闭：<name>」'), '单工具开关说明');
      for (const label of ['甲工具 · alpha_tool', '乙工具 · beta_tool', '丙工具 · gamma_tool']) {
        assert.ok(t.includes(label), '应显示登记来的工具卡 ' + label);
      }
      assert.ok(t.includes('甲的中文介绍：第一件假扩展工具。'), '显示登记项的 intro');
      assert.ok(t.includes('beta_tool 的短描述'), '显示登记项（或 build()）的 description');
      assert.ok(t.includes('参数甲（必填）'), '显示登记项的参数摘要');
      for (const rel of ['docs/alpha/NOTES.md', 'docs/beta/NOTES.md', 'docs/gamma/NOTES.md']) {
        assert.ok(t.includes(rel), '卡上写明维护文档路径 ' + rel);
      }
      assert.ok(s.calls.some((c) => c.method === 'GET' && c.path === '/api/aux/skill-tools'), '应 GET 工具列表');
      const docCalls = () => s.calls.filter((c) => c.method === 'GET' && /\/doc$/.test(c.path));
      assert.equal(docCalls().length, 0, '没点按钮前不拉任何文档');
      assert.ok(!t.includes('# alpha 维护笔记'), '未点开不显示文档正文');
      assert.equal(nodesOfType(s.tree, 'pre').length, 0, '未点开没有 pre');

      // 三张卡各一个开关（默认全开）
      const sw = switchesOf(s);
      assert.equal(sw.length, 3, '三张卡各一个开关');
      sw.forEach((b, i) => assert.equal(b.props['aria-checked'], true, ['alpha_tool', 'beta_tool', 'gamma_tool'][i] + ' 默认开'));
      assert.equal(s.rt.textOf(sw[0]).trim(), '已开启');
      assert.equal(postsOf(s).length, 0, '只是看页面不发 POST');

      // 点第一张卡「查看文档」→ 才 GET /skill-tools/alpha_tool/doc，显示只读 pre 全文；再点收起；再点用缓存不重复拉
      const btn = (label) => s.rt.findButtons(s.tree).find((b) => s.rt.textOf(b).trim() === label);
      assert.equal(s.rt.findButtons(s.tree).filter((b) => s.rt.textOf(b).trim() === '查看文档').length, 3, '三张卡各一个「查看文档」按钮');
      btn('查看文档').props.onClick();
      s.tree = await s.rt.rerender();
      assert.equal(docCalls().length, 1, '点一次才拉一次文档');
      assert.equal(docCalls()[0].path, '/api/aux/skill-tools/alpha_tool/doc', '按需文档接口路径');
      const tDoc = s.rt.textOf(s.tree);
      assert.ok(tDoc.includes('# alpha 维护笔记'), '展开后显示文档正文');
      assert.ok(tDoc.includes('只读'), '标明只读');
      const pres = nodesOfType(s.tree, 'pre');
      assert.equal(pres.length, 1, '维护文档用只读 pre 展示');
      assert.equal(s.rt.textOf(pres[0]), TOOLS_FIXTURE[0].doc, 'pre 里是 readDoc() 的原文');
      assert.ok(btn('收起文档'), '展开后按钮变「收起文档」');
      btn('收起文档').props.onClick();
      s.tree = await s.rt.rerender();
      assert.equal(nodesOfType(s.tree, 'pre').length, 0, '收起后 pre 消失');
      assert.ok(s.rt.textOf(s.tree).includes('查看文档'));
      btn('查看文档').props.onClick();
      s.tree = await s.rt.rerender();
      assert.equal(nodesOfType(s.tree, 'pre').length, 1, '再点开又显示');
      assert.equal(docCalls().length, 1, '已拉到的文档不重复请求');

      // 点第二张卡的「查看文档」→ 拉的是 beta_tool 的文档
      s.rt.findButtons(s.tree).filter((b) => s.rt.textOf(b).trim() === '查看文档')[0].props.onClick();
      s.tree = await s.rt.rerender();
      assert.equal(docCalls().length, 2);
      assert.equal(docCalls()[1].path, '/api/aux/skill-tools/beta_tool/doc');
      assert.ok(s.rt.textOf(s.tree).includes('# beta 维护笔记'), '第二张卡显示 beta_tool 的文档');

      // 关掉 beta_tool → POST /settings 只带 skillToolsEnabled 整表，暂存别的设置不受影响；回填为关
      switchesOf(s)[1].props.onClick();
      s.tree = await s.rt.rerender();
      await new Promise((r) => setTimeout(r, 0));
      s.tree = await s.rt.rerender();
      assert.equal(postsOf(s).length, 1, '点一下开关立刻保存一次');
      const post = postsOf(s).at(-1);
      assert.deepEqual(post.body, { skillToolsEnabled: { alpha_tool: true, beta_tool: false, gamma_tool: true } }, '只发 skillToolsEnabled 整表（动态键），别的不碰');
      assert.deepEqual(s.readStored().skillToolsEnabled, { alpha_tool: true, beta_tool: false, gamma_tool: true });
      assert.equal(switchesOf(s)[1].props['aria-checked'], false, '保存后回填：beta_tool 关');
      assert.equal(switchesOf(s)[0].props['aria-checked'], true, 'alpha_tool 仍开');
      assert.equal(switchesOf(s)[2].props['aria-checked'], true, 'gamma_tool 仍开');
      assert.ok(s.rt.textOf(s.tree).includes('已保存'), '显示已保存');
      // 原有设置没被这次保存冲掉
      assert.equal(s.readStored().clockIntervalHours, 6);
      assert.equal(s.readStored().modules['skill-tools'], true);

      // 再打开 → 第二次 POST 整表回到全开
      switchesOf(s)[1].props.onClick();
      s.tree = await s.rt.rerender();
      await new Promise((r) => setTimeout(r, 0));
      s.tree = await s.rt.rerender();
      assert.equal(postsOf(s).length, 2);
      assert.deepEqual(postsOf(s).at(-1).body.skillToolsEnabled, { alpha_tool: true, beta_tool: true, gamma_tool: true });
      assert.equal(switchesOf(s)[1].props['aria-checked'], true, '再打开回填为开');

      // 顶部的「去设置改总模块开关」按钮切回设置 tab
      const toSettings = s.rt.findButtons(s.tree).find((b) => s.rt.textOf(b).trim() === '去设置改总模块开关');
      assert.ok(toSettings, '应有跳设置按钮');
      toSettings.props.onClick();
      s.tree = await s.rt.rerender();
      const after = s.rt.textOf(s.tree);
      assert.ok(after.includes('模块') && after.includes('会话压缩'), '跳到了设置 tab（模块 / 会话压缩区块在）');
    });
  }

  /* 12) v3 英文 locale：工具 tab 标签 / 登记来的英文标题、参数、短介绍（introEn）、View notes 取文档 */
  {
    const enLocale = {
      register(ns, dicts) { assert.equal(ns, 'yanyanCoreSettings'); assert.ok(dicts.en); return () => {}; },
      bind(ns) { assert.equal(ns, 'yanyanCoreSettings'); return (key) => captured.dicts.en[key] ?? key; },
    };
    const s = await openTools({ locale: enLocale });
    await test('v3 英文 locale：Tools tab、登记项英文标题/参数/短介绍（introEn）、View notes 取文档', async () => {
      const t = s.rt.textOf(s.tree);
      assert.ok(t.includes('Skill-tools module: on'), '英文总模块状态');
      assert.ok(t.includes('The module switch is the master gate'), '英文总模块说明');
      assert.ok(t.includes('Alpha tool · alpha_tool'));
      assert.ok(t.includes('Beta tool · beta_tool'));
      assert.ok(t.includes('Gamma tool · gamma_tool'));
      assert.ok(t.includes('Alpha english intro: the first fake extension tool.'), '英文用 introEn');
      assert.ok(t.includes('Parameters: param alpha (required)'), '英文参数标签与摘要');
      assert.ok(t.includes('Maintenance notes: docs/alpha/NOTES.md'), '英文文档标签');
      assert.ok(t.includes('View notes'));
      assert.ok(t.includes('Open Settings to change the module switch'));
      assert.ok(!t.includes('甲工具 · alpha_tool'), '英文下不混中文工具标题');
      assert.ok(!t.includes('甲的中文介绍'), '英文下用 introEn 不显示中文介绍');
      assert.equal(switchesOf(s).length, 3);
      switchesOf(s).forEach((b) => assert.equal(s.rt.textOf(b).trim(), 'On', '英文开关按钮应为 On'));
      s.rt.findButtons(s.tree).find((b) => s.rt.textOf(b).trim() === 'View notes').props.onClick();
      s.tree = await s.rt.rerender();
      const td = s.rt.textOf(s.tree);
      assert.ok(td.includes('Maintenance notes: docs/alpha/NOTES.md (read-only)'), '英文文档标题 + 只读');
      assert.ok(td.includes('Hide notes'));
      assert.ok(td.includes('# alpha 维护笔记'), '文档正文原样');
    });
  }

  /* 13) v3 总模块关闭：顶部说明 + 三张卡仍在（可看文档、单工具开关照常存） */
  {
    const s = await openTools({ moduleEnabled: false });
    await test('v3 总模块关闭：显示已关闭说明，三张登记卡仍在（可看文档、开关仍能保存），不误报成打开', async () => {
      const t = s.rt.textOf(s.tree);
      assert.ok(t.includes('总模块 skill-tools：已关闭'), '显示总模块已关闭');
      assert.ok(t.includes('总模块已关闭：扩展工具当前都不挂载'), '总模块关闭说明');
      assert.ok(t.includes('甲工具 · alpha_tool') && t.includes('乙工具 · beta_tool') && t.includes('丙工具 · gamma_tool'), '三张卡仍显示');
      assert.equal(switchesOf(s).length, 3, '单工具开关照常显示');
      assert.ok(!t.includes('总模块 skill-tools：已开启'));
      // 只读文档与总模块无关，仍能点开看
      s.rt.findButtons(s.tree).find((b) => s.rt.textOf(b).trim() === '查看文档').props.onClick();
      s.tree = await s.rt.rerender();
      assert.ok(s.rt.textOf(s.tree).includes('# alpha 维护笔记'), '总模块关着也能看维护文档');
      // 单工具开关仍能保存（只存单工具表，不带 modules）
      switchesOf(s)[2].props.onClick();
      s.tree = await s.rt.rerender();
      await new Promise((r) => setTimeout(r, 0));
      s.tree = await s.rt.rerender();
      const post = postsOf(s).at(-1);
      assert.ok(post, '应发保存请求');
      assert.deepEqual(post.body, { skillToolsEnabled: { alpha_tool: true, beta_tool: true, gamma_tool: false } }, '只发单工具表，不改总模块开关');
      assert.deepEqual(s.readStored().skillToolsEnabled, { alpha_tool: true, beta_tool: true, gamma_tool: false });
    });
  }

  /* 14) 核心条目：原地展开编辑、正倒序、每页 50/100 与翻页 */
  {
    const entries = Array.from({ length: 120 }, (_, i) => ({
      id: 'A' + (i + 1),
      zone: 'A',
      title: '条目A' + (i + 1),
      body: '正文 ' + (i + 1),
      enabled: true,
      core: false,
      keywords: ['测试'],
      remind: { mode: 'every_turn' },
      scope: { all: true, sessions: [] },
    }));
    const s = await openCore(entries);
    await s.rt.rerender();
    await test('核心条目：默认每页 50 条，三页，只显示当前页', async () => {
      let t = s.rt.textOf(s.tree);
      assert.ok(t.includes('共 120 条 · 第 1 / 3 页'), '默认 50 条一页、共 3 页');
      assert.ok(t.includes('条目A1') && t.includes('条目A50') && !t.includes('条目A51'), '第一页只到 A50');
    });
    await test('核心条目：点编辑在原卡片位置展开编辑器，不在顶部另起一块', async () => {
      const btns = s.rt.findButtons(s.tree).filter((b) => s.rt.textOf(b).trim() === '编辑');
      assert.equal(btns.length, 50, '第一页每张卡一个编辑按钮');
      btns[49].props.onClick();
      s.tree = await s.rt.rerender();
      const t = s.rt.textOf(s.tree);
      assert.ok(t.includes('编辑 A50'), 'A50 的编辑器出现');
      assert.equal(s.rt.findButtons(s.tree).filter((b) => s.rt.textOf(b).trim() === '编辑').length, 49, 'A50 卡片被编辑器替换，不再是顶部多一块');
      assert.ok(t.indexOf('条目A49') < t.indexOf('编辑 A50'), 'A50 编辑器在 A49 卡片之后（原地）');
    });
    await test('核心条目：下一页 → A51..A100', async () => {
      const next = s.rt.findButtons(s.tree).find((b) => s.rt.textOf(b).trim() === '下一页');
      next.props.onClick();
      s.tree = await s.rt.rerender();
      const t = s.rt.textOf(s.tree);
      assert.ok(t.includes('第 2 / 3 页') && t.includes('条目A51') && t.includes('条目A100') && !t.includes('条目A101'), '第二页内容正确');
    });
    await test('核心条目：每页 100 条 → 回到第 1 页，共 2 页', async () => {
      const sel = s.rt.findInputs(s.tree).find((i) => i.props['aria-label'] === '每页显示条数');
      sel.props.onChange({ target: { value: '100' } });
      s.tree = await s.rt.rerender();
      const t = s.rt.textOf(s.tree);
      assert.ok(t.includes('第 1 / 2 页') && t.includes('条目A1') && t.includes('条目A100') && !t.includes('条目A101'), '100 条一页');
    });
    await test('核心条目：倒序 → A120 在最前、A1 没出现在第一页', async () => {
      const sel = s.rt.findInputs(s.tree).find((i) => i.props['aria-label'] === '条目排序');
      sel.props.onChange({ target: { value: 'desc' } });
      s.tree = await s.rt.rerender();
      const t = s.rt.textOf(s.tree);
      assert.ok(t.includes('条目A120') && t.includes('条目A21') && !t.includes('条目A20'), '倒序一页为 A120..A21');
      assert.ok(t.indexOf('条目A120') < t.indexOf('条目A21'), 'A120 显示在 A21 前面');
    });
  }
} finally {
  // 还原全局 fetch，免得影响同进程其它测试
  delete globalThis.fetch;
}

console.log(`PASS ${passed}`);
