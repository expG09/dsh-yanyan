/**
 * M5 · 技能开关纯文本逻辑测试（普通 node）。
 * 不碰真实 ~/.dsh/skills，不写任何文件——只测 lib/skill-toggle.js 的 frontmatter 解析/单行改写。
 * 跑法：node test/skill-toggle.test.mjs
 */
import assert from 'node:assert/strict';
import {
  isSkillModelInvocable,
  readSkillToggleState,
  setSkillEnabled,
} from '../lib/skill-toggle.js';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const base = [
  '---',
  'name: demo-skill',
  'description: 演示 description',
  '---',
  '',
  '# Demo',
  '',
  '正文第一行',
  'disable-model-invocation: true',
  '',
].join('\n');

await test('S1. 没有该键 → 模型可用（enabled=true, toggleAvailable=true）', () => {
  const state = readSkillToggleState('---\nname: a\ndescription: b\n---\nbody\n');
  assert.deepEqual(state, { enabled: true, toggleAvailable: true, valid: true });
  assert.equal(isSkillModelInvocable('---\nname: a\ndescription: b\n---\nbody\n'), true);
});

await test('S2. 停用写入：只在闭合 --- 前插一行；正文里的同名行不算', () => {
  const before = '---\nname: demo-skill\ndescription: 演示\n---\n\n# Demo\n\n' + base + '\n尾部\n';
  const off = setSkillEnabled(before, false);
  const linesBefore = before.split('\n');
  const linesAfter = off.split('\n');
  assert.equal(linesAfter.length, linesBefore.length + 1, '只多一行');
  const at = linesBefore.indexOf('---', 1);
  const inserted = linesAfter[at];
  assert.equal(inserted, 'disable-model-invocation: true');
  // 去掉插入行后与原文逐字节相等（正文里的 'disable-model-invocation: true' 没被碰）
  linesAfter.splice(at, 1);
  assert.equal(linesAfter.join('\n'), before);
  assert.equal(readSkillToggleState(off).enabled, false);
  assert.equal(readSkillToggleState(off).toggleAvailable, true);
  assert.equal(readSkillToggleState(off).valid, true);
});

await test('S3. 已有该键 → 只换这一行的值，其余字节不变；停用↔启用↔再次启用可逆、幂等', () => {
  const off = setSkillEnabled(base, false);
  const lines = off.split('\n');
  assert.deepEqual(lines.filter((line) => line.startsWith('disable-model-invocation')), [
    'disable-model-invocation: true',
    'disable-model-invocation: true', // 正文里那一行原样保留
  ]);
  assert.ok(off.includes('---\n\n# Demo\n\n正文第一行\ndisable-model-invocation: true\n'), '正文里的同名行保留');
  assert.equal(readSkillToggleState(off).enabled, false);

  const on = setSkillEnabled(off, true);
  assert.equal(on.split('\n').filter((line) => line.startsWith('disable-model-invocation'))[0],
    'disable-model-invocation: false');
  assert.ok(on.includes('正文第一行\ndisable-model-invocation: true\n'), '正文里的同名行不动');
  assert.equal(readSkillToggleState(on).enabled, true);
  assert.equal(readSkillToggleState(on).valid, true);
  // 再把 false 改成 true：只有 body 后面那一行从 false 变成 true
  const offAgain = setSkillEnabled(on, false);
  assert.equal(offAgain, off, '来回切应回到同一文本');
  assert.equal(setSkillEnabled(offAgain, false), offAgain, '设成同一值幂等');
});

await test('S4. 布尔值口径对齐 DSH：true/yes/on/1、false/no/off/0、带引号、行尾注释、1.0', () => {
  const mk = (value) => `---\nname: x\ndescription: d\ndisable-model-invocation: ${value}\n---\n`;
  for (const value of ['true', 'TRUE', 'True', 'yes', 'Yes', 'on', 'ON', '1', '1.0', '"true"', "'yes'", '"on"', 'true # 停用', '"1"']) {
    const s = readSkillToggleState(mk(value));
    assert.equal(s.enabled, false, `应判停用: ${value}`);
    assert.equal(s.valid, true, `应合法: ${value}`);
  }
  for (const value of ['false', 'FALSE', 'no', 'off', '0', '0.0', '"false"', "'no'", 'false # 关掉', '"0"']) {
    const s = readSkillToggleState(mk(value));
    assert.equal(s.enabled, true, `应判启用: ${value}`);
    assert.equal(s.valid, true, `应合法: ${value}`);
  }
  for (const value of ['maybe', '', '2', '1.5', '"1.5"', 'null', '[]', '{}', 'truee']) {
    const s = readSkillToggleState(mk(value));
    assert.equal(s.enabled, false, `非法值 DSH 会整条忽略 → 不可当启用: ${value}`);
    assert.equal(s.valid, false, `应判非法: ${value}`);
    assert.equal(s.toggleAvailable, true, `非法值也还能切回合法: ${value}`);
  }
});

