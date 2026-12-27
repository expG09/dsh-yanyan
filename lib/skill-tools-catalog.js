/**
 * M14 附带工具管理页的只读目录（纯 ESM，不 import 任何 @deepseek-ai 包）。
 *
 * v3 拆包后：目录不再写死工具，也不 import 任何工具实现；内容全部来自
 * `yanyanCore.registerTool(descriptor)` 登记的扩展工具（见 lib/tool-registry.js）。
 *
 * - `listSkillTools(settings, { moduleEnabled, registry })` → `/api/aux/skill-tools` 的 tools 数组：
 *   `{ id, name, desc, intro, introEn, displayName, displayNameEn, params, paramsEn, enabled, active, docPath }`。
 *   - `desc` 取登记时的 description；没给就调 build() 取工具定义的 description（单一来源）；
 *   - `displayName` / `params` 是给设置页用的中英标题与参数摘要（中文 / 英文两套）；
 *   - `enabled` 是单工具开关（settings.skillToolsEnabled[id]）；`active` 还要看总模块开没开；
 *   - **列表不带文档全文**，只给相对路径 `docPath`；全文按需走 `readSkillToolDoc(registry, id)`。
 * - `readSkillToolDoc(registry, id)` 调登记项的 readDoc() 读维护文档全文；未知 id 返回 null；
 *   读失败返回 `{ error }`，不抛。
 */

/** 取 descriptor 里 {zh,en} 形状字段的中/英文案；给字符串也认（两边同用）。 */
function textOf(field) {
  if (typeof field === 'string') return { zh: field, en: field };
  if (field !== null && typeof field === 'object') {
    return {
      zh: typeof field.zh === 'string' ? field.zh : '',
      en: typeof field.en === 'string' ? field.en : (typeof field.zh === 'string' ? field.zh : ''),
    };
  }
  return { zh: '', en: '' };
}

/** 工具短描述：登记时给了就用；没给就现建一次定义取 description（不执行）。 */
function descOf(descriptor) {
  if (typeof descriptor.description === 'string' && descriptor.description !== '') return descriptor.description;
  try {
    const def = descriptor.build();
    return typeof def?.description === 'string' ? def.description : '';
  } catch {
    return '';
  }
}

/** id → 目录项（原始登记内容）；不认识返回 null。 */
export function skillToolById(registry, id) {
  if (!registry || typeof registry.get !== 'function' || typeof id !== 'string') return null;
  return registry.get(id);
}

/**
 * 列表用的工具快照：enabled = 单工具开关；active = 总模块也开着且单工具开着。
 * 不带文档全文。
 */
export function listSkillTools(settings, { moduleEnabled = true, registry = null } = {}) {
  const descriptors = registry && typeof registry.list === 'function' ? registry.list() : [];
  return descriptors.map((tool) => {
    const id = tool.id;
    const enabled = settings?.skillToolsEnabled?.[id] !== false;
    const intro = textOf(tool.intro);
    const title = textOf(tool.title);
    const params = textOf(tool.params);
    return {
      id,
      name: id,
      desc: descOf(tool),
      intro: intro.zh,
      introEn: intro.en,
      displayName: title.zh || id,
      displayNameEn: title.en || title.zh || id,
      params: params.zh,
      paramsEn: params.en || params.zh,
      enabled,
      active: moduleEnabled === true && enabled,
      docPath: typeof tool.docPath === 'string' ? tool.docPath : '',
    };
  });
}

/**
 * 按 id 读维护文档全文（只读）；id 必须已登记。返回
 * `{ id, docPath, text }`；读失败 `{ id, docPath, error }`；未知 id → null。
 */
export function readSkillToolDoc(registry, id) {
  const tool = skillToolById(registry, id);
  if (!tool) return null;
  const docPath = typeof tool.docPath === 'string' ? tool.docPath : '';
  if (typeof tool.readDoc !== 'function') {
    return { id: tool.id, docPath, error: '该工具没有提供维护文档' };
  }
  try {
    const text = tool.readDoc();
    if (typeof text !== 'string') throw new Error('readDoc() 没有返回字符串');
    return { id: tool.id, docPath, text };
  } catch (err) {
    return { id: tool.id, docPath, error: String(err?.message ?? err) };
  }
}
