// 修改记录的显示名称（前后端共用）

const FIELD_NAMES: Record<string, string> = {
  kind: "类型",
  title: "标题",
  summary: "摘要",
  md: "正文",
  parentId: "父节点",
  groupId: "分组",
  scope: "所在白板",
  subboard: "子白板",
  locked: "锁定",
  side: "位置",
  ordered: "有序",
  seq: "次序",
  tags: "标签",
  due: "日期",
  ref: "模板",
  props: "参数",
  source: "起点",
  target: "终点",
  dir: "方向",
  label: "关系文字",
  reverseLabel: "反向文字",
};
export const fieldName = (k: string) => FIELD_NAMES[k] ?? k;

export const OP_NAMES = { create: "新建", update: "修改", delete: "删除" } as const;
export const ENTITY_NAMES = { node: "", edge: "关系线", group: "分组" } as const;

/** 按文字对比显示的字段（标题、正文……），其余字段显示「旧值 → 新值」 */
export const TEXT_FIELDS = new Set(["title", "summary", "md", "label", "reverseLabel"]);
/** 值是节点 id 的字段：显示成节点标题 */
export const NODE_FIELDS = new Set(["parentId", "scope", "source", "target"]);
