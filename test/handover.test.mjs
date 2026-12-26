/**
 * lib/handover.js 的普通 node 测试脚本。
 *
 * 跑法：`node test/handover.test.mjs`
 * 不需要测试框架，也不需要装 @deepseek-ai 依赖；全部通过时最后一行为 `PASS <用例数>`。
 *
 * 日期一律用**本地时区**构造（`new Date(2026, 10, 18)`），所以不管机器在哪个时区，
 * 期望值都是 2026-11-18，测试不会因时区而飘。
 */
import assert from 'node:assert/strict';

import {
  LATEST_COPY_NAME,
  dateKey,
  dayFileName,
  renderFileHeader,
  renderSessionSection,
  renderUpdateBlock,
  resolveHandoverDir,
  sessionHead,
  sessionMarker,
  sessionSectionText,
} from '../lib/handover.js';

/** 本地时间 2026-11-18 深夜：证明取的是本地日期，不是 UTC 日期。 */
const LOCAL_DAY = new Date(2026, 10, 18, 23, 30, 0);

let passed = 0;

function test(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

/** 文件名里不允许出现的 Windows 保留字符（含路径分隔符与通配符）。 */
function assertLegalFileName(name) {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0, '文件名不能为空');
  assert.ok(!/[<>:"/\\|?*\u0000-\u001f]/.test(name), `文件名含非法字符：${name}`);
  assert.ok(!/[. ]$/.test(name), `文件名不能以点或空格结尾：${name}`);
}

test('文件名：一天一份，交接-日期.md（Date 用本地日期）', () => {
  assert.equal(dayFileName(LOCAL_DAY), '交接-2026-11-18.md');
  assert.equal(dayFileName('2026-11-18'), '交接-2026-11-18.md');
  // 日期不同、文件名不同；同一天无论哪个会话都是同一份
  assert.notEqual(dayFileName('2026-11-19'), '交接-2026-11-18.md');
  assert.equal(dayFileName(LOCAL_DAY), dayFileName('2026-11-18'));
  assertLegalFileName(dayFileName(LOCAL_DAY));
  // 「最新」副本的名字是固定名，不是日期名
  assert.equal(LATEST_COPY_NAME, '交接-最新.md');
});

test('坏日期退回今天，不抛错', () => {
  const today = new Date();
  const expected = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(
    today.getDate(),
  ).padStart(2, '0')}`;
  assert.equal(dateKey('not-a-date'), expected);
  assert.equal(dateKey(new Date('nope')), expected);
  assert.equal(dateKey(null), expected);
});

test('会话短 id：摘掉 session- 前缀取前 8 位，非法字符换成下划线', () => {
  assert.equal(sessionHead('session-3df4e987-ca1a-4b99-a83f-1c5caa7d42cf'), '3df4e987');
  assert.equal(sessionHead('ca1a4b99-dead-beef-0000'), 'ca1a4b99');
  // 光一个前缀、没有后半段时不能拼出空标题
  assert.equal(sessionHead('session-'), 'session_');
  assert.equal(sessionHead(''), 'unknown');
});

test('会话标记：只带短 id、不带时间（便于跨次判断这段在不在）', () => {
  const marker = sessionMarker('session-3df4e987-ca1a');
  assert.equal(marker, '## 会话 3df4e987 ·');
  assert.ok(!marker.includes('09:'), marker);
});

test('文件头：一天一份，标题只写日期', () => {
  const head = renderFileHeader(LOCAL_DAY);
  assert.ok(head.startsWith('# 交接 · 2026-11-18\n'), head.split('\n')[0]);
  assert.ok(head.includes('一天一份'));
  assert.ok(head.endsWith('\n'));
  assert.equal(head, renderFileHeader(LOCAL_DAY));
});

test('会话段：带会话短 id 与时刻，五段模板降成三级标题', () => {
  const body = renderSessionSection(LOCAL_DAY, 'session-ca1a4b99', '09:12');
  assert.ok(body.startsWith('\n## 会话 ca1a4b99 · 09:12\n'), body.split('\n')[1] ?? body.split('\n')[0]);
  for (const heading of [
    '### 一、本场做了什么',
    '### 二、下一场必须知道的',
    '### 三、没做完的',
    '### 四、要落账的条目',
    '### 五、这次有没有改热记忆',
  ]) {
    assert.ok(body.includes(heading), `会话段缺少小标题：${heading}`);
  }
  assert.ok(body.includes('写完在这里标「已落账」'));
  assert.ok(body.includes('（有则写改了什么、什么时候；没有就写「没有」）'));
  assert.ok(body.endsWith('\n'));
  // 坏时间不拼出 undefined
  assert.ok(renderSessionSection(LOCAL_DAY, 'x', undefined).includes('## 会话 x · --:--'));
});

test('更新块：标题带会话短 id、档位百分比与 HH:mm', () => {
  assert.equal(
    renderUpdateBlock(70, '09:05', 'session-3df4e987'),
    '\n## 更新 · 3df4e987 · 70%（09:05）\n\n（这一档的进展、新结论、状态变化，补在这里）\n',
  );
  // 纯函数：同样入参同样输出；换会话/换档位就不同
  const a = renderUpdateBlock(75, '00:00', 'session-aaaa1111');
  assert.equal(a, renderUpdateBlock(75, '00:00', 'session-aaaa1111'));
  assert.notEqual(a, renderUpdateBlock(90, '00:00', 'session-aaaa1111'));
  assert.notEqual(a, renderUpdateBlock(75, '00:00', 'session-bbbb2222'));
});

test('更新块：坏时间 / 越界百分比也能拼出成型标题', () => {
  for (const bad of ['', '   ', null, undefined, 42]) {
    const block = renderUpdateBlock(70, bad, 'session-xxxx');
    assert.ok(block.includes('## 更新 · xxxx · 70%（--:--）\n'), block.split('\n')[1]);
    assert.ok(!block.includes('undefined'), '不能把 undefined 拼进标题');
  }
  assert.ok(renderUpdateBlock(-5, '09:05', 's').includes('· 0%（09:05）'));
  assert.ok(renderUpdateBlock(250, '09:05', 's').includes('· 100%（09:05）'));
  assert.ok(renderUpdateBlock(70.6, '09:05', 's').includes('· 71%（09:05）'));
});

test('一份文件里两个会话：两段并存，更新块按 id 区分', () => {
  const body =
    renderFileHeader('2026-11-18') +
    renderSessionSection('2026-11-18', 'session-aaaa1111', '09:12') +
    renderSessionSection('2026-11-18', 'session-bbbb2222', '09:15') +
    renderUpdateBlock(70, '10:30', 'session-aaaa1111');
  // 两个会话的段都在，互不覆盖
  assert.ok(body.includes('## 会话 aaaa1111 · 09:12'));
  assert.ok(body.includes('## 会话 bbbb2222 · 09:15'));
  // 更新块带会话 id，能看出是哪一场的进展
  assert.ok(body.includes('## 更新 · aaaa1111 · 70%（10:30）'));
  // 只有一份文件头
  assert.equal(body.split('# 交接 · 2026-11-18').length - 1, 1);
});

test('交接目录：设置里填了就用它，不再锁存', () => {
  const r = resolveHandoverDir({ handoverDir: 'D:\\out\\handover', latched: 'C:\\old', workspace: 'G:\\ws' });
  assert.equal(r.dir, 'D:\\out\\handover');
});

test('交接目录：留空且没锁存时，用工作区下的 report-cache 并锁下来', () => {
  const r = resolveHandoverDir({ handoverDir: '', latched: '', workspace: 'G:\\yanyan-workspace' });
  assert.equal(r.dir, 'G:\\yanyan-workspace\\report-cache');
  assert.equal(r.latch, r.dir);
});

test('交接目录：已锁存就直接用，不被后面的会话带跑', () => {
  const r = resolveHandoverDir({ handoverDir: '', latched: 'G:\\first\\report-cache', workspace: 'D:\\second' });
  assert.equal(r.dir, 'G:\\first\\report-cache');
});

test('交接目录：拿不到工作区就退回兜底目录', () => {
  const r = resolveHandoverDir({ handoverDir: '', latched: '', workspace: '', fallback: 'C:\\fallback' });
  assert.equal(r.dir, 'C:\\fallback');
});


test('取某会话的段：从它的标题切到下一个二级标题', () => {
  const body =
    renderFileHeader('2026-11-18') +
    renderSessionSection('2026-11-18', 'session-aaaa1111', '09:12') +
    renderSessionSection('2026-11-18', 'session-bbbb2222', '09:15') +
    renderUpdateBlock(70, '10:30', 'session-aaaa1111');

  const a = sessionSectionText(body, 'session-aaaa1111');
  assert.ok(a.includes('## 会话 aaaa1111 · 09:12'), '应切到本会话的段');
  assert.ok(!a.includes('## 会话 bbbb2222'), '不能把别的会话的段算进来');
  // 更新块是追加在整份文件末尾的，不属于任何一段——切到这里就停，正好说明边界对
  assert.ok(!a.includes('## 更新 · aaaa1111'), '更新块不该被算进本会话的段');

  const b = sessionSectionText(body, 'session-cccc3333');
  assert.equal(b, null, '没有这一场就返回 null');

  assert.equal(sessionSectionText('', 'session-aaaa1111'), null);
});

test('本会话段里的占位符：能判出「还没填」', () => {
  const fresh = renderFileHeader('2026-11-18') + renderSessionSection('2026-11-18', 'session-aaaa1111', '09:12');
  const section = sessionSectionText(fresh, 'session-aaaa1111');
  assert.ok(section.includes('（3–5 条，一句话一条）'), '空模板应含占位符');
});

console.log(`PASS ${passed}`);
