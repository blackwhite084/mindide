// 模板组件对自己子树的写操作：权限来自模板清单，范围限于组件的子孙节点（组件本身的标签走 node:update）
import type { BoardStore } from "./store.ts";
import { findTemplate } from "./skills.ts";
import type { BoardNode, WidgetPermission, WidgetWrite } from "./types.ts";

const TITLE_MAX = 200;
const SUMMARY_MAX = 500;
const MD_MAX = 20_000;
const TAGS_MAX = 20;

function text(v: unknown, max: number, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new Error(`${field} 必须是字符串`);
  if (v.length > max) throw new Error(`${field} 太长（上限 ${max} 字）`);
  return v;
}

function tags(v: unknown, field: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > TAGS_MAX || v.some((t) => typeof t !== "string")) throw new Error(`${field} 必须是字符串数组`);
  return v;
}

/** 执行一次写操作；创建节点时返回新节点 id。不允许或参数不对时抛出说明（会回给组件） */
export function applyWidgetWrite(store: BoardStore, widgetId: string, w: WidgetWrite): string | undefined {
  const widget = store.get(widgetId);
  const ref = widget?.kind === "widget" ? widget.widget?.ref : undefined;
  if (!widget || !ref) throw new Error("只有模板组件可以修改其他节点");
  const t = findTemplate(ref);
  if (!t) throw new Error(`找不到组件模板 ${ref}`);
  const need = (p: WidgetPermission) => {
    if (!t.permissions.includes(p)) throw new Error(`模板 ${ref} 没有声明 ${p} 权限`);
  };
  const inside = (id: unknown): BoardNode => {
    const n = typeof id === "string" ? store.get(id) : undefined;
    if (!n || !store.isDescendant(n.id, widget.id)) throw new Error(`节点 ${String(id)} 不在组件的子树里`);
    return n;
  };

  switch (w?.op) {
    case "update": {
      const n = inside(w.target);
      const patch = stripUndefined({
        title: text(w.title, TITLE_MAX, "title"),
        summary: text(w.summary, SUMMARY_MAX, "summary"),
        md: text(w.md, MD_MAX, "md"),
      });
      const add = tags(w.addTags, "addTags");
      const remove = tags(w.removeTags, "removeTags");
      if (Object.keys(patch).length) need("edit");
      if (add?.length || remove?.length) need("tags");
      if (Object.keys(patch).length) store.updateNode(n.id, patch);
      if (add?.length || remove?.length) store.addRemoveTags(n.id, add, remove);
      return;
    }
    case "create": {
      need("create");
      const parentId = w.parentId === undefined ? widget.id : inside(w.parentId).id;
      const node = store.createNode({
        parentId,
        title: text(w.title, TITLE_MAX, "title") ?? "",
        summary: text(w.summary, SUMMARY_MAX, "summary") ?? "",
        md: text(w.md, MD_MAX, "md") ?? "",
        tags: tags(w.tags, "tags"),
      });
      return node.id;
    }
    case "delete":
      // 组件里删掉一个任务，它的子任务也一起删（白板上手动删除则是把子节点挂回上一层）
      need("delete");
      store.deleteSubtree(inside(w.target).id);
      return;
    default:
      throw new Error("未知的操作");
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
