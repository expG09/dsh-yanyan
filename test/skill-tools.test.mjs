/**
 * skill-tools 测试（普通 node，不用真 DSH 进程、不联网）：
 *   - meme_lookup 定义形状、参数 schema、render 文本；
 *   - execute 注入 mock fetch：成功、失败、超时、无输出等返回短报错不抛穿；
 *   - 挂载器 + 真 apply 接线：模块开关（默认开；关着不挂；打开后首次 pre-step 懒挂载；
 *     已挂载再关 → execute 报「模块已关闭：skill-tools」且不请求；打开恢复）；
 *     单工具开关；工具目录与按需文档；不新增 pre-step handler（仍是 4 个）。
 * 全部数据都在 os.tmpdir() 临时目录（USERPROFILE 也指过去），不碰真实 ~/.dsh / yanyan-core。
 *
 * 跑法：`node test/skill-tools.test.mjs`
 */
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

let passed = 0;
let skipped = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'aux-skill-tools-test-'));
const fakeHome = join(tempRoot, 'home');
mkdirSync(fakeHome, { recursive: true });
const oldProfile = process.env.USERPROFILE;
process.env.USERPROFILE = fakeHome;

try {
  const settingsMod = await import('../lib/settings.js');
  const { apply } = await import('../index.js');
  const {
    buildMemeLookupTool,
    renderMemeLookupOutput,
    MEME_FALLBACK_NOTE,
    DEFAULT_MEME_TIMEOUT_MS,
  } = await import('../lib/skill-meme.js');
  const { createSkillToolsMounter } = await import('../lib/skill-tools-mount.js');

  await test('S18. meme_lookup 定义：name、短描述、query 必填 schema；render 成功/空结果/失败文本', () => {
    const def = buildMemeLookupTool({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ items: [] }) }) });
    assert.equal(def.name, 'meme_lookup');
    assert.ok(def.description.includes('梗Wiki') && def.description.includes('不用读技能'));
    assert.ok(def.description.length <= 100, `描述要短（现在 ${def.description.length} 字）`);
    assert.deepEqual(def.parameters.required, ['query']);
    assert.equal(def.parameters.properties.query.type, 'string');
    assert.equal(def.parameters.additionalProperties, false);
    assert.equal(typeof def.output.render, 'function');
    assert.equal(typeof def.execute, 'function');
    const okText = renderMemeLookupOutput({
      ok: true,
      query: '打工人',
      items: [{
        title: '打工人',
        summary: '自嘲称呼',
        tags: ['文字梗', '网络用语'],
        url: 'https://cnmeme.wiki/entry/%E6%89%93%E5%B7%A5%E4%BA%BA',
      }],
    });
    assert.ok(okText.includes('打工人') && okText.includes('摘要：自嘲称呼'));
    assert.ok(okText.includes('tags：文字梗、网络用语'));
    assert.ok(okText.includes('来源：https://cnmeme.wiki/entry/%E6%89%93%E5%B7%A5%E4%BA%BA'));
    assert.ok(okText.includes(MEME_FALLBACK_NOTE));
    const emptyText = renderMemeLookupOutput({ ok: true, query: '图恒宇', items: [] });
    assert.ok(emptyText.includes('梗Wiki 没收录「图恒宇」'));
    assert.ok(emptyText.includes(MEME_FALLBACK_NOTE));
    assert.equal(renderMemeLookupOutput({ ok: false, error: '梗Wiki 查询超时（15 秒）。' }), '梗Wiki 查询超时（15 秒）。');
    assert.equal(DEFAULT_MEME_TIMEOUT_MS, 15000);
  });

  await test('S19. meme_lookup execute（mock fetch）：请求 URL/limit、取前 3 条、来源链接、空结果说明没收录、无冷却可连查', async () => {
    const calls = [];
    const payload = {
      schema_version: 1,
      items: [
        { slug: '打工人', title: '打工人', summary: '自嘲称呼', tags: ['文字梗', '网络用语'] },
        { slug: 'chill-guy', title: 'Chill Guy', summary: '松弛感', tags: ['外网梗'] },
        { slug: 'x', title: '第三条', summary: 's3', tags: [] },
        { slug: 'fourth', title: '第四条', summary: 's4', tags: [] },
      ],
    };
    const tool = buildMemeLookupTool({
      timeoutMs: 15000,
      fetch: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, json: async () => payload };
      },
    });
    const out = await tool.execute({ query: ' 打工人 ' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://cnmeme.wiki/api/v1/public/memes?q=${encodeURIComponent('打工人')}&limit=5`);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.headers.accept, 'application/json');
    assert.ok(calls[0].init.signal && typeof calls[0].init.signal.aborted === 'boolean');
    assert.equal(out.ok, true);
    assert.equal(out.query, '打工人');
    assert.equal(out.count, 3);
    assert.equal(out.items.length, 3);
    assert.deepEqual(out.items[0], {
      title: '打工人',
      slug: '打工人',
      summary: '自嘲称呼',
      tags: ['文字梗', '网络用语'],
      url: `https://cnmeme.wiki/entry/${encodeURIComponent('打工人')}`,
    });
    assert.equal(out.items[1].url, 'https://cnmeme.wiki/entry/chill-guy');
    assert.equal(out.note, MEME_FALLBACK_NOTE);
    const text = tool.output.render({}, out)[0].text;
    assert.ok(text.includes('打工人') && text.includes('摘要：自嘲称呼'));
    assert.ok(text.includes('tags：文字梗、网络用语'));
    assert.ok(text.includes('来源：https://cnmeme.wiki/entry/'));
    assert.ok(text.includes(MEME_FALLBACK_NOTE));
    assert.ok(!text.includes('第四条'), '最多返回 3 条');

    await tool.execute({ query: '打工人' });
    assert.equal(calls.length, 2, 'meme_lookup 没有冷却，每次直接 fetch');

    const emptyTool = buildMemeLookupTool({
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ items: [] }) }),
    });
    const empty = await emptyTool.execute({ query: '图恒宇' });
    assert.equal(empty.ok, true);
    assert.equal(empty.count, 0);
    assert.deepEqual(empty.items, []);
    const emptyText = emptyTool.output.render({}, empty)[0].text;
    assert.ok(emptyText.includes('梗Wiki 没收录「图恒宇」'));
    assert.ok(emptyText.includes(MEME_FALLBACK_NOTE));
  });

  await test('S20. meme_lookup 失败短错：query 空 / HTTP 非 2xx / 非 JSON / 缺 items / 网络错 / 超时 / 返回异常，不抛穿', async () => {
    const tool = buildMemeLookupTool({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ items: [] }) }) });
    const emptyQuery = await tool.execute({ query: '   ' });
    assert.equal(emptyQuery.ok, false);
    assert.match(emptyQuery.error, /query 必填/);
    const noQuery = await tool.execute({});
    assert.equal(noQuery.ok, false);
    assert.match(noQuery.error, /query 必填/);

    const http = await buildMemeLookupTool({
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    }).execute({ query: '打工人' });
    assert.equal(http.ok, false);
    assert.match(http.error, /HTTP 503/);

    const notJson = await buildMemeLookupTool({
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }),
    }).execute({ query: '打工人' });
    assert.equal(notJson.ok, false);
    assert.match(notJson.error, /不是 JSON/);

    const noItems = await buildMemeLookupTool({
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ foo: 1 }) }),
    }).execute({ query: '打工人' });
    assert.equal(noItems.ok, false);
    assert.match(noItems.error, /格式看不懂/);

    const net = await buildMemeLookupTool({
      fetch: async () => {
        throw new Error('getaddrinfo ENOTFOUND cnmeme.wiki');
      },
    }).execute({ query: '打工人' });
    assert.equal(net.ok, false);
    assert.match(net.error, /请求失败/);
    assert.match(net.error, /ENOTFOUND/);

    const timeout = await buildMemeLookupTool({
      fetch: async () => {
        throw Object.assign(new Error('This operation was aborted'), { name: 'TimeoutError' });
      },
    }).execute({ query: '打工人' });
    assert.equal(timeout.ok, false);
    assert.match(timeout.error, /查询超时（15 秒）/);

    const weird = await buildMemeLookupTool({ fetch: async () => null }).execute({ query: '打工人' });
    assert.equal(weird.ok, false);
    assert.match(weird.error, /返回异常/);
  });

  /* ── 挂载器：一个工具 meme_lookup ── */
  await test('S8. 挂载器：关着不注册；打开注册 meme_lookup；关掉 execute 抛模块关闭且不请求；打开恢复；dispose 注销', async () => {
    const registered = new Map();
    const disposers = [];
    const ctx = {
      get(name) {
        if (name !== 'tools') return undefined;
        return {
          register(tool) {
            registered.set(tool.name, tool);
            return () => registered.delete(tool.name);
          },
        };
      },
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
        return dispose;
      },
    };
    let enabled = false;
    let fetches = 0;
    const mounter = createSkillToolsMounter({
      ctx,
      isEnabled: () => enabled,
      options: {
        memeLookup: {
          fetch: async () => {
            fetches += 1;
            return { ok: true, status: 200, json: async () => ({ items: [] }) };
          },
        },
      },
    });
    assert.equal(mounter.mount(), false, '关着不挂');
    assert.equal(registered.size, 0);
    assert.equal(mounter.isMounted(), false);

    enabled = true;
    assert.equal(mounter.mount(), true);
    assert.equal(mounter.isMounted(), true);
    assert.deepEqual([...registered.keys()], ['meme_lookup']);
    assert.equal(typeof registered.get('meme_lookup').execute, 'function');
    const tool = registered.get('meme_lookup');
    const good = await tool.execute({ query: '打工人' });
    assert.equal(good.ok, true);
    assert.equal(fetches, 1);

    enabled = false;
    await assert.rejects(() => tool.execute({ query: '打工人' }), /模块已关闭：skill-tools/);
    assert.equal(fetches, 1, '模块关闭后不应去请求接口');
    enabled = true;
    const again = await tool.execute({ query: '打工人' });
    assert.equal(again.ok, true);
    assert.equal(fetches, 2);
    for (const dispose of disposers) dispose();
    assert.equal(registered.size, 0, 'dispose 后注销');

    // tools 服务拿不到（或 ctx.get 抛错）→ mount 返回 false，不抛
    const noTools = createSkillToolsMounter({
      ctx: {
        get() {
          throw new Error('no service');
        },
        effect() {
          throw new Error('不应调用 effect');
        },
      },
      isEnabled: () => true,
    });
    assert.equal(noTools.mount(), false);
  });

  /* ── 真 apply：模块开关 + 懒挂载 + pre-step handler 数不变 ── */
  const coreDir = join(tempRoot, 'core');
  const settingsFile = join(fakeHome, '.dsh', 'aux-settings.json');
  const clockFile = join(tempRoot, 'clock.md');
  const writeSettingsFile = (patch = {}) => {
    settingsMod.writeSettings(
      settingsFile,
      settingsMod.normalizeSettings({ ...patch, coreDir, clockFile }, settingsMod.DEFAULT_SETTINGS),
    );
  };

  function makeHarness() {
    const h = { route: null, handlers: [], disposers: [], tools: new Map() };
    h.webServer = {
      register(options) {
        h.route = options;
        return () => {
          h.route = null;
        };
      },
    };
    h.toolsService = {
      register(tool) {
        h.tools.set(tool.name, tool);
        return () => h.tools.delete(tool.name);
      },
    };
    const ctx = {
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function') h.disposers.push(dispose);
        return dispose;
      },
      on(event, handler, options) {
        h.handlers.push({ event, handler, options: options || {} });
        return () => {};
      },
      get(name) {
        if (name === 'webServer') return h.webServer;
        if (name === 'tools') return h.toolsService;
        return undefined;
      },
      tokenMeter: { contextPressure: () => ({ pressureTokens: 10, contextWindow: 1000 }) },
    };
    apply(ctx, {});
    h.dispose = () => {
      for (const dispose of [...h.disposers].reverse()) {
        try {
          dispose();
        } catch {
          /* ignore */
        }
      }
      h.disposers.length = 0;
      h.handlers.length = 0;
    };
    return h;
  }

  function request(h, method, url, body) {
    assert.ok(h.route, '路由应已挂上');
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')];
      const req = Readable.from(payload);
      req.method = method;
      req.url = url;
      req.headers = { host: '127.0.0.1:2767' };
      let status = 0;
      const res = {
        writeHead(code) {
          status = code;
        },
        end(data) {
          let parsed = null;
          try {
            parsed = data === undefined || data === '' ? null : JSON.parse(String(data));
          } catch {
            parsed = null;
          }
          resolve({ status, body: parsed });
        },
      };
      Promise.resolve(h.route.handler(req, res)).catch(reject);
    });
  }
  const post = (h, path, body) => request(h, 'POST', path, body);

  async function runPreStep(h, payload) {
    const prepended = h.handlers
      .filter((x) => x.event === 'agent/pre-step' && x.options.prepend)
      .slice()
      .reverse();
    const normal = h.handlers.filter((x) => x.event === 'agent/pre-step' && !x.options.prepend);
    const list = [...prepended, ...normal];
    const full = { signal: new AbortController().signal, ...payload };
    let index = 0;
    const next = async () => {
      if (index >= list.length) return { kind: 'enter', messages: [] };
      const current = list[index];
      index += 1;
      return current.handler(full, next);
    };
    return next();
  }

  function makeAgent(id) {
    const session = {
      header: { id },
      events: [],
      get seq() {
        return this.events.length;
      },
      async readEvents(from, to) {
        return this.events.slice(from, to === undefined ? this.events.length : to);
      },
    };
    return { id, session };
  }

  await test('S9. 真 apply：默认挂上 meme_lookup；skill-tools=false 不挂；打开后首次 pre-step 懒挂载；再关 execute 报模块关闭；恢复', async () => {
    writeSettingsFile({});
    let h = makeHarness();
    try {
      assert.equal(h.tools.has('meme_lookup'), true, '默认（开）apply 时就挂上');
      assert.equal(h.handlers.length, 4, '不新增 pre-step handler（4 = aux + core + compact + 联想）');
    } finally {
      h.dispose();
    }

    writeSettingsFile({ modules: { 'skill-tools': false } });
    h = makeHarness();
    try {
      assert.equal(h.tools.has('meme_lookup'), false, '关着时启动不注册');
      assert.equal(h.handlers.length, 4, '仍然是 4 个 pre-step handler');

      const opened = await post(h, '/api/aux/settings', { modules: { 'skill-tools': true } });
      assert.equal(opened.status, 200);
      assert.equal(opened.body.ok, true);
      assert.equal(opened.body.settings.modules['skill-tools'], true);
      assert.equal(h.tools.has('meme_lookup'), false, '打开后要等下一次 pre-step 才补挂');
      await runPreStep(h, { agent: makeAgent('sess-skill-tools-on'), turn: 1, step: 1 });
      assert.equal(h.tools.has('meme_lookup'), true, '首次 pre-step 懒挂载补挂上');
      const tool = h.tools.get('meme_lookup');

      const closed = await post(h, '/api/aux/settings', { modules: { 'skill-tools': false } });
      assert.equal(closed.body.ok, true);
      await assert.rejects(() => tool.execute({ query: '打工人' }), /模块已关闭：skill-tools/);

      const reopened = await post(h, '/api/aux/settings', { modules: { 'skill-tools': true } });
      assert.equal(reopened.body.ok, true);
      // 用空 query 走一遍 execute：不发网络请求，也能证明开关打开后确实执行到了定义
      const out = await tool.execute({ query: '' });
      assert.equal(out.ok, false);
      assert.match(out.error, /query 必填/);
    } finally {
      h.dispose();
    }
  });

  /* ── M14：单工具开关 + 附带工具管理页的数据接口 ── */

  const pluginRoot = fileURLToPath(new URL('..', import.meta.url));

  await test('S21. 挂载器单工具开关：关掉只拦它（execute 抛工具已关闭且不请求）；再开恢复；总模块仍是总闸', async () => {
    const registered = new Map();
    const disposers = [];
    let registerCalls = 0;
    const ctx = {
      get(name) {
        if (name !== 'tools') return undefined;
        return {
          register(tool) {
            registerCalls += 1;
            registered.set(tool.name, tool);
            return () => registered.delete(tool.name);
          },
        };
      },
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
        return dispose;
      },
    };
    let moduleOn = true;
    const flags = { meme_lookup: true };
    let fetches = 0;
    const mounter = createSkillToolsMounter({
      ctx,
      isEnabled: () => moduleOn,
      isToolEnabled: (name) => flags[name],
      options: {
        memeLookup: {
          fetch: async () => {
            fetches += 1;
            return {
              ok: true,
              status: 200,
              json: async () => ({ items: [{ slug: 'dagongren', title: '打工人', summary: '摘要', tags: ['打工'] }] }),
            };
          },
        },
      },
    });
    assert.equal(mounter.mount(), true);
    assert.deepEqual([...registered.keys()], ['meme_lookup']);
    assert.equal(registerCalls, 1);

    // 关掉 meme_lookup：execute 抛「工具已关闭：meme_lookup」，不请求
    flags.meme_lookup = false;
    await assert.rejects(() => registered.get('meme_lookup').execute({ query: '打工人' }), /工具已关闭：meme_lookup/);
    assert.equal(fetches, 0, '关掉的工具不能去请求接口');

    // 再打开 → 同一个已挂 definition 恢复执行（不重新注册）
    flags.meme_lookup = true;
    const meme = await registered.get('meme_lookup').execute({ query: '打工人' });
    assert.equal(meme.ok, true);
    assert.equal(meme.count, 1);
    assert.equal(fetches, 1);
    assert.equal(registerCalls, 1, '没有重新注册');
    assert.equal(registered.size, 1);

    // 总模块关：抛「模块已关闭：skill-tools」（单工具开也没用），且不请求
    moduleOn = false;
    await assert.rejects(() => registered.get('meme_lookup').execute({ query: '打工人' }), /模块已关闭：skill-tools/);
    assert.equal(fetches, 1);
    moduleOn = true;
    assert.equal((await registered.get('meme_lookup').execute({ query: '打工人' })).ok, true, '总模块打开后恢复');
    assert.equal(fetches, 2);

    for (const dispose of disposers) dispose();
    assert.equal(registered.size, 0, 'dispose 后全部注销');
  });

  await test('S22. 挂载器按开关决定注册：启动时关着的不挂；之后打开 → sync() 补挂（不重复注册）；总模块关时不挂', async () => {
    const registered = new Map();
    const disposers = [];
    let registerCalls = 0;
    const ctx = {
      get(name) {
        if (name !== 'tools') return undefined;
        return {
          register(tool) {
            registerCalls += 1;
            registered.set(tool.name, tool);
            return () => registered.delete(tool.name);
          },
        };
      },
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function') disposers.push(dispose);
        return dispose;
      },
    };
    const flags = { meme_lookup: false };
    let moduleOn = true;
    const mounter = createSkillToolsMounter({
      ctx,
      isEnabled: () => moduleOn,
      isToolEnabled: (name) => flags[name],
      options: {},
    });
    assert.equal(mounter.mount(), true);
    assert.equal(registered.size, 0, '关着的 meme_lookup 启动时不注册');
    assert.equal(registerCalls, 0);

    // 打开 → sync 补挂
    flags.meme_lookup = true;
    assert.equal(mounter.sync(), true);
    assert.deepEqual([...registered.keys()], ['meme_lookup']);
    assert.equal(registerCalls, 1);
    const badQuery = await registered.get('meme_lookup').execute({ query: '' });
    assert.equal(badQuery.ok, false, '走到了定义本身的校验，说明没被开关拦');
    assert.match(badQuery.error, /query 必填/);
    assert.equal(mounter.sync(), true);
    assert.equal(registerCalls, 1, 'sync 幂等：已挂的工具不重复注册');

    // 再关掉：execute 拦；sync 不会把它再注册一遍
    flags.meme_lookup = false;
    await assert.rejects(() => registered.get('meme_lookup').execute({ query: '打工人' }), /工具已关闭：meme_lookup/);
    assert.equal(mounter.sync(), true);
    assert.equal(registerCalls, 1);

    // 总模块关 → sync 不挂任何东西（也返回 false）
    moduleOn = false;
    assert.equal(mounter.sync(), false);
    assert.equal(registerCalls, 1);
    moduleOn = true;
    for (const dispose of disposers) dispose();
    assert.equal(registered.size, 0);
  });

  await test('S23. 真 apply GET /api/aux/skill-tools：列表（含介绍/参数摘要来源 desc、不含文档全文）+ 按需文档接口映射正确、未知 id/穿越 404、单工具开关经 settings 落盘', async () => {
    writeSettingsFile({});
    const h = makeHarness();
    try {
      const list = await request(h, 'GET', '/api/aux/skill-tools');
      assert.equal(list.status, 200);
      assert.equal(list.body.ok, true);
      assert.equal(list.body.moduleEnabled, true);
      assert.equal(list.body.disabled, undefined);
      assert.deepEqual(list.body.tools.map((t) => t.id), ['meme_lookup']);
      const expectedDocs = { meme_lookup: 'skills/meme-lookup/NOTES.md' };
      for (const t of list.body.tools) {
        assert.equal(t.name, t.id);
        assert.equal(t.enabled, true);
        assert.equal(t.active, true);
        assert.equal(t.docPath, expectedDocs[t.id], `${t.id} 维护文档路径`);
        assert.equal(typeof t.desc, 'string');
        assert.ok(t.desc.length > 0);
        assert.equal(t.desc, h.tools.get(t.id).description, 'desc 与注册的工具描述一致');
        assert.equal(typeof t.intro, 'string');
        assert.ok(t.intro.length > 30, `${t.id} 要有几行短介绍`);
        assert.equal(typeof t.introEn, 'string');
        assert.ok(t.introEn.length > 30);
        assert.equal('doc' in t, false, '列表不返回文档全文');
        assert.equal('text' in t, false, '列表不返回文档全文');
      }
      // 短介绍要点（干什么 / 什么时候用 / 注意点）
      const byId = Object.fromEntries(list.body.tools.map((t) => [t.id, t]));
      assert.ok(byId.meme_lookup.intro.includes('梗Wiki') && byId.meme_lookup.intro.includes('没收录不等于梗不存在'), '查梗介绍：梗Wiki + 没收录≠不存在');
      // 工具描述保持短（没因介绍变长）
      for (const t of list.body.tools) assert.ok(t.desc.length <= 100, `${t.id} desc 仍应短`);

      // 按需文档：读到对应 NOTES.md 全文（与磁盘文件一致）
      for (const [id, rel] of Object.entries(expectedDocs)) {
        const doc = await request(h, 'GET', '/api/aux/skill-tools/' + id + '/doc');
        assert.equal(doc.status, 200);
        assert.equal(doc.body.ok, true);
        assert.equal(doc.body.id, id);
        assert.equal(doc.body.path, rel);
        assert.equal(doc.body.text, readFileSync(join(pluginRoot, ...rel.split('/')), 'utf8'));
        assert.ok(doc.body.text.startsWith('# '), 'NOTES.md 正文');
        assert.ok(doc.body.text.length > 500);
      }
      // 未知工具 / 路径穿越都 404，不读别的文件
      for (const bad of ['nope', 'contact_sheet', '..%2Fpackage.json', '%2e%2e%2fpackage.json', 'meme_lookup%2F..%2F..%2Fpackage.json']) {
        const r = await request(h, 'GET', '/api/aux/skill-tools/' + bad + '/doc');
        assert.equal(r.status, 404, `未知 id ${bad}`);
        assert.equal(r.body.ok, false);
        assert.match(r.body.error, /未知工具/);
      }
      const unknown = await request(h, 'GET', '/api/aux/skill-tools/meme_lookup');
      assert.equal(unknown.status, 404, '列表之外的子路径没有路由');
      const unknown2 = await request(h, 'GET', '/api/aux/skill-tools/meme_lookup/doc/extra');
      assert.equal(unknown2.status, 404);

      // 单工具开关经现有 settings POST 写入 → 列表反映；总模块仍开
      const saved = await post(h, '/api/aux/settings', { skillToolsEnabled: { meme_lookup: false } });
      assert.equal(saved.status, 200);
      assert.equal(saved.body.ok, true);
      assert.deepEqual(saved.body.settings.skillToolsEnabled, { meme_lookup: false });
      const list2 = await request(h, 'GET', '/api/aux/skill-tools');
      assert.equal(list2.body.ok, true);
      assert.equal(list2.body.moduleEnabled, true);
      const m2 = Object.fromEntries(list2.body.tools.map((t) => [t.id, t]));
      assert.equal(m2.meme_lookup.enabled, false);
      assert.equal(m2.meme_lookup.active, false);

      // 已挂载后才关掉的 → execute 抛「工具已关闭：<name>」
      await assert.rejects(() => h.tools.get('meme_lookup').execute({ query: '打工人' }), /工具已关闭：meme_lookup/);

      const saved2 = await post(h, '/api/aux/settings', { skillToolsEnabled: { meme_lookup: true } });
      assert.equal(saved2.body.ok, true);
      assert.deepEqual(saved2.body.settings.skillToolsEnabled, { meme_lookup: true });
    } finally {
      h.dispose();
    }
  });

  await test('S24. 真 apply 单工具开关：启动时关着的不挂；POST 打开 → 下一轮 pre-step 静默补挂；总模块关 → 不挂/列表 disabled；打开总闸 → 首次 pre-step 补挂', async () => {
    writeSettingsFile({ skillToolsEnabled: { meme_lookup: false } });
    let h = makeHarness();
    try {
      assert.equal(h.tools.has('meme_lookup'), false, '关着的单工具启动不注册');
      assert.equal(h.handlers.length, 4, '不新增 pre-step handler（4 = aux + core + compact + 联想）');
      const opened = await post(h, '/api/aux/settings', { skillToolsEnabled: { meme_lookup: true } });
      assert.equal(opened.body.ok, true);
      assert.equal(h.tools.has('meme_lookup'), false, '改设置后还不挂，等下一轮 pre-step');
      await runPreStep(h, { agent: makeAgent('sess-tools-on'), turn: 1, step: 1 });
      assert.equal(h.tools.has('meme_lookup'), true, '下一轮 pre-step 静默 sync 补挂');
      const closed = await post(h, '/api/aux/settings', { skillToolsEnabled: { meme_lookup: false } });
      assert.equal(closed.body.ok, true);
      await assert.rejects(() => h.tools.get('meme_lookup').execute({ query: '打工人' }), /工具已关闭：meme_lookup/);
    } finally {
      h.dispose();
    }

    // 总模块关时，即使单工具开关开，也不挂、不可用；列表 disabled；只读文档仍能看
    writeSettingsFile({ modules: { 'skill-tools': false }, skillToolsEnabled: { meme_lookup: true } });
    h = makeHarness();
    try {
      assert.equal(h.tools.has('meme_lookup'), false, '总闸关 → meme_lookup 不挂');
      const list = await request(h, 'GET', '/api/aux/skill-tools');
      assert.equal(list.status, 200);
      assert.equal(list.body.ok, false);
      assert.equal(list.body.moduleEnabled, false);
      assert.equal(list.body.disabled, true);
      assert.match(list.body.error, /模块已关闭：skill-tools/);
      assert.equal(list.body.tools.length, 1);
      for (const t of list.body.tools) {
        assert.equal(t.enabled, true, '单工具设置本身仍显示开');
        assert.equal(t.active, false, '但总闸关着 → 不生效');
      }
      const doc = await request(h, 'GET', '/api/aux/skill-tools/meme_lookup/doc');
      assert.equal(doc.status, 200);
      assert.equal(doc.body.ok, true);
      assert.ok(doc.body.text.includes('meme-lookup'));

      const opened = await post(h, '/api/aux/settings', { modules: { 'skill-tools': true } });
      assert.equal(opened.body.ok, true);
      assert.equal(h.tools.has('meme_lookup'), false, '打开总闸也要等下一轮 pre-step 才挂');
      await runPreStep(h, { agent: makeAgent('sess-mod-on'), turn: 1, step: 1 });
      assert.equal(h.tools.has('meme_lookup'), true, '打开总闸后补挂 meme_lookup');
      const list2 = await request(h, 'GET', '/api/aux/skill-tools');
      assert.equal(list2.body.ok, true);
      assert.equal(list2.body.moduleEnabled, true);
      assert.equal(list2.body.tools.every((t) => t.active === true), true);
    } finally {
      h.dispose();
    }
  });

  await test('S25. 工具目录：listSkillTools 的 enabled/active 与 settings 一致；catalog 的 desc 与 builder 的 description 一致；intro 中英齐、不改工具描述', async () => {
    const { listSkillTools, readSkillToolDoc, SKILL_TOOL_CATALOG, skillToolById } = await import('../lib/skill-tools-catalog.js');
    assert.deepEqual(SKILL_TOOL_CATALOG.map((t) => t.id), ['meme_lookup']);
    assert.equal(skillToolById('nope'), null);
    assert.equal(skillToolById('contact_sheet'), null);
    assert.equal(readSkillToolDoc('nope'), null);
    assert.equal(readSkillToolDoc('../package.json'), null);
    assert.equal(readSkillToolDoc(123), null);
    assert.deepEqual(
      Object.fromEntries(SKILL_TOOL_CATALOG.map((t) => [t.id, t.desc])),
      { meme_lookup: buildMemeLookupTool().description },
      'desc 单一来源：就是 builder 的 description（没有为管理页加长）',
    );
    for (const t of SKILL_TOOL_CATALOG) {
      assert.ok(t.desc.length <= 100, `${t.id} desc 保持短`);
      assert.ok(t.intro.length > 30 && t.introEn.length > 30, `${t.id} 中英介绍都在`);
      assert.equal(typeof t.docPath, 'string');
      assert.ok(t.docPath.startsWith('skills/') && t.docPath.endsWith('/NOTES.md'));
      assert.ok(readSkillToolDoc(t.id).text.length > 500);
    }
    const on = listSkillTools(settingsMod.normalizeSettings({}, settingsMod.DEFAULT_SETTINGS), { moduleEnabled: true });
    assert.equal(on.every((t) => t.enabled === true && t.active === true), true);
    assert.equal(on.every((t) => !('doc' in t) && !('text' in t)), true, '列表快照不带文档全文');

    const oneOff = settingsMod.normalizeSettings({ skillToolsEnabled: { meme_lookup: false } }, settingsMod.DEFAULT_SETTINGS);
    const ls = listSkillTools(oneOff, { moduleEnabled: true });
    assert.deepEqual(ls.map((t) => [t.id, t.enabled, t.active]), [['meme_lookup', false, false]]);
    const modOff = listSkillTools(settingsMod.normalizeSettings({}, settingsMod.DEFAULT_SETTINGS), { moduleEnabled: false });
    assert.equal(modOff.every((t) => t.active === false), true, '总模块关 → active 全 false');
    assert.equal(modOff[0].enabled, true, 'enabled 仍反映单工具设置');
    // 旧设置（没有 skillToolsEnabled）→ 全开
    const old = listSkillTools({ modules: {} }, { moduleEnabled: true });
    assert.equal(old.every((t) => t.enabled === true), true);
  });
} finally {
  process.env.USERPROFILE = oldProfile;
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* Windows 上刚 kill 的子进程句柄偶尔还占着，清不掉就留给系统临时目录 */
  }
}

console.log(`PASS ${passed}`);
