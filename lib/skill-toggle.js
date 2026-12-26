/**
 * 技能开关（M5）：只改 SKILL.md frontmatter 里的 `disable-model-invocation` 一行。
 *
 * 依据（DSH 0.3.0-rc.4 源码，`@deepseek-ai/dsh-skill-filesystem` 的 parseInvocationPolicy）：
 *   - `disable-model-invocation: true` → invocation.modelInvocable=false：
 *       `dsh-tool-skill` 不再把它放进模型的 <available_skills> 目录，`skill` 工具调用会抛
 *       SKILL_NOT_MODEL_INVOCABLE；但 userInvocable 仍是 true，用户手打 `/技能名` 照常注入。
 *   - `disable-model-invocation: false`（或没写）→ 模型可用。
 * 改名（`.off` / 改扩展名）会把用户 `/技能名` 也一起废掉，且要挪文件；所以不用改名。
 *
 * 这里只做**纯文本**处理，不碰文件系统；备份/原子写由调用方做。
 * 只认 YAML frontmatter 的顶层标量，不实现完整 YAML：
 *   - 前后端都按 DSH 的同一套布尔口径判值：true/1/yes/on 与 false/0/no/off（不区分大小写），
 *     带引号的按字符串再走同一套；其他值视为非法（DSH 会整条忽略该技能）。
 *   - 写回时只替换那一行（或没有则插在闭合 `---` 前一行），文件其余字节与换行风格不动。
 */

function isFrontmatterOpen(line) {
  return line.replace(/\r$/, '') === '---';
}

/**
 * 找 frontmatter 的位置，规则与 dsh-skill-filesystem 的 parseFrontmatter 相同：
 * 第一行必须正好是 `---`（允许行尾 \r），之后第一行正好 `---` 是闭合行。
 * 返回 null 表示没有可用的 frontmatter。
 */
function locateFrontmatter(text) {
  const raw = String(text ?? '');
  const firstLineEnd = raw.indexOf('\n');
  if (firstLineEnd < 0) return null;
  if (!isFrontmatterOpen(raw.slice(0, firstLineEnd))) return null;
  const contentStart = firstLineEnd + 1;
  let lineStart = contentStart;
  while (lineStart <= raw.length) {
    const nl = raw.indexOf('\n', lineStart);
    const lineEnd = nl < 0 ? raw.length : nl;
    if (isFrontmatterOpen(raw.slice(lineStart, lineEnd))) {
      return {
        raw,
        contentStart,
        closeStart: lineStart,
        content: raw.slice(contentStart, lineStart),
        eol: raw.slice(0, firstLineEnd).endsWith('\r') ? '\r\n' : '\n',
      };
    }
    if (nl < 0) break;
    lineStart = nl + 1;
  }
  return null;
}

/** 取顶层 `key: value` 的原始值（不解析引号/注释）；找不到返回 undefined。 */
function rawField(frontmatterText, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 只匹配行首（没有缩进）的 key；值到行尾（不含 \r / \n）。
  const match = new RegExp(`^${escaped}[ \\t]*:[ \\t]*([^\\r\\n]*)`, 'm').exec(frontmatterText);
  return match ? match[1] : undefined;
}

/**
 * 把 YAML 标量原文按 DSH 的 frontmatterBoolean 口径解读：
 * true/1/yes/on → true；false/0/no/off → false；其它（含空）→ null（非法）。
 * 返回的是「disable-model-invocation」是否开启，不是 enabled。
 */
