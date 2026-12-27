# 扩展工具契约（v3）

从 3.0.0 起，`dsh-yanyan` 核心不再内置具体工具：不 import 工具实现、不写死工具 id。
工具由独立的扩展包实现并登记（扩展包可以自己的仓库 / 自己的发布节奏，核心与本包互不依赖）。

## 核心提供的服务：`yanyanCore`

核心在 `apply` 里 `ctx.provide('yanyanCore', api)`，扩展里：

```js
export const name = 'dsh-yanyan-my-tool';
export const inject = ['yanyanCore'];   // 核心没装/没激活 → 扩展保持未激活，不报错

export function apply(ctx) {
  const yanyan = ctx.yanyanCore;
  ctx.effect(() => yanyan.registerTool({ /* descriptor，见下 */ }));
}
```

| 成员 | 说明 |
|---|---|
| `apiVersion` | 现在是 `1` |
| `diag(msg)` | 写核心诊断日志 |
| `getSettings()` | 当前生效的设置（缺省值已规整） |
| `registerTool(descriptor)` | 登记一件工具，返回幂等的撤销函数；id 重复 / 形状不对直接抛 |

`ctx.effect(() => yanyan.registerTool(desc))`：扩展卸载 / 重载时登记自动撤销；核心会在下一次 pre-step 的 `sync()`
把已挂到宿主 `ctx.tools` 的那件工具注销。扩展不需要自己碰 `ctx.tools`，也不需要读设置文件。

## descriptor 字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 必填。工具名（也是 DSH 的 tool name）：`^[a-z][a-z0-9_]{0,63}$`，全局唯一 |
| `build` | `() => ToolDefinition` | 必填。返回标准 DSH 工具定义 `{ name, description, parameters, output, execute }`；`name` 必须等于 `id`，否则挂载时抛错（不影响其他已挂工具）。挂载层会包上两层开关检查 |
| `title` | `{ zh, en }` | 设置页「工具」tab 的卡片标题 |
| `params` | `{ zh, en }` | 设置页卡片的参数摘要 |
| `intro` | `{ zh, en }` | 设置页卡片的短介绍（干什么 / 什么时候用 / 注意点） |
| `docPath` | string | 相对扩展根目录的维护文档路径，仅用于显示 |
| `readDoc` | `() => string` | 「查看文档」时读全文；不提供 = 该卡没有文档 |
| `description` | string | 可选。目录的 `desc`（短描述）；不提供时目录会调用一次 `build()` 取 `definition.description`（只建定义，不执行） |

`en` 的 `title` / `params` 缺省时回落 `zh`；`introEn` 缺省回落 `zh`。

## 挂载与开关

- **总闸** `modules['skill-tools']`（默认 true）：关掉 → 已挂的工具不注销，但 `execute` 抛「模块已关闭：skill-tools」；
  未挂的 `sync()` 直接返回 false 不挂。打开后下一次 pre-step 的 `sync()` 补挂。
- **单工具开关** `settings.skillToolsEnabled[id]`（缺省 = 开，只有显式 `false` 才算关）：登记时关着 → 先不挂；
  打开后下一次 `sync()` 补挂。已挂上后才关的 → `execute` 抛「工具已关闭：<id>」；重新打开恢复。
- **懒挂载**：`tools` 服务可能晚到——启动时 `mount()` 试一次，拿不到就等第一次 pre-step 的 `ensureLazyMounts()` 再试。
  扩展登记得比核心晚也同理：下一次 pre-step 的 `sync()` 会把它挂上。
- `skillToolsEnabled` 在设置文件里是任意键的 `{ [id]: boolean }` 表（只保留真正的布尔值，非布尔项丢掉 = 缺省开）。
- 设置页「工具」tab 保存：`POST /api/aux/settings` 带 `{ skillToolsEnabled: {...整表} }`。

## HTTP（设置页用）

- `GET /api/aux/skill-tools` → `{ ok, moduleEnabled, tools: [{ id, name, desc, intro, introEn, displayName, displayNameEn, params, paramsEn, enabled, active, docPath }] }`。
  列表**不含**文档全文；总模块关时 `{ ok:false, disabled:true, moduleEnabled:false, error }`，但列表仍给出、`active` 全 false。
- `GET /api/aux/skill-tools/<id>/doc` → `{ ok, id, path, text }`（调登记项的 `readDoc()`）；未知 id 404。
  文档只读、与总模块开关无关。

## 核心侧实现位置

| 文件 | 作用 |
|---|---|
| `lib/tool-registry.js` | 登记表：校验、`list()` / `get()` / `ids()`、撤销 |
| `lib/skill-tools-mount.js` | 挂载层：注册到宿主 `tools` 服务、包两层开关、`sync()` 补挂 / 撤销后注销 |
| `lib/skill-tools-catalog.js` | 设置页目录：从登记表取标题/参数/介绍/desc；`readSkillToolDoc(registry, id)` 调 `readDoc()` |
| `lib/core-api.js` | `/api/aux/skill-tools` 与 `/doc` 路由 |
| `index.js` | 建 `createToolRegistry()`、`ctx.provide('yanyanCore', …)`、把 registry 交给 mounter 与 api |

## 安装一个扩展包

扩展是一个 DSH bundle：`package.json` 里 `dsh.bundle.patch` → `cordis.patch.yml`，插入一行
`id: <你的行 id>`、`name: '<包名>'`；入口 `index.js` 导出 `inject` 与 `apply`。
用插件管理器的「添加本地目录」或 `plugin_manager` 的 `install_bundle`（指向包目录的绝对路径）安装。
不装核心只装扩展 → 扩展保持未激活。
