/**
 * v3 拆包后的扩展工具托管测试（普通 node，不用真 DSH 进程、不联网）：
 *   1. lib/tool-registry.js：登记 / 校验 / 列表 / 撤销；
 *   2. lib/skill-tools-catalog.js：从登记表生成目录 + 读文档（核心不认识具体工具）；
 *   3. lib/skill-tools-mount.js：延后登记后 sync 补挂、单工具开关、总模块开关、
 *      已挂后再关 execute 拦、撤销登记后 sync 注销、build() 名字不一致要报错；
 *   4. core-api 的 /api/aux/skill-tools 列表与 /doc 按需读（走真实 createCoreApi）。
 *
 * 跑法：`node test/tool-registry.test.mjs`
 */
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import { createToolRegistry } from '../lib/tool-registry.js';
import { listSkillTools, readSkillToolDoc } from '../lib/skill-tools-catalog.js';
import { createSkillToolsMounter } from '../lib/skill-tools-mount.js';
import { createCoreApi } from '../lib/core-api.js';
import { normalizeSettings, DEFAULT_SETTINGS } from '../lib/settings.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

/** 造一个登记项（默认 build 返回名字=id、带 description 的工具定义）。 */
function descriptor(id, extra = {}) {
  return {
    id,
    title: { zh: `${id} 中文标题`, en: `${id} english title` },
    params: { zh: `${id} 参数摘要`, en: `${id} params summary` },
    intro: { zh: `${id} 中文介绍`, en: `${id} english intro` },
    docPath: `docs/${id}/NOTES.md`,
    description: `${id} 短描述`,
    readDoc: () => `# ${id} 维护笔记\n正文。`,
    build: () => ({
      name: id,
      description: `${id} 短描述`,
      parameters: {},
      execute: async (args) => ({ ok: true, args }),
    }),
    ...extra,
  };
}

/** 假 tools 服务（同 DSH 的形状：register(def) → dispose）。 */
function makeTools() {
  const map = new Map();
  return {
    map,
    register(def) {
      if (map.has(def.name)) throw new Error(`duplicate tool: ${def.name}`);
      map.set(def.name, def);
      return () => map.delete(def.name);
    },
  };
}

/** 假 ctx：effect 收集 disposer；get('tools') 给假 tools 服务。 */
function makeCtx(tools) {
  const disposers = [];
  return {
    disposers,
    ctx: {
      effect(fn) {
        const d = fn();
        if (typeof d === 'function') disposers.push(d);
        return d;
      },
      get(name) {
        return name === 'tools' ? tools : undefined;
      },
    },
    disposeAll() {
      for (const d of [...disposers].reverse()) {
        try { d(); } catch { /* ignore */ }
      }
      disposers.length = 0;
    },
  };
}

await test('R1. 注册表：登记 / 列表 / 取 / 撤销；重复 id、非法 id、缺 build、非对象都抛错', () => {
  const reg = createToolRegistry();
  assert.deepEqual(reg.list(), []);
  assert.deepEqual(reg.ids(), []);
  assert.equal(reg.get('missing'), null);

  const disposeA = reg.register(descriptor('alpha_tool'));
  const disposeB = reg.register(descriptor('beta_tool'));
  assert.deepEqual(reg.ids(), ['alpha_tool', 'beta_tool']);
  assert.equal(reg.get('alpha_tool').title.zh, 'alpha_tool 中文标题');

  assert.throws(() => reg.register(descriptor('alpha_tool')), /已注册/);
  for (const bad of [null, undefined, 'x', 42, [], {}]) {
    assert.throws(() => reg.register(bad), /工具描述|非法工具 id|缺少 build/, `非法登记项 ${JSON.stringify(bad)}`);
  }
  assert.throws(() => reg.register(descriptor('UPPER')), /非法工具 id/);
  assert.throws(() => reg.register(descriptor('a-b')), /非法工具 id/);
  assert.throws(() => reg.register(descriptor('no_build', { build: undefined })), /缺少 build/);

  disposeA();
  assert.deepEqual(reg.ids(), ['beta_tool']);
  disposeA(); // 幂等
  assert.deepEqual(reg.ids(), ['beta_tool']);
  disposeB();
  assert.deepEqual(reg.ids(), []);
});

