/**
 * core-api（M8 从 index.js 搬出）：/api/aux/... HTTP 路由的装配与分发。
 *   - 设置读写 /api/aux/settings、/api/aux/reset：控制面，常驻（否则关掉 core-api 后没有 API 能再打开）。
 *   - 核心数据路由 /api/aux/core/*：受模块开关 core-api 管；关掉 → 返回 { ok:false, disabled:true }。
 *   - /api/aux/skills*：交给 skill-admin 的 handleRoute（受 skill-admin 开关管）。
 *   - GET /api/aux/core/doctor：还受 doctor 开关管。
 *   - M14：GET /api/aux/skill-tools → 附带工具列表（技能工具模块关时 ok:false/disabled 但仍给出列表）；
 *     GET /api/aux/skill-tools/<id>/doc → 按需读该工具的 skills/<dir>/NOTES.md 全文（只读）。
 * webServer 是可选的：拿不到就不挂，路由不影响水位/时钟；第一次 pre-step 由 index.js 再补试一次。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_SETTINGS, normalizeSettings, writeSettings } from './settings.js';
import { normalizeCoreBState, renderCoreSection } from './core-inject.js';
import { listSkillTools, readSkillToolDoc } from './skill-tools-catalog.js';

/**
 * @param {object} deps
 * @param {object} deps.ctx
 * @param {object} deps.settingsCtl 设置运行时（refresh / raw / current / save / reset / settingsFile）
 * @param {(settings: object) => object} deps.getStore
 * @param {object} deps.stateStore
 * @param {{ runNow: () => object }} deps.doctor
 * @param {{ getLastPercent: () => number|null }} deps.clock
 * @param {{ handleRoute: Function }} deps.skillAdmin
 * @param {(id: string) => boolean} deps.isEnabled 模块开关
 * @param {object} [deps.toolRegistry] 扩展工具登记表（缺省 = 空目录，测试可用）
 */
