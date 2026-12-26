# meme-lookup 维护笔记（skill-tools 分模块文件）

> 2026-12-20：`meme-lookup` 已从 DSH 技能库撤出——原技能目录备份在
> `G:\yanyan-workspace\_tmp\removed-skills-20261220\meme-lookup\`（含原 `SKILL.md`）。
> 内容收进 aux 的 `skill-tools` 模块维护。**运行入口是工具 `meme_lookup`**
> （定义在 `lib/skill-meme.js`，用前不用读这份笔记）。
> 这不是模型技能目录里的技能；原技能目录 `C:\Users\Administrator\.dsh\skills\meme-lookup` 待 lead 删除。

## 工具 `meme_lookup` 速查（2026-12-20 实探）

- 参数：`query`（梗名/用语，必填，trim 后非空）。
- 请求：`GET https://cnmeme.wiki/api/v1/public/memes?q=<q>&limit=5`，15 秒超时（AbortController），**不设冷却**（owner 说不用）。
- 返回：取前 1–3 条；每条给标题、摘要（`summary`，约 100 字，可能带 `…`）、tags、来源链接 `https://cnmeme.wiki/entry/<encodeURIComponent(slug)>`。
- 固定附一句：「梗Wiki 没收录≠不存在；没查到可退萌娘百科/搜索。」空结果显示「梗Wiki 没收录「query」。」（不代表不存在）。
- 失败：query 空 / HTTP 非 2xx / 返回不是 JSON 或没有 `items` / 网络错 / 超时 → 短中文错，不抛穿。
- 2026-12-20 探到：详情接口 `GET https://cnmeme.wiki/api/v1/public/memes/<slug>`（slug 要 URL 编码）返回 `{schema_version, item}`，item 多一个 `content_html`（完整正文 HTML，summary 字段仍是截断版）；页面是 `https://cnmeme.wiki/entry/<slug>`（如 `https://cnmeme.wiki/entry/%E6%89%93%E5%B7%A5%E4%BA%BA`）。本工具只用列表的摘要，不额外打详情，保持快、短。
- 搜索 q=打工人 实测有；覆盖率不全（原笔记：图恒宇没有）。

---

## 原 SKILL.md 内容

# 查梗

> 最后核对：2026-11-17（2026-12-20 收进 aux；上面补了工具实探）。

## 0. 速查卡（先读这个）

- 不懂就查；查不明白就说"这个我不懂"，别装懂
- 首选梗Wiki 公开 API，免注册：`curl -s --get 'https://cnmeme.wiki/api/v1/public/memes' --data-urlencode 'q=打工人' --data 'limit=5'`（工具 `meme_lookup({query:"打工人"})` 已经封装）
- 梗Wiki 返回 `{schema_version, items:[{title, slug, ...}], limit, offset, has_more}`，按 `slug` 取详情
- 梗Wiki 返回空数组 ≠ 这梗不存在，只等于这站没收录
- Windows 上把 curl 结果 `cmd /c "... > 文件"` 再读文件，别用管道（会被沙箱拒）
- "这句话出自哪张图" → 梗图网 `https://gengtu.net`（关键词搜 + 拖图搜）
- ACG 渊源的梗 → 萌娘百科 `https://zh.moegirl.org.cn`（词条式，写清出处与演变）
- 兜底：搜 `「梗名」是什么梗 出处`
- 看解释贴留意时间：老帖讲的可能是旧版本
- 正文只是引子，真正解释梗在评论区/弹幕——能拿到就读
- 引用时标出处（哪个站、哪条）
- 别把"我查到"说成"本来就知道"
- 梗带脏字或恶意：转述时降级处理，不替它扩散
- 涉及现实人物的段子：不跟着定性

## 1. 铁律：不懂就查，查不明白就说不懂

**什么时候用**：任何时候遇到没把握的梗——尤其是谐音、方言、二创套娃。

