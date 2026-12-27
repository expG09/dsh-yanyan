# dsh-yanyan

DeepSeek Harness 插件：把一组分四区的条目按各自的时机注入会话，或留给工具按需读取。

## 四区

| 区 | 什么时候注入 | 放什么 |
|---|---|---|
| **A · 每轮** | 每个 turn 的 step 1 | 每轮都要生效的短条文 |
| **B · 固定** | 开场 / 折叠后各一次；上下文占比到线时一次 | 场景性长条文 |
| **C · 隔几轮** | 每 X 轮（`turn % everyX === 0`） | 定时提醒 |
| **D · 按需** | 不自动注入，只由工具按需查 | 按需才用到的内容 |

「核心」是条目上的 `core: true` 标记，跟区是两个维度：任何区都能标，注入时条目头写成【编号·核心】。

## 怎么选条目

一条条目要过三道筛选才可能被注入：

1. `enabled !== false`；
2. `scope` 命中当前会话：`all: true` 为全部会话；否则 `sessions` 里必须含有当前会话 id（完全相等）；
3. 该区的注入开关开着：`coreInjectA`（A）、`coreBStart` / `coreBWatermark`（B 的两路）、`coreInjectC`（C）。D 区没有自动注入，也没有开关。

## 注入的形态

注入挂在 `agent/pre-step`，**只有 `step === 1`** 才做。

每个区发一条 user 消息：`source.kind = 'core'`、`form = 'snapshot'`，`sections: [{ name: 'core-A' | 'core-B' | 'core-C', text }]`，每条消息带唯一 `id`。

text 整段包在 `<system-reminder>` 里，形如：

```
<system-reminder>
【功能区 · 每轮】
【A1】标题
正文
【A2·核心】标题
正文
</system-reminder>
```

区标题：A「【功能区 · 每轮】」、B「【功能区 · 固定】」、C「【功能区 · 隔几轮】」。条目按「区字母 → 编号数字」排序。

## A / B / C 各自怎么触发

### A · 每轮

每个 turn 的 step 1 注入全部命中的 A 条目（整段）。A 区 token 粗估 `Math.ceil(字符数 × 0.7)`；超过 `coreABudgetTokens`（默认 4096）只在段末多一行超预算提醒，**不截断、照常整段注入**。

### B · 固定（按周期 + 水位）

B 区按「周期」走：会话第一次 pre-step 是一个周期，之后每出现新的 `compaction/summary`（折叠）就开一个新周期。

- **开场 / 折叠后**：周期开始时，`remind.atStart !== false`（缺省算 true）的 B 条目注一次。
- **水位**：当前上下文占比 ≥ 该条目的 `remind.watermark`（0–100 的数字）时注一次。
- 一个周期里按水位最多注一次（`watermarkNotified` 记着已注过的 id），新周期清空重来；开场时如果水位已到线，也会记为已注，不重复。
- 每个会话的 B 区状态存三个字段：`baselineSeq`（已处理到的 `compaction/summary` seq）、`startAt`（上次开场注入的时间）、`watermarkNotified`。
- `coreBStart` 只关「开场 / 折叠后」这一路，`coreBWatermark` 只关水位那一路，互不影响。

### C · 隔几轮

`turn % everyX === 0` 时注入（turn 从 1 起；`remind.everyX` 是正整数，缺省 5）。

### D · 按需

不自动注入。只由工具（`core_search` / `core_read` 等）按需搜索、读取。

## 扩展工具（v3 起）

核心不再内置具体工具。单独的扩展包通过核心提供的 Cordis 服务 `yanyanCore` 登记自己的工具：

```js
export const inject = ['yanyanCore'];   // 没有核心就不激活

export function apply(ctx) {
  const yanyan = ctx.yanyanCore;        // { apiVersion, diag, getSettings, registerTool }
  ctx.effect(() => yanyan.registerTool({
    id: 'my_tool',
    build: () => ({ name: 'my_tool', description: '...', parameters: {}, output: { /* ... */ }, execute: async () => ({ ok: true }) }),
    title: { zh: '我的工具', en: 'My tool' },
    params: { zh: '...', en: '...' },
    intro: { zh: '...', en: '...' },
    docPath: 'docs/my_tool.md',
    readDoc: () => '...',
  }));
}
```

工具由 `modules['skill-tools']` 总闸和 `settings.skillToolsEnabled[id]` 单工具开关控制；设置页的「工具」tab 会列出已登记的扩展工具。
服务成员、descriptor 字段、挂载与开关语义、HTTP 接口见 [docs/EXTENSIONS.md](docs/EXTENSIONS.md)。

## 许可

Apache License 2.0，见 `LICENSE`。