await test('S5. user-invocable: false 不影响 enabled（enabled 只跟模型调用口径走）', () => {
  const text = '---\nname: x\ndescription: d\nuser-invocable: false\ndisable-model-invocation: true\n---\nbody\n';
  const s = readSkillToggleState(text);
  assert.equal(s.enabled, false);
  const on = setSkillEnabled(text, true);
  assert.equal(readSkillToggleState(on).enabled, true);
  assert.ok(on.includes('user-invocable: false\n'), '其它键原样保留');
});

await test('S6. CRLF 保留：替换/插入都只用 CRLF，别把整份文件改成 LF', () => {
  const crlf = '---\r\nname: x\r\ndescription: d\r\n---\r\n\r\nbody\r\n';
  const off = setSkillEnabled(crlf, false);
  assert.ok(off.includes('---\r\nname: x\r\ndescription: d\r\ndisable-model-invocation: true\r\n---\r\n\r\nbody\r\n'));
  assert.equal(off.replace(/\r\n/g, '').includes('\n'), false, '不应出现孤立的 LF');
  const on = setSkillEnabled(off, true);
  assert.ok(on.includes('disable-model-invocation: false\r\n---\r\n'));
  assert.equal(on.replace(/\r\n/g, '').includes('\n'), false);
  assert.equal(on.split('\n').length, crlf.split('\n').length + 1, '只在原位置换值，不再多一行');
});

await test('S7. 已有键带注释/前导空白/重复行也原样收敛成一行新值', () => {
  const commented = '---\nname: x\ndescription: d\ndisable-model-invocation :  yes # 停用\n---\n';
  const off = setSkillEnabled(commented, false);
  assert.equal(off, '---\nname: x\ndescription: d\ndisable-model-invocation: true\n---\n');
  const dup = '---\nname: x\ndescription: d\ndisable-model-invocation: true\ndisable-model-invocation: true\n---\n';
  const on = setSkillEnabled(dup, true);
  assert.equal((on.match(/disable-model-invocation/g) || []).length, 2);
  assert.equal(on.includes('false'), true);
  assert.equal(on.includes(': true'), false);
  // 重复键本身是非法 YAML（DSH 会忽略该技能）；这里只保证两行一起换掉、不留下旧值。
});

await test('S8. 没有完整 frontmatter → toggleAvailable=false，写入抛错（不擅自造 frontmatter）', () => {
  for (const text of [
    '# 没 frontmatter\n',
    '---\nname: x\n', // 没有闭合 ---
    '\n---\nname: x\n---\n', // 首行不是 ---
    '', // 空文本
  ]) {
    const s = readSkillToggleState(text);
    assert.equal(s.toggleAvailable, false, JSON.stringify(text));
    assert.equal(s.enabled, false);
    assert.equal(s.valid, false);
    assert.equal(typeof s.problem, 'string');
    assert.throws(() => setSkillEnabled(text, true), /frontmatter/);
  }
});

await test('S9. 空 frontmatter、缩进键、正文里的同名键：边界处理', () => {
  // 闭合行在文件末尾、后面没有换行：DSH 的 findClosingFrontmatter 也认（bodyStart=EOF）
  assert.equal(readSkillToggleState('---\nname: x\n---').toggleAvailable, true);
  assert.equal(setSkillEnabled('---\nname: x\n---', false), '---\nname: x\ndisable-model-invocation: true\n---');
  const empty = '---\n---\nbody\n';
  assert.equal(readSkillToggleState(empty).enabled, true);
  const off = setSkillEnabled(empty, false);
  assert.equal(off, '---\ndisable-model-invocation: true\n---\nbody\n');
  assert.equal(readSkillToggleState(off).enabled, false);
  const nested = '---\nname: x\ndescription: d\nmetadata:\n  disable-model-invocation: true\n---\nbody\n';
  assert.equal(readSkillToggleState(nested).enabled, true, '缩进的嵌套键不算顶层开关');
  const added = setSkillEnabled(nested, false);
  assert.ok(added.includes('  disable-model-invocation: true\n') && added.endsWith('disable-model-invocation: true\n---\nbody\n'));
  assert.equal(readSkillToggleState(added).enabled, false);
  const bodyOnly = '---\nname: x\ndescription: d\n---\ndisable-model-invocation: true\n';
  assert.equal(readSkillToggleState(bodyOnly).enabled, true, '正文里的行不算');
  assert.equal(readSkillToggleState(setSkillEnabled(bodyOnly, false)).enabled, false);
});

await test('S10. enabled 入参不是布尔 → TypeError（服务端另有 400 校验）', () => {
  assert.throws(() => setSkillEnabled('---\nname: x\n---\n', 'false'), /布尔/);
  assert.throws(() => setSkillEnabled('---\nname: x\n---\n', 1), /布尔/);
});

await test('S11. 无末尾换行的文件：只在 frontmatter 闭合行前加一行，尾部字节不动', () => {
  const text = '---\nname: x\ndescription: d\n---\nbody-tail-no-newline';
  const off = setSkillEnabled(text, false);
  assert.equal(off, '---\nname: x\ndescription: d\ndisable-model-invocation: true\n---\nbody-tail-no-newline');
  assert.ok(off.endsWith('body-tail-no-newline'));
});

console.log(`PASS ${passed}`);
