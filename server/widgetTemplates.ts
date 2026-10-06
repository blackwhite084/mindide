// 组件模板：技能目录下 widgets/<名字>.html + <名字>.json（清单）。模型只看清单，不看代码；节点上只记 ref 和 props
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Schema from "typebox/schema";
import { cleanState } from "./widget.ts";
import type { WidgetPermission, WidgetPreview } from "./types.ts";

export interface WidgetTemplate {
  /** 技能名/模板名，如 kanban/board */
  ref: string;
  title: string;
  description: string;
  /** props 的 JSON Schema（type: object） */
  props?: Record<string, unknown>;
  /** 允许组件修改自己子树的哪些方面 */
  permissions: WidgetPermission[];
  preview?: WidgetPreview;
  /** 插入时折叠子树：组件自己就是子节点的视图（例如看板），不用在树上再铺一遍 */
  fold: boolean;
  /** 展开时卡片的宽度（px）；没写时用默认宽度 */
  width?: number;
  code: string;
}

const PERMISSIONS: Record<WidgetPermission, string> = { tags: "改标签", edit: "改内容", create: "新建", delete: "删除" };

/** 读取一个技能目录下的组件模板；清单写错的跳过 */
export function readTemplates(skill: string, dir: string): WidgetTemplate[] {
  const wdir = join(dir, "widgets");
  if (!existsSync(wdir)) return [];
  const out: WidgetTemplate[] = [];
  for (const f of readdirSync(wdir).sort()) {
    if (!f.endsWith(".json")) continue;
    const name = f.slice(0, -5);
    const html = join(wdir, `${name}.html`);
    if (!/^[\w-]+$/.test(name) || !existsSync(html)) continue;
    try {
      const m = JSON.parse(readFileSync(join(wdir, f), "utf8"));
      out.push({
        ref: `${skill}/${name}`,
        title: String(m.title ?? name),
        description: String(m.description ?? ""),
        ...(m.props && typeof m.props === "object" ? { props: m.props } : {}),
        permissions: (Array.isArray(m.permissions) ? m.permissions : []).filter((p: string): p is WidgetPermission => p in PERMISSIONS),
        ...(m.preview && typeof m.preview === "object" ? { preview: m.preview } : {}),
        fold: m.fold === true,
        ...(typeof m.width === "number" ? { width: Math.max(320, Math.min(1600, Math.round(m.width))) } : {}),
        code: readFileSync(html, "utf8"),
      });
    } catch {
      // 清单不是合法 JSON：跳过
    }
  }
  return out;
}

/** 给模型看的模板说明：名字、用途和参数（不含代码） */
export function templateBrief(t: WidgetTemplate) {
  const props = t.props ? `\n  props: ${JSON.stringify(t.props)}` : "\n  （没有参数）";
  // 让模型知道子节点可能被用户在组件里改动
  const perms = t.permissions.length ? `\n  用户可以在组件里直接对它的子节点：${t.permissions.map((p) => PERMISSIONS[p]).join("、")}` : "";
  return `- ${t.ref}「${t.title}」：${t.description}${props}${perms}`;
}

/** 合并默认值并校验 props；不合法时返回错误说明 */
export function resolveProps(t: WidgetTemplate, props: Record<string, unknown> = {}): { props: Record<string, unknown> } | { error: string } {
  const r = cleanState(props);
  if ("error" in r) return { error: r.error.replace("state", "props") };
  const schema = t.props as { properties?: Record<string, { default?: unknown }> } | undefined;
  const merged: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(schema?.properties ?? {})) if (p?.default !== undefined) merged[k] = p.default;
  Object.assign(merged, r.state);
  if (schema) {
    const [ok, errors] = Schema.Errors(schema as never, merged);
    if (!ok) return { error: `props 不符合模板 ${t.ref} 的要求：${errors.map((e) => `${e.instancePath || "/"} ${e.message}`).join("；")}` };
  }
  return { props: merged };
}