export function createCoreApi({ ctx, settingsCtl, getStore, stateStore, doctor, clock, skillAdmin, isEnabled, toolRegistry = null }) {
  const refreshSettings = settingsCtl.refresh;
  const coreStoreFor = getStore;
  const runDoctorNow = () => doctor.runNow();
  /** /api/aux 路由是否已挂上（webServer 可选；懒挂载由 index.js 的 pre-step 补试）。 */
  let routesMounted = false;

  /* ─────────────── HTTP（设置页用） ─────────────── */

  /* ─────────────── HTTP（设置页用） ─────────────── */

  const sendJson = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };

  const readBody = (req) =>
    new Promise((resolve) => {
      let data = '';
      let done = false;
      // 超过 1MB 得先把 Promise 收掉再掐断：只 destroy 的话它永远不 settle
      const finish = (value) => {
        if (!done) {
          done = true;
          resolve(value);
        }
      };
      req.on('data', (chunk) => {
        data += chunk;
        if (data.length > 1_000_000) {
          data = '';
          finish({});
          req.destroy();
        }
      });
      req.on('end', () => {
        try {
          finish(JSON.parse(data || '{}'));
        } catch {
          finish({});
        }
      });
      req.on('error', () => finish({}));
    });

  /** 来源校验：浏览器带了 Origin 就必须等于 `http://` + Host，别的网页挡在外面。 */
  const originAllowed = (req) => {
    const origin = req.headers.origin;
    if (!origin) return true;
    return origin === `http://${req.headers.host || ''}`;
  };

  /* ─────────────── 核心（M4）：设置页用的读写路由 ─────────────── */

  const coreRouteError = (res, err) => {
    const message = String(err?.message ?? err);
    const status = /不存在|垃圾箱中没有|不在垃圾箱/.test(message) ? 404 : 400;
    return sendJson(res, status, { ok: false, error: message });
  };

  const coreFiltersFrom = (url) => {
    const filter = {};
    const rawZone = url.searchParams.get('zone');
    if (rawZone !== null && rawZone.trim() !== '') {
      const zones = rawZone.split(',').map((z) => z.trim()).filter((z) => z !== '');
      for (const zone of zones) {
        if (!['A', 'B', 'C', 'D'].includes(zone)) {
          throw new Error(`未知区: ${zone}（只允许 A/B/C/D）`);
        }
      }
      filter.zone = zones.length === 1 ? zones[0] : zones;
    }
    const rawEnabled = url.searchParams.get('enabled');
    if (rawEnabled === '1' || rawEnabled === 'true') filter.enabled = true;
    else if (rawEnabled === '0' || rawEnabled === 'false') filter.enabled = false;
    const q = url.searchParams.get('q');
    if (q !== null && q.trim() !== '') filter.query = q.trim();
    return filter;
  };

  /** 只挑 core-store 认识的字段；undefined 的键不带上（update 的部分更新靠这个）。 */
  const pickEntryFields = (body) => {
    const out = {};
    for (const key of ['title', 'body', 'enabled', 'core', 'remind', 'scope', 'keywords']) {
      if (body && Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
        out[key] = body[key];
      }
    }
    return out;
  };

  /** 人物表单可能提交逗号串；数组原样交给 core-store 校验。 */
  const stringList = (value) => {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
      return value
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter((s) => s !== '');
    }
    return value;
  };

  const jsonNumber = (raw) => {
    if (raw === null || raw === '') return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };


  const handle = async (req, res, url) => {
    const path = url.pathname;

    // 技能路由整体交给 skill-admin（含它自己的模块开关 / disabled 响应）。
    if (await skillAdmin.handleRoute(req, res, url, { sendJson, readBody })) return;

    if (req.method === 'GET' && path === '/api/aux/settings') {
      settingsCtl.refresh();
      return sendJson(res, 200, {
        ok: true,
        // settings 是文件里的原样（没文件就是 null）；effective 是此刻真正生效的那一份
        settings: settingsCtl.raw(),
        effective: settingsCtl.current(),
      });
    }

    if (req.method === 'POST' && path === '/api/aux/settings') {
      const base = settingsCtl.refresh();
      const body = await readBody(req);
      const next = normalizeSettings(body, base);
      try {
        writeSettings(settingsCtl.settingsFile, next);
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
      }
      // 写成功后立刻切到新值，不等下一轮 mtime 检查
      settingsCtl.save(next);
      return sendJson(res, 200, { ok: true, settings: settingsCtl.current() });
    }

    if (req.method === 'POST' && path === '/api/aux/reset') {
      settingsCtl.reset();
      return sendJson(res, 200, { ok: true });
    }

    /* ── M14 附带工具管理页：列表（不含文档全文）+ 维护文档按需只读 ── */

    if (req.method === 'GET' && path === '/api/aux/skill-tools') {
      const settings = refreshSettings();
      const moduleEnabled = isEnabled('skill-tools');
      const payload = {
        ok: moduleEnabled,
        moduleEnabled,
        tools: listSkillTools(settings, { moduleEnabled, registry: toolRegistry }),
      };
      if (!moduleEnabled) {
        payload.disabled = true;
        payload.error = '模块已关闭：skill-tools';
      }
      return sendJson(res, 200, payload);
    }

    const skillToolDocRoute = /^\/api\/aux\/skill-tools\/([^/]+)\/doc$/.exec(path);
    if (req.method === 'GET' && skillToolDocRoute) {
      let id = skillToolDocRoute[1];
      try {
        id = decodeURIComponent(id);
      } catch {
        /* 坏的百分号编码按原样当未知 id，交给目录返回 404 */
      }
      const doc = readSkillToolDoc(toolRegistry, id);
      if (!doc) return sendJson(res, 404, { ok: false, error: `未知工具：${id}` });
      if (typeof doc.error === 'string') {
        return sendJson(res, 500, { ok: false, error: `读取维护文档失败：${doc.error}` });
      }
      // 只读文档：与总模块开关无关（关了也能看），不写盘、不接受调用方拼路径。
      return sendJson(res, 200, {
        ok: true,
        id: doc.id,
        path: doc.docPath,
        absPath: doc.absPath,
        text: doc.text,
      });
    }

    // 模块开关 core-api：核心数据路由整体 disabled（设置路由是控制面，始终可用）。
    if (path.startsWith('/api/aux/core/') && !isEnabled('core-api')) {
      return sendJson(res, 200, { ok: false, disabled: true, error: '模块已关闭：core-api' });
    }


    /* ── 核心条目 ── */

    if (req.method === 'GET' && path === '/api/aux/core/entries') {
      try {
        const store = coreStoreFor(refreshSettings());
        const filter = coreFiltersFrom(url);
        const entries = store.listEntries(Object.keys(filter).length > 0 ? filter : undefined);
        return sendJson(res, 200, { ok: true, entries, warnings: store.getWarnings() });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    if (req.method === 'POST' && path === '/api/aux/core/entries') {
      const body = await readBody(req);
      try {
        const store = coreStoreFor(refreshSettings());
        const audit = { by: 'owner', reason: body?.reason };
        const id = typeof body?.id === 'string' ? body.id.trim() : body?.id;
        if (id !== undefined && id !== null && id !== '') {
          const existing = store.getEntry(String(id));
          if (!existing) return sendJson(res, 404, { ok: false, error: `条目不存在: ${String(id)}` });
          if (body.zone !== undefined && body.zone !== existing.zone) {
            return sendJson(res, 400, { ok: false, error: `不能换区：${existing.id} 属于 ${existing.zone} 区` });
          }
          const patch = pickEntryFields(body);
          const entry = store.updateEntry(existing.id, patch, audit);
          return sendJson(res, 200, { ok: true, action: 'updated', entry, warnings: store.getWarnings() });
        }
        if (body?.zone === undefined) {
          return sendJson(res, 400, { ok: false, error: '新建条目需要 zone（A/B/C/D）' });
        }
        const data = { zone: body.zone, ...pickEntryFields(body) };
        const entry = store.createEntry(data, audit);
        return sendJson(res, 200, { ok: true, action: 'created', entry, warnings: store.getWarnings() });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    const entryOne = /^\/api\/aux\/core\/entries\/([^/]+)$/.exec(path);
    if (req.method === 'GET' && entryOne) {
      try {
        const id = decodeURIComponent(entryOne[1]);
        const store = coreStoreFor(refreshSettings());
        const entry = store.getEntry(id);
        if (!entry) return sendJson(res, 404, { ok: false, error: `条目不存在: ${id}` });
        const payload = { ok: true, entry };
        const records = url.searchParams.get('records');
        if (records === '1' || records === 'true') {
          payload.records = [...store.readRecords(id)].reverse();
        }
        payload.warnings = store.getWarnings();
        return sendJson(res, 200, payload);
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    const entryAction = /^\/api\/aux\/core\/entries\/([^/]+)\/(delete|restore)$/.exec(path);
    if (req.method === 'POST' && entryAction) {
      const body = await readBody(req);
      try {
        const id = decodeURIComponent(entryAction[1]);
        const store = coreStoreFor(refreshSettings());
        const audit = { by: 'owner', reason: body?.reason };
        const entry =
          entryAction[2] === 'delete'
            ? store.softDelete(id, audit)
            : store.restore(id, audit);
        return sendJson(res, 200, { ok: true, action: entryAction[2], entry, warnings: store.getWarnings() });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    if (req.method === 'GET' && path === '/api/aux/core/trash') {
      try {
        const store = coreStoreFor(refreshSettings());
        const trash = store.listTrash();
        return sendJson(res, 200, { ok: true, trash, warnings: store.getWarnings() });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    if (req.method === 'GET' && path === '/api/aux/core/search') {
      try {
        const store = coreStoreFor(refreshSettings());
        const q = url.searchParams.get('q') ?? '';
        const where = url.searchParams.get('where') ?? 'all';
        const opts = { where };
        const limit = jsonNumber(url.searchParams.get('limit'));
        if (limit !== undefined) opts.limit = limit;
        const results = [...store.search(q, opts)];
        return sendJson(res, 200, { ok: true, query: q, where, results, warnings: store.getWarnings() });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    if (req.method === 'GET' && path === '/api/aux/core/stats') {
      try {
        const settings = refreshSettings();
        const store = coreStoreFor(settings);
        const all = [...store.listEntries()];
        const zoneCounts = {};
        for (const zone of ['A', 'B', 'C', 'D']) zoneCounts[zone] = { total: 0, enabled: 0 };
        for (const entry of all) {
          const bucket = zoneCounts[entry.zone];
          if (!bucket) continue;
          bucket.total += 1;
          if (entry.enabled !== false) bucket.enabled += 1;
        }
        const enabledA = all.filter((entry) => entry.zone === 'A' && entry.enabled !== false);
        const budget =
          typeof settings.coreABudgetTokens === 'number' && Number.isFinite(settings.coreABudgetTokens)
            ? settings.coreABudgetTokens
            : 4096;
        let aTokens = 0;
        let aOverBudget = false;
        if (settings.coreInjectA !== false && enabledA.length > 0) {
          const rendered = renderCoreSection('A', enabledA, { budget });
          aTokens = rendered.tokens;
          aOverBudget = rendered.overBudget;
        }
        const bState = stateStore.read().coreB ?? {};
        const bSessions = Object.entries(bState).map(([sessionId, value]) => ({
          sessionId,
          ...(normalizeCoreBState(value) ?? { baselineSeq: null, startAt: null, watermarkNotified: [] }),
        }));
        return sendJson(res, 200, {
          ok: true,
          a: { tokens: aTokens, limit: budget, overBudget: aOverBudget },
          zones: zoneCounts,
          switches: {
            coreInjectA: settings.coreInjectA !== false,
            coreBStart: settings.coreBStart !== false,
            coreBWatermark: settings.coreBWatermark !== false,
            coreInjectC: settings.coreInjectC !== false,
          },
          b: { lastPercent: clock.getLastPercent(), sessions: bSessions },
          warnings: store.getWarnings(),
        });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    /* ── 每日核心检查（M5）：GET 立刻跑一次，写 doctor.log；结果里的 problems 是未解决项 ── */

    if (req.method === 'GET' && path === '/api/aux/core/doctor') {
      if (!isEnabled('doctor')) {
        return sendJson(res, 200, { ok: false, disabled: true, error: '模块已关闭：doctor' });
      }
      const result = runDoctorNow();
      return sendJson(res, 200, { ok: true, doctor: result });
    }

    /* ── 人物 ── */

    if (req.method === 'GET' && path === '/api/aux/core/people') {
      try {
        const store = coreStoreFor(refreshSettings());
        const people = [...store.listPeople()];
        return sendJson(res, 200, { ok: true, people, warnings: store.getWarnings() });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    if (req.method === 'POST' && path === '/api/aux/core/people') {
      const body = await readBody(req);
      try {
        const store = coreStoreFor(refreshSettings());
        const data = {};
        if (typeof body?.id === 'string' && body.id.trim() !== '') data.id = body.id.trim();
        if (body?.name !== undefined) data.name = body.name;
        if (body?.aliases !== undefined) data.aliases = stringList(body.aliases);
        if (body?.body !== undefined) data.body = body.body;
        if (body?.keywords !== undefined) data.keywords = stringList(body.keywords);
        const person = store.upsertPerson(data, { by: 'owner', reason: body?.reason });
        return sendJson(res, 200, { ok: true, person, warnings: store.getWarnings() });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    /* ── 交接 ── */

    if (req.method === 'GET' && path === '/api/aux/core/handover') {
      try {
        const store = coreStoreFor(refreshSettings());
        const date = url.searchParams.get('date');
        if (date !== null && date.trim() !== '') {
          const day = date.trim();
          // items = 旧天库（历史）；daily = M6 每日；todo = 待做区（两套接口一起回，UI 一次拿全）
          const items = [...store.listHandovers(day)];
          const daily = [...store.listDaily(day)];
          const todo = [...store.listTodo()];
          return sendJson(res, 200, { ok: true, date: day, items, daily, todo, warnings: store.getWarnings() });
        }
        const all = [...store.listHandovers()];
        const counts = new Map();
        for (const item of all) {
          const day = typeof item.date === 'string' ? item.date : String(item.id ?? '').slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
          counts.set(day, (counts.get(day) ?? 0) + 1);
        }
        const days = [...counts.keys()]
          .sort()
          .map((day) => ({ date: day, count: counts.get(day) }));
        const todo = [...store.listTodo()];
        const dailyAll = [...store.listDaily()];
        const dailyCounts = new Map();
        for (const item of dailyAll) {
          const day = typeof item?.id === 'string' ? item.id.slice(0, 10) : '';
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
          dailyCounts.set(day, (dailyCounts.get(day) ?? 0) + 1);
        }
        const dailyDays = [...dailyCounts.keys()]
          .sort()
          .map((day) => ({ date: day, count: dailyCounts.get(day) }));
        return sendJson(res, 200, { ok: true, days, dailyDays, todo, warnings: store.getWarnings() });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    /* ── 日记区（不自动注入）：日记按天分条 + 想说池 ── */

    if (req.method === 'GET' && path === '/api/aux/core/diary') {
      try {
        const store = coreStoreFor(refreshSettings());
        const date = url.searchParams.get('date');
        const wish = [...store.listWish()];
        if (date !== null && date.trim() !== '') {
          const day = date.trim();
          const items = [...store.listDiary(day)];
          return sendJson(res, 200, { ok: true, date: day, items, wish, warnings: store.getWarnings() });
        }
        const all = [...store.listDiary()];
        const counts = new Map();
        for (const item of all) {
          const day = typeof item?.id === 'string' ? item.id.slice(1, 11) : '';
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
          counts.set(day, (counts.get(day) ?? 0) + 1);
        }
        const days = [...counts.keys()]
          .sort()
          .map((day) => ({ date: day, count: counts.get(day) }));
        return sendJson(res, 200, { ok: true, days, wish, warnings: store.getWarnings() });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    /* ── 记录制度（M4 追加）：只读 <coreDir>/docs/记录制度.md；不建目录不写盘 ── */

    if (req.method === 'GET' && path === '/api/aux/core/doc') {
      try {
        const settings = refreshSettings();
        const dir =
          typeof settings.coreDir === 'string' && settings.coreDir.trim() !== ''
            ? resolve(settings.coreDir.trim())
            : resolve(DEFAULT_SETTINGS.coreDir);
        const file = join(dir, 'docs', '记录制度.md');
        if (!existsSync(file)) {
          return sendJson(res, 404, { ok: false, error: `制度文件不存在: ${file}` });
        }
        const text = readFileSync(file, 'utf8');
        return sendJson(res, 200, { ok: true, text });
      } catch (err) {
        return coreRouteError(res, err);
      }
    }

    return sendJson(res, 404, { ok: false, error: `未知接口：${req.method} ${path}` });
  };

  /* ─────────────── 路由挂载：webServer 可选，懒挂载 ─────────────── */

  /**
   * 探测 webServer 并注册 `/api/aux` 路由；成功返回 true。
   *
   * 启动时试一次；拿不到不算失败——有的 profile 根本没有 webServer，有的则是
   * webServer 服务晚于本插件才就绪。后者由第一次 pre-step 再补试一次。
   * 注册仍走 ctx.effect，插件卸载时路由会跟着撤掉。
   */
  function mountRoutes() {
    if (routesMounted) return true;

    // 服务未注入时直接读 ctx.webServer 可能抛错，所以用 ctx.get 探测
    let webServer;
    try {
      webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
    } catch {
      webServer = undefined;
    }
    if (!webServer || typeof webServer.register !== 'function') return false;

    try {
      ctx.effect(
        () =>
          webServer.register({
            kind: 'prefix',
            path: '/api/aux',
            handler: async (req, res) => {
              if (!originAllowed(req)) {
                try {
                  sendJson(res, 403, { ok: false, error: '只接受同源请求' });
                } catch {
                  // 响应已经发不出去就算了
                }
                return;
              }
              try {
                await handle(req, res, new URL(req.url, 'http://127.0.0.1'));
              } catch (err) {
                try {
                  sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
                } catch {
                  // 响应已经发不出去就算了
                }
              }
            },
          }),
        'aux: /api/aux 路由',
      );
    } catch (err) {
      // 路由挂不上只影响设置页读写，水位与时钟照常
      console.warn(`[aux] /api/aux 路由没挂上：${String(err?.message ?? err)}`);
      return false;
    }

    routesMounted = true;
    return true;
  }

  return { mount: mountRoutes, isMounted: () => routesMounted };
}
