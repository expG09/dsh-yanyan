/**
 * skill-admin（M8 从 index.js 搬出）：技能目录扫描、frontmatter 解析、备份命名、
 * 技能修改记录接线，以及 /api/aux/skills* 的 HTTP 路由（列表/读/存/删/开关/记录）。
 * 纯文件逻辑仍在 lib/skill-toggle.js、lib/skill-records.js。
 *
 * 模块开关 `skill-admin` 关掉时：/api/aux/skills* 一律返回 disabled JSON，不读写任何文件。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { coreDirOf, moduleEnabled } from './settings.js';
import { readSkillToggleState, setSkillEnabled } from './skill-toggle.js';
import { appendSkillRecord, readSkillRecords, skillRecordsDir } from './skill-records.js';

/* ─────────────── 技能目录扫描 / 备份命名（原样搬出） ─────────────── */

/** 技能 id 只允许字母、数字、点、下划线、连字符（它同时是 `.dsh/skills` 下的目录名）。 */
const SKILL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function pad2Num(n) {
  return String(n).padStart(2, '0');
}

/** 备份文件名里的时间戳：本地时间 YYYYMMDD-HHMMSS。 */
function backupStamp(date = new Date()) {
  return (
    `${date.getFullYear()}${pad2Num(date.getMonth() + 1)}${pad2Num(date.getDate())}` +
    `-${pad2Num(date.getHours())}${pad2Num(date.getMinutes())}${pad2Num(date.getSeconds())}`
  );
}

/** 找一个没用过的备份名：<base>.bak-<stamp>（同一秒第二次就 -2、-3…）。 */
function uniqueBackupPath(base, stamp) {
  let candidate = `${base}.bak-${stamp}`;
  let i = 2;
  while (existsSync(candidate)) {
    candidate = `${base}.bak-${stamp}-${i}`;
    i += 1;
  }
  return candidate;
}

/** 解析 SKILL.md 的 frontmatter（name/description 等标量；缩进续行用空格拼）。没有返回 null。 */
function parseSkillFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text ?? ''));
  if (!match) return null;
  const data = {};
  let key = null;
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      let value = kv[2].trim();
      if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'")))
      ) {
        value = value.slice(1, -1);
      }
      data[key] = value;
    } else if (key !== null && /^\s+\S/.test(line)) {
      data[key] = `${data[key]} ${line.trim()}`;
    }
  }
  return data;
}