function parseDisableFlag(rawValue) {
  let value = String(rawValue ?? '').trim();
  if (value === '') return null;
  let quoted = false;
  if (value.startsWith('"')) {
    // 双引号：取到下一个未转义的 "，支持 \" 与 \\。
    let out = '';
    let closed = false;
    for (let i = 1; i < value.length; i += 1) {
      const ch = value[i];
      if (ch === '\\' && i + 1 < value.length) {
        out += value[i + 1];
        i += 1;
      } else if (ch === '"') {
        closed = true;
        break;
      } else {
        out += ch;
      }
    }
    if (!closed) return null;
    value = out;
    quoted = true;
  } else if (value.startsWith("'")) {
    // 单引号：'' 是一个字面单引号。
    let out = '';
    let closed = false;
    for (let i = 1; i < value.length; i += 1) {
      if (value[i] === "'") {
        if (value[i + 1] === "'") {
          out += "'";
          i += 1;
        } else {
          closed = true;
          break;
        }
      } else {
        out += value[i];
      }
    }
    if (!closed) return null;
    value = out;
    quoted = true;
  } else {
    // 未加引号：去掉行尾注释（空白 + #…），再 trim。
    value = value.replace(/[ \t]+#.*$/, '').trim();
  }
  const lower = value.toLowerCase();
  if (lower === 'true' || lower === 'yes' || lower === 'on') return true;
  if (lower === 'false' || lower === 'no' || lower === 'off') return false;
  if (!quoted) {
    // YAML 数字 1 / 0（含 1.0、+1 这种写法）在 DSH 的 frontmatterBoolean 里也算布尔。
    if (value !== '' && Number.isFinite(Number(value))) {
      const n = Number(value);
      if (n === 1) return true;
      if (n === 0) return false;
      return null;
    }
  }
  if (value === '1') return true;
  if (value === '0') return false;
  return null;
}

/**
 * 读技能文件的开关状态（模型视角：停用 = disable-model-invocation 为真）。
 *   - 没有完整 frontmatter → { enabled:false, toggleAvailable:false, valid:false, problem }
 *   - 合法/未写该键 → toggleAvailable:true；enabled 与 DSH 的 modelInvocable 一致
 *   - 该键值非法（DSH 会忽略整个技能）→ enabled:false、valid:false，仍然可切换把它修回来
 *     （因为只看 frontmatter 结构，不看值）。
 */
export function readSkillToggleState(text) {
  const fm = locateFrontmatter(text);
  if (!fm) {
    return {
      enabled: false,
      toggleAvailable: false,
      valid: false,
      problem: '缺少完整的 --- frontmatter，无法切换',
    };
  }
  const raw = rawField(fm.content, 'disable-model-invocation');
  if (raw === undefined) return { enabled: true, toggleAvailable: true, valid: true };
  const flag = parseDisableFlag(raw);
  if (flag === null) {
    return {
      enabled: false,
      toggleAvailable: true,
      valid: false,
      problem: 'disable-model-invocation 的值不合法（需为布尔值），DSH 会忽略该技能',
    };
  }
  return { enabled: !flag, toggleAvailable: true, valid: true };
}

/**
 * 返回改好开关的新文本：只动 `disable-model-invocation` 这一行（已有则就地换值；
 * 没有则插到闭合 `---` 前一行）。enabled=true → 写 `false`；enabled=false → 写 `true`。
 * 没有完整 frontmatter 时抛错（不擅自给坏文件造一个 frontmatter）。
 * 文件其余字节（正文、其他键、空行、换行风格）保持原样。
 */
export function setSkillEnabled(text, enabled) {
  if (typeof enabled !== 'boolean') throw new TypeError('enabled 必须是布尔值');
  const fm = locateFrontmatter(text);
  if (!fm) throw new Error('技能文件缺少完整的 --- frontmatter，无法切换');
  const line = `disable-model-invocation: ${enabled ? 'false' : 'true'}`;
  const keyLine = /^disable-model-invocation[ \t]*:[^\r\n]*/gm;
  let nextContent;
  if (keyLine.test(fm.content)) {
    keyLine.lastIndex = 0;
    nextContent = fm.content.replace(keyLine, line);
  } else {
    // 新插一行：fm.content 的末尾（闭合 --- 之前）一定以换行结束（空 frontmatter 除外）。
    nextContent = `${fm.content}${line}${fm.eol}`;
  }
  return `${fm.raw.slice(0, fm.contentStart)}${nextContent}${fm.raw.slice(fm.closeStart)}`;
}

/** 给测试/诊断用：把解析出的开关值还原成「enabled」。 */
export function isSkillModelInvocable(text) {
  return readSkillToggleState(text).enabled;
}