await test('R2. 目录：全部字段来自登记项；en 缺省回落 zh；desc 缺省调 build() 取；enabled/active 与设置一致；空表 = []', () => {
  const reg = createToolRegistry();
  reg.register(descriptor('alpha_tool'));
  reg.register(descriptor('beta_tool', {
    title: { zh: '乙中文标题' },
    params: { zh: '乙参数' },
    intro: { zh: '乙介绍' },
    description: undefined,
    build: () => ({ name: 'beta_tool', description: 'beta 由 build 给的描述', parameters: {}, execute: async () => ({}) }),
  }));

  assert.deepEqual(listSkillTools(DEFAULT_SETTINGS, { moduleEnabled: true }), [], '没给 registry → 空目录');
  assert.deepEqual(listSkillTools(DEFAULT_SETTINGS, { moduleEnabled: true, registry: createToolRegistry() }), [], '空登记表 → 空目录');

  const settings = normalizeSettings({ skillToolsEnabled: { alpha_tool: false } }, DEFAULT_SETTINGS);
  const list = listSkillTools(settings, { moduleEnabled: true, registry: reg });
  assert.equal(list.length, 2);
  const [a, b] = list;
  assert.deepEqual(Object.keys(a).sort(), [
    'active', 'desc', 'displayName', 'displayNameEn', 'docPath', 'enabled', 'id', 'intro', 'introEn',
    'name', 'params', 'paramsEn',
  ]);
  assert.equal(a.id, 'alpha_tool');
  assert.equal(a.name, 'alpha_tool');
  assert.equal(a.displayName, 'alpha_tool 中文标题');
  assert.equal(a.displayNameEn, 'alpha_tool english title');
  assert.equal(a.params, 'alpha_tool 参数摘要');
  assert.equal(a.paramsEn, 'alpha_tool params summary');
  assert.equal(a.intro, 'alpha_tool 中文介绍');
  assert.equal(a.introEn, 'alpha_tool english intro');
  assert.equal(a.desc, 'alpha_tool 短描述');
  assert.equal(a.docPath, 'docs/alpha_tool/NOTES.md');
  assert.equal(a.enabled, false);
  assert.equal(a.active, false);

  assert.equal(b.displayName, '乙中文标题');
  assert.equal(b.displayNameEn, '乙中文标题', 'en 缺省回落 zh');
  assert.equal(b.paramsEn, '乙参数');
  assert.equal(b.introEn, '乙介绍');
  assert.equal(b.desc, 'beta 由 build 给的描述', 'description 缺省 = build() 的 description');

  const offAll = listSkillTools(settings, { moduleEnabled: false, registry: reg });
  assert.equal(offAll.every((t) => t.active === false), true, '总模块关 → active 全 false');
  assert.equal(offAll[0].enabled, false, 'enabled 仍反映单工具设置');
  assert.equal(offAll[1].enabled, true, '缺省 = 开');
  assert.equal('doc' in offAll[0] && 'text' in offAll[0], false, '列表快照不带文档全文');
});

await test('R3. 读文档：走登记项 readDoc()；未知 id → null；没 readDoc / readDoc 抛错 → { error }', () => {
  const reg = createToolRegistry();
  reg.register(descriptor('alpha_tool'));
  reg.register(descriptor('no_doc', { readDoc: undefined, docPath: '' }));
  reg.register(descriptor('broken', { readDoc: () => { throw new Error('磁盘坏了'); } }));

  const doc = readSkillToolDoc(reg, 'alpha_tool');
  assert.equal(doc.id, 'alpha_tool');
  assert.equal(doc.docPath, 'docs/alpha_tool/NOTES.md');
  assert.equal(doc.text, '# alpha_tool 维护笔记\n正文。');
  assert.equal(readSkillToolDoc(reg, 'nope'), null);
  assert.equal(readSkillToolDoc(null, 'alpha_tool'), null);
  const none = readSkillToolDoc(reg, 'no_doc');
  assert.equal(typeof none.error, 'string');
  const bad = readSkillToolDoc(reg, 'broken');
  assert.match(bad.error, /磁盘坏了/);
});