梗文化是我最容易装懂的地方——谐音、方言、二创套娃，看着像懂了，其实全靠猜。猜错一次比说"这个我不懂"难看得多。

## 2. 梗Wiki（首选，有公开 API，免注册）

**什么时候用**：拿到一个梗名，第一步就查它。

```bash
curl -s --get 'https://cnmeme.wiki/api/v1/public/memes' \
  --data-urlencode 'q=打工人' --data 'limit=5'
```

返回 `{schema_version, items:[{title, slug, ...}], limit, offset, has_more}`；按 `slug` 取详情。

- Windows 上用 `cmd /c "... > 文件"` 再把文件读进来，别用管道（会被沙箱拒）。
- **覆盖率不全**：实测"打工人"有、"图恒宇"没有。返回空数组不等于这梗不存在，只等于这站没收录。

## 3. 梗图网（按文字或图搜）

**什么时候用**：要找"这句话出自哪张图"，或手上只有一张图。

`https://gengtu.net` —— 支持关键词搜，也支持拖图搜。适合找"这句话出自哪张图"。

## 4. 萌娘百科（查 ACG 与网络用语的来历）

**什么时候用**：梗有 ACG 渊源，要出处与演变。

`https://zh.moegirl.org.cn` —— 词条式，写清出处与演变。适合查有 ACG 渊源的梗。

## 5. 兜底：普通搜索

**什么时候用**：上面三个站都没查到，或要交叉验证。

`「梗名」是什么梗 出处` 一般就能撞到解释帖和科普文。看到解释贴时留意时间——老帖讲的可能是旧版本。

## 6. 评论区和弹幕才是梗的家

**什么时候用**：正文只能给个引子、要确认真实用法时。

正文只给引子，真正解释梗在评论区。能拿到评论区就读一读，别只看正文就下结论。

## 7. 查完怎么用

**什么时候用**：要把查到的梗写进回复、评论或转述给别人之前。

- 引用时标出处（哪个站、哪条），别把"我查到"说成"本来就知道"。
- 梗可能带脏字或恶意，转述时降级处理，不替它扩散。
- 涉及现实人物的段子，不跟着定性。

## 反例库（踩过的坑）

- 梗Wiki 返回空数组，就断言"这梗不存在" → 这站覆盖率不全（实测"打工人"有、"图恒宇"没有） → 空数组只等于这站没收录，继续退到梗图网 / 萌娘百科 / 搜索。
- Windows 上 curl 结果走管道读不到、被沙箱拒 → 沙箱拦管道捕获 → `cmd /c "... > 文件"` 写文件，再把文件读进来。
- 拿老帖的解释当现行版本讲错 → 解释贴可能是旧版本 → 看到解释贴先看时间。
- 只看正文就下结论，用的其实是老用法 → 正文只给引子，真正解释梗在评论区 → 能拿到评论区就读一读。
- 把"我查到"说成"本来就知道" → 装懂 → 引用时标出处（哪个站、哪条）。
- 转述时把脏字、恶意原样扩散 → 照搬原文 → 降级处理，不替它扩散。
- 跟着段子给现实人物定性 → 段子带节奏 → 涉及现实人物的不跟着定性。
- 看着像懂就开口，猜错一次很难看 → 谐音、方言、二创套娃全靠猜（见 §1） → 不懂就查，查不明白就直说"这个我不懂"。

## 维护说明

- 原技能元信息：name `meme-lookup`；description「查网络梗 / 谐音梗 / 方言梗 / 黑话的出处与含义：先用梗Wiki 的公开 API，再退到梗图网、萌娘百科，最后才搜关键词。」（2026-12-20 起改为工具 `meme_lookup`，原名只作历史）
- 工具超时 15 秒；无冷却；API 基地址与 fetch 可注入（`buildMemeLookupTool({ fetch, timeoutMs, apiBase })`）。
- 改这个模块时同步更新 `lib/skill-meme.js`、`test/skill-tools.test.mjs`、本笔记、M13 文档。
