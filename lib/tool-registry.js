/**
 * 扩展工具注册表（v3 拆包）：核心包不认识任何具体工具（不再 import 任何 skill-* 工具实现）。
 * 别的插件包在自己的 apply 里，借核心提供的服务 `yanyanCore` 调 registerTool(descriptor)
 * 把它们自己实现的操作型工具登记进来；核心的 skill-tools 挂载层按登记表懒挂载，
 * 并照旧用 `modules['skill-tools']`（总闸）+ `settings.skillToolsEnabled[id]`（单工具）管开关。
 *
 * descriptor 的字段（全部由扩展给，核心只做形状校验）：
 *   - id         工具名（也是 DSH 的工具名；小写字母开头，字母数字下划线）
 *   - build      () => DSH ToolDefinition（必需；调用时现建，跟拆包前 builder 一样）
 *   - title      { zh, en }  设置页「工具」tab 的标题
 *   - params     { zh, en }  设置页参数摘要
 *   - intro      { zh, en }  设置页短介绍
 *   - docPath    string      维护文档相对扩展根目录的路径（只用来显示）
 *   - readDoc    () => string 点「查看文档」时读全文（缺省 = 没有文档）
 *   - description 可选；缺省时目录会调 build() 取它的 description
 *
 * registerTool 返回 disposer：扩展在自己的 ctx.effect 里登记
 *   ctx.effect(() => yanyanCore.registerTool(descriptor))
 * 这样扩展卸载/重载时登记自动撤销；核心挂载层下一次 sync 会把相应工具从宿主注销。
 */
export function createToolRegistry() {
  /** @type {Map<string, object>} */
  const entries = new Map();

  function register(descriptor) {
    if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
      throw new TypeError('registerTool: 需要一个工具描述对象');
    }
    const id = descriptor.id;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(id)) {
      throw new TypeError(`registerTool: 非法工具 id ${JSON.stringify(id)}（应是小写字母开头的字母数字下划线）`);
    }
    if (typeof descriptor.build !== 'function') {
      throw new TypeError(`registerTool(${id}): 缺少 build()`);
    }
    if (entries.has(id)) {
      throw new Error(`registerTool: 工具 id 已注册：${id}`);
    }
    const record = Object.freeze({ ...descriptor, id });
    entries.set(id, record);
    return () => {
      if (entries.get(id) === record) entries.delete(id);
    };
  }

  return {
    register,
    /** 登记表快照（登记顺序）。 */
    list() {
      return [...entries.values()];
    },
    get(id) {
      return entries.get(id) ?? null;
    },
    ids() {
      return [...entries.keys()];
    },
  };
}