/** 扫 <skillsDir>：子目录里的 SKILL.md 与根目录下的 *.md（跳过 . 开头与 *.bak-*）。 */
function scanSkillFiles(skillsDir) {
  let entries;
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const dirent of entries) {
    const entryName = dirent.name;
    if (entryName.startsWith('.')) continue;
    let id;
    let file;
    if (dirent.isDirectory()) {
      file = join(skillsDir, entryName, 'SKILL.md');
      if (!existsSync(file)) continue;
      id = entryName;
    } else if (dirent.isFile() && entryName.endsWith('.md') && !entryName.includes('.bak-')) {
      file = join(skillsDir, entryName);
      id = entryName.slice(0, -3);
    } else {
      continue;
    }
    if (!SKILL_ID_RE.test(id)) continue;
    let content;
    try {
      content = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const front = parseSkillFrontmatter(content) ?? {};
    let updatedAt = null;
    let bytes = Buffer.byteLength(content, 'utf8');
    try {
      const st = statSync(file);
      updatedAt = st.mtime.toISOString();
      bytes = st.size;
    } catch {
      /* 文件刚好没了也无所谓 */
    }
    // M5：与 DSH 的 modelInvocable 同一口径（frontmatter 的 disable-model-invocation）。
    // 停用 = 模型目录里看不到、skill 工具加载不了；用户手打 /名字 仍可用。
    const toggle = readSkillToggleState(content);
    out.push({
      id,
      name: typeof front.name === 'string' && front.name.trim() !== '' ? front.name.trim() : id,
      description: typeof front.description === 'string' ? front.description.trim() : '',
      path: file,
      enabled: toggle.enabled,
      toggleAvailable: toggle.toggleAvailable,
      bytes,
      updatedAt,
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/**
 * @param {object} deps
 * @param {(msg: string) => void} deps.diag
 * @param {() => object} deps.getSettings 当前生效设置（热更新）
 */
export function createSkillAdmin({ diag, getSettings }) {
  /** 技能修改记录目录：<coreDir>/skill-records（不放 .dsh/skills）。 */
  function skillRecordsDirFor(settings) {
    return skillRecordsDir(resolve(coreDirOf(settings)));
  }
  
  /** 追加一条技能修改记录；失败只写诊断日志并返回错误文案（主操作已落盘，不因记账失败吞回去）。 */
  function recordSkillChange(settings, id, record) {
    try {
      appendSkillRecord(skillRecordsDirFor(settings), id, record);
      return null;
    } catch (err) {
      const message = String(err?.message ?? err);
      diag(`skill record failed id=${id} action=${record?.action ?? '?'} ${message}`);
      return message;
    }
  }

  /**
   * 处理 /api/aux/skills* 路由。是技能路由就返回 true（已响应），不是返回 false 交给 core-api。
   */
  async function handleRoute(req, res, url, { sendJson, readBody }) {
    const path = url.pathname;
    const isSkillPath =
      path === '/api/aux/skills' || path.startsWith('/api/aux/skills/');
    if (!isSkillPath) return false;
    if (!moduleEnabled(getSettings(), 'skill-admin')) {
      sendJson(res, 200, { ok: false, disabled: true, error: '模块已关闭：skill-admin' });
      return true;
    }

        /* ── 技能（`.dsh/skills` 目录） ── */
    
        if (req.method === 'GET' && path === '/api/aux/skills/records') {
          try {
            const id = (url.searchParams.get('name') ?? '').trim();
            if (!SKILL_ID_RE.test(id)) return sendJson(res, 400, { ok: false, error: '技能名称不合法' });
            const records = readSkillRecords(skillRecordsDirFor(getSettings()), id);
            const list = [...records].reverse();
            return sendJson(res, 200, {
              ok: true,
              name: id,
              records: list,
              total: list.length,
              warnings: [...(records.warnings ?? [])],
            });
          } catch (err) {
            return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
          }
        }
    
        if (req.method === 'GET' && path === '/api/aux/skills') {
          try {
            const dir = join(homedir(), '.dsh', 'skills');
            const skills = scanSkillFiles(dir);
            return sendJson(res, 200, { ok: true, dir, skills });
          } catch (err) {
            return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
          }
        }
    
        if (req.method === 'GET' && path === '/api/aux/skills/read') {
          try {
            const id = (url.searchParams.get('name') ?? '').trim();
            if (!SKILL_ID_RE.test(id)) return sendJson(res, 400, { ok: false, error: '技能名称不合法' });
            const dir = join(homedir(), '.dsh', 'skills');
            const summary = scanSkillFiles(dir).find((s) => s.id === id);
            if (!summary) return sendJson(res, 404, { ok: false, error: `技能不存在: ${id}` });
            const content = readFileSync(summary.path, 'utf8');
            return sendJson(res, 200, { ok: true, skill: { ...summary, content } });
          } catch (err) {
            return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
          }
        }
    
        if (req.method === 'POST' && path === '/api/aux/skills/save') {
          const body = await readBody(req);
          try {
            const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
            if (typeof body?.content !== 'string' || body.content.trim() === '') {
              return sendJson(res, 400, { ok: false, error: 'content 不能为空' });
            }
            const front = parseSkillFrontmatter(body.content);
            if (!front) {
              return sendJson(res, 400, { ok: false, error: '技能内容需要以 --- 开头的 frontmatter 块' });
            }
            const frontName = typeof front.name === 'string' ? front.name.trim() : '';
            const frontDesc = typeof front.description === 'string' ? front.description.trim() : '';
            if (frontName === '' || frontDesc === '') {
              return sendJson(res, 400, { ok: false, error: '技能 frontmatter 需要 name 与 description' });
            }
            const requested = typeof body.name === 'string' ? body.name.trim() : '';
            const id = requested !== '' ? requested : frontName;
            if (!SKILL_ID_RE.test(id)) {
              return sendJson(res, 400, {
                ok: false,
                error: '技能名称不合法（只允许字母、数字、点、下划线、连字符，最长 64）',
              });
            }
            const dir = join(homedir(), '.dsh', 'skills');
            let file = join(dir, id, 'SKILL.md');
            let existed = existsSync(file);
            if (!existed && existsSync(join(dir, `${id}.md`))) {
              file = join(dir, `${id}.md`);
              existed = true;
            }
            mkdirSync(dirname(file), { recursive: true });
            let backup = null;
            let beforeContent = null;
            if (existed) {
              beforeContent = readFileSync(file, 'utf8');
              backup = uniqueBackupPath(file, backupStamp());
              copyFileSync(file, backup);
            }
            const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            writeFileSync(tmp, body.content, 'utf8');
            try {
              renameSync(tmp, file);
            } catch (err) {
              try {
                unlinkSync(tmp);
              } catch {
                /* 尽力而为 */
              }
              throw err;
            }
            diag(
              `skill save id=${id} action=${existed ? 'updated' : 'created'} reason=${reason} file=${file}${backup ? ` backup=${backup}` : ''}`,
            );
            const recordError = recordSkillChange(getSettings(), id, {
              by: 'owner',
              action: existed ? 'update' : 'create',
              reason,
              before: existed ? { content: beforeContent } : null,
              after: { content: body.content },
              backup,
            });
            const summary = scanSkillFiles(dir).find((s) => s.id === id);
            return sendJson(res, 200, {
              ok: true,
              action: existed ? 'updated' : 'created',
              id,
              skill: summary ? { ...summary, content: body.content } : null,
              backup,
              recorded: recordError === null,
              ...(recordError === null ? {} : { recordError }),
            });
          } catch (err) {
            return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
          }
        }
    
        if (req.method === 'POST' && path === '/api/aux/skills/delete') {
          const body = await readBody(req);
          try {
            const id = typeof body?.name === 'string' ? body.name.trim() : '';
            if (!SKILL_ID_RE.test(id)) return sendJson(res, 400, { ok: false, error: '技能名称不合法' });
            const dir = join(homedir(), '.dsh', 'skills');
            const dirTarget = join(dir, id);
            const fileTarget = join(dir, `${id}.md`);
            let source = null;
            if (existsSync(dirTarget) && statSync(dirTarget).isDirectory() && existsSync(join(dirTarget, 'SKILL.md'))) {
              source = dirTarget;
            } else if (existsSync(fileTarget)) {
              source = fileTarget;
            }
            if (source === null) return sendJson(res, 404, { ok: false, error: `技能不存在: ${id}` });
            const skillFile = source === dirTarget ? join(dirTarget, 'SKILL.md') : source;
            let beforeContent = null;
            try {
              beforeContent = readFileSync(skillFile, 'utf8');
            } catch {
              beforeContent = null;
            }
            const trashDir = join(homedir(), '.dsh', 'skills-trash');
            mkdirSync(trashDir, { recursive: true });
            const base = join(trashDir, `${id}.bak-${backupStamp()}`);
            let target = base;
            let i = 2;
            while (existsSync(target)) {
              target = `${base}-${i}`;
              i += 1;
            }
            renameSync(source, target);
            const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
            diag(`skill delete id=${id} reason=${reason} moved=${target}`);
            const recordError = recordSkillChange(getSettings(), id, {
              by: 'owner',
              action: 'delete',
              reason,
              before: beforeContent === null ? null : { content: beforeContent },
              after: null,
              backup: target,
            });
            return sendJson(res, 200, {
              ok: true,
              id,
              softDeleted: true,
              backup: target,
              recorded: recordError === null,
              ...(recordError === null ? {} : { recordError }),
            });
          } catch (err) {
            return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
          }
        }
    
        if (req.method === 'POST' && path === '/api/aux/skills/toggle') {
          const body = await readBody(req);
          try {
            const id = typeof body?.name === 'string' ? body.name.trim() : '';
            const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
            if (!SKILL_ID_RE.test(id)) return sendJson(res, 400, { ok: false, error: '技能名称不合法' });
            if (body?.enabled !== undefined && typeof body.enabled !== 'boolean') {
              return sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值（省略=切换当前状态）' });
            }
            const dir = join(homedir(), '.dsh', 'skills');
            const nested = join(dir, id, 'SKILL.md');
            const flat = join(dir, `${id}.md`);
            let file = null;
            if (existsSync(nested)) file = nested;
            else if (existsSync(flat)) file = flat;
            if (file === null) return sendJson(res, 404, { ok: false, error: `技能不存在: ${id}` });
    
            const before = readFileSync(file, 'utf8');
            const state = readSkillToggleState(before);
            if (!state.toggleAvailable) {
              return sendJson(res, 400, {
                ok: false,
                error: state.problem || '技能缺少完整的 --- frontmatter，无法切换',
              });
            }
            // 入参只要求 {name}：省略 enabled = 翻转。带上 enabled（布尔）= 设成该状态（幂等）。
            const enabled = typeof body?.enabled === 'boolean' ? body.enabled : !state.enabled;
            if (enabled === state.enabled) {
              diag(`skill toggle id=${id} enabled=${enabled} changed=0`);
              return sendJson(res, 200, {
                ok: true,
                id,
                enabled,
                toggleAvailable: true,
                changed: false,
                backup: null,
              });
            }
    
            // 只改 frontmatter 的 disable-model-invocation 一行（其余字节不动）。
            const nextContent = setSkillEnabled(before, enabled);
            const preview = readSkillToggleState(nextContent);
            if (!preview.toggleAvailable || preview.enabled !== enabled) {
              throw new Error('切换后的 frontmatter 校验未通过，未写入');
            }
            // 可逆：改前把原文件整份拷成 <原文件>.bak-<本地时间>；同一秒重名加 -2、-3…
            const backup = uniqueBackupPath(file, backupStamp());
            copyFileSync(file, backup);
            // 同目录 tmp + rename 原子写；失败清 tmp（备份保留）。
            const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            writeFileSync(tmp, nextContent, 'utf8');
            try {
              renameSync(tmp, file);
            } catch (err) {
              try {
                unlinkSync(tmp);
              } catch {
                /* 尽力而为 */
              }
              throw err;
            }
            // 回读确认落盘的开关状态确实是想要的（不只信内存里的 nextContent）。
            const landed = readSkillToggleState(readFileSync(file, 'utf8'));
            if (landed.enabled !== enabled) throw new Error('写入后回读的开关状态不符，请检查技能文件');
            diag(`skill toggle id=${id} enabled=${enabled} changed=1 backup=${backup} file=${file}`);
            const recordError = recordSkillChange(getSettings(), id, {
              by: 'owner',
              action: 'toggle',
              reason,
              before: { enabled: state.enabled },
              after: { enabled },
              backup,
            });
            return sendJson(res, 200, {
              ok: true,
              id,
              enabled,
              toggleAvailable: true,
              changed: true,
              backup,
              recorded: recordError === null,
              ...(recordError === null ? {} : { recordError }),
            });
          } catch (err) {
            return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
          }
        }

    return false;
  }

  return { handleRoute, skillRecordsDirFor, recordSkillChange };
}