await test('R4. 挂载：登记后才 sync 挂上；关着的单工具不挂、打开后补挂；已挂后再关 execute 抛「工具已关闭」；长出来新工具 sync 补挂', async () => {
  const tools = makeTools();
  const h = makeCtx(tools);
  const reg = createToolRegistry();
  let moduleOn = true;
  const offTools = new Set();
  const logs = [];
  const mounter = createSkillToolsMounter({
    ctx: h.ctx,
    diag: (m) => logs.push(m),
    isEnabled: () => moduleOn,
    isToolEnabled: (id) => !offTools.has(id),
    registry: reg,
  });

  assert.equal(mounter.mount(), true, '空登记表也能挂（只是没工具）');
  assert.equal(tools.map.size, 0);

  reg.register(descriptor('alpha_tool'));
  reg.register(descriptor('beta_tool'));
  assert.equal(tools.map.size, 0, '登记后要等下一次 sync 才挂（不直接碰宿主）');
  assert.equal(mounter.sync(), true);
  assert.deepEqual([...tools.map.keys()].sort(), ['alpha_tool', 'beta_tool']);
  assert.deepEqual(await tools.map.get('alpha_tool').execute({ a: 1 }), { ok: true, args: { a: 1 } });
  mounter.sync();
  assert.equal(tools.map.size, 2, '重复 sync 不重复注册');

  offTools.add('alpha_tool');
  await assert.rejects(() => tools.map.get('alpha_tool').execute({}), /工具已关闭：alpha_tool/);
  assert.deepEqual(await tools.map.get('beta_tool').execute({}), { ok: true, args: {} }, '关一个不影响别的');
  offTools.delete('alpha_tool');
  assert.deepEqual(await tools.map.get('alpha_tool').execute({}), { ok: true, args: {} }, '再打开恢复');

  offTools.add('gamma_tool');
  reg.register(descriptor('gamma_tool'));
  mounter.sync();
  assert.equal(tools.map.has('gamma_tool'), false, '登记时单工具开关关着 → 先不挂');
  offTools.delete('gamma_tool');
  mounter.sync();
  assert.equal(tools.map.has('gamma_tool'), true, '打开后下一次 sync 补挂');

  moduleOn = false;
  await assert.rejects(() => tools.map.get('beta_tool').execute({}), /模块已关闭：skill-tools/);
  assert.equal(mounter.sync(), false);
  assert.equal(tools.map.size, 3, '总闸关掉不注销已挂的（靠 execute 拦）');
  moduleOn = true;
  assert.deepEqual(await tools.map.get('beta_tool').execute({}), { ok: true, args: {} }, '总闸打开恢复');
  assert.ok(logs.some((m) => m.includes('skill tools mounted=')), '应有挂载日志');
});

await test('R5. 撤销登记 / 扩展卸载：下一次 sync 把宿主里的工具注销；build() 返回 name 不一致报错且不挂', () => {
  const tools = makeTools();
  const h = makeCtx(tools);
  const reg = createToolRegistry();
  const mounter = createSkillToolsMounter({
    ctx: h.ctx,
    diag: () => {},
    isEnabled: () => true,
    isToolEnabled: () => true,
    registry: reg,
  });
  const disposeA = reg.register(descriptor('alpha_tool'));
  reg.register(descriptor('beta_tool'));
  mounter.sync();
  assert.deepEqual([...tools.map.keys()].sort(), ['alpha_tool', 'beta_tool']);
  disposeA();
  mounter.sync();
  assert.deepEqual([...tools.map.keys()], ['beta_tool'], '撤销登记的 α 被注销');

  reg.register(descriptor('wrong_name', {
    build: () => ({ name: 'not_the_id', description: 'x', parameters: {}, execute: async () => ({}) }),
  }));
  mounter.sync();
  assert.equal(tools.map.has('wrong_name'), false, 'build 名字不一致的挂不上');
  assert.equal(tools.map.has('beta_tool'), true, '别的已挂工具不受影响');

  h.disposeAll();
  assert.equal(tools.map.size, 0, 'ctx dispose 后工具都注销');
});

/** 走真实 createCoreApi 的 /api/aux/skill-tools* 路由（其它依赖给最小桩，用不到）。 */
async function makeApi({ registry, moduleEnabled = true, settings }) {
  const route = { current: null };
  const ctx = {
    get(name) {
      if (name === 'webServer') {
        return {
          register(options) {
            route.current = options;
            return () => { route.current = null; };
          },
        };
      }
      return undefined;
    },
    effect(fn) { return fn(); },
  };
  const api = createCoreApi({
    ctx,
    settingsCtl: { refresh: () => settings, current: () => settings, raw: () => settings, save() {}, reset() {}, settingsFile: '' },
    getStore: () => { throw new Error('不该用到 store'); },
    stateStore: {},
    doctor: {},
    clock: {},
    skillAdmin: { handleRoute: async () => false },
    isEnabled: (id) => (id === 'skill-tools' ? moduleEnabled : true),
    toolRegistry: registry,
  });
  assert.equal(api.mount(), true);
  assert.ok(route.current, '路由应已挂上');
  return async (method, path) => new Promise((resolve, reject) => {
    const req = Readable.from([]);
    req.method = method;
    req.url = path;
    req.headers = { host: '127.0.0.1:6761' };
    let status = 0;
    const res = {
      writeHead(code) { status = code; },
      end(data) {
        let body = null;
        try { body = data === undefined || data === '' ? null : JSON.parse(String(data)); } catch { body = null; }
        resolve({ status, body });
      },
    };
    Promise.resolve(route.current.handler(req, res)).catch(reject);
  });
}

await test('R6. GET /api/aux/skill-tools：目录来自登记表（标题/参数/介绍/desc/路径），模块关时 ok:false/disabled 但仍给列表', async () => {
  const reg = createToolRegistry();
  reg.register(descriptor('alpha_tool'));
  const settings = normalizeSettings({ skillToolsEnabled: { alpha_tool: false } }, DEFAULT_SETTINGS);
  const request = await makeApi({ registry: reg, moduleEnabled: false, settings });
  const r = await request('GET', '/api/aux/skill-tools');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.disabled, true);
  assert.equal(r.body.moduleEnabled, false);
  assert.equal(r.body.tools.length, 1);
  const t = r.body.tools[0];
  assert.equal(t.id, 'alpha_tool');
  assert.equal(t.displayName, 'alpha_tool 中文标题');
  assert.equal(t.displayNameEn, 'alpha_tool english title');
  assert.equal(t.params, 'alpha_tool 参数摘要');
  assert.equal(t.paramsEn, 'alpha_tool params summary');
  assert.equal(t.intro, 'alpha_tool 中文介绍');
  assert.equal(t.introEn, 'alpha_tool english intro');
  assert.equal(t.desc, 'alpha_tool 短描述');
  assert.equal(t.enabled, false);
  assert.equal(t.active, false);
  assert.equal(t.docPath, 'docs/alpha_tool/NOTES.md');
  assert.equal('text' in t, false, '列表不带文档全文');

  const onReq = await makeApi({ registry: reg, moduleEnabled: true, settings });
  const on = await onReq('GET', '/api/aux/skill-tools');
  assert.equal(on.body.ok, true);
  assert.equal(on.body.tools[0].active, false, '总模块开着但单工具关 → active false');
});

await test('R7. GET /api/aux/skill-tools/<id>/doc：按需读登记项的 readDoc()；未知 id 404；readDoc 抛错 500', async () => {
  const reg = createToolRegistry();
  reg.register(descriptor('alpha_tool'));
  reg.register(descriptor('broken', { readDoc: () => { throw new Error('读不了'); } }));
  const settings = normalizeSettings({}, DEFAULT_SETTINGS);
  const request = await makeApi({ registry: reg, settings });

  const ok = await request('GET', '/api/aux/skill-tools/alpha_tool/doc');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.id, 'alpha_tool');
  assert.equal(ok.body.path, 'docs/alpha_tool/NOTES.md');
  assert.equal(ok.body.text, '# alpha_tool 维护笔记\n正文。');

  const missing = await request('GET', '/api/aux/skill-tools/nope/doc');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.ok, false);

  const broken = await request('GET', '/api/aux/skill-tools/broken/doc');
  assert.equal(broken.status, 500);
  assert.match(broken.body.error, /读不了/);
});

console.log(`PASS ${passed}`);
