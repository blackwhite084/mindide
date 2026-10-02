import { useEffect, useState } from "react";
import type { WidgetTemplateInfo } from "../../server/types.ts";
import { client } from "./client.ts";
import { ui } from "./ui.ts";

interface Field {
  key: string;
  schema: { type?: string; description?: string; enum?: unknown[]; default?: unknown };
  /** 文本框、数字、下拉、勾选；其余（数组、对象）用 JSON 编辑 */
  kind: "text" | "number" | "select" | "check" | "json";
  required: boolean;
}

function fieldsOf(t: WidgetTemplateInfo): Field[] {
  const schema = t.props as { properties?: Record<string, Field["schema"]>; required?: string[] } | undefined;
  return Object.entries(schema?.properties ?? {}).map(([key, s]) => ({
    key,
    schema: s,
    kind: s.enum ? "select" : s.type === "boolean" ? "check" : s.type === "number" || s.type === "integer" ? "number" : s.type === "string" ? "text" : "json",
    required: !!schema?.required?.includes(key),
  }));
}

/** 表单里的初始值：都用字符串（勾选框用布尔），提交时再转换 */
function initial(f: Field): string | boolean {
  const d = f.schema.default;
  if (f.kind === "check") return d === true;
  if (f.kind === "json") return d === undefined ? "" : JSON.stringify(d, null, 2);
  return d === undefined ? "" : String(d);
}

/**
 * 插入组件模板：先选模板，再按它的 props schema 填参数。parentId 为空时作为新主题放在 pos（没有 pos 时自动排版）。
 * 给了 template 就跳过选择（技能面板里用），返回时调用 onCancel
 */
export function WidgetInsertForm({
  parentId,
  pos,
  template,
  onDone,
  onCancel,
}: {
  parentId: string | null;
  pos?: { x: number; y: number };
  template?: WidgetTemplateInfo;
  onDone?: (id: string | undefined) => void;
  onCancel?: () => void;
}) {
  const [templates, setTemplates] = useState<WidgetTemplateInfo[] | null>(null);
  const [picked, setPicked] = useState<WidgetTemplateInfo | null>(template ?? null);
  const [values, setValues] = useState<Record<string, string | boolean>>(() =>
    template ? Object.fromEntries(fieldsOf(template).map((f) => [f.key, initial(f)])) : {},
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (template) return;
    fetch("/api/widgets")
      .then((r) => r.json())
      .then(setTemplates)
      .catch(() => setError("读取组件模板失败"));
  }, []);

  const pick = (t: WidgetTemplateInfo) => {
    setPicked(t);
    setValues(Object.fromEntries(fieldsOf(t).map((f) => [f.key, initial(f)])));
    setError("");
  };

  const insert = async () => {
    if (!picked) return;
    const props: Record<string, unknown> = {};
    for (const f of fieldsOf(picked)) {
      const v = values[f.key];
      if (f.kind === "check") props[f.key] = v;
      else if (typeof v === "string" && v.trim()) {
        if (f.kind === "number") props[f.key] = Number(v);
        else if (f.kind === "json") {
          try {
            props[f.key] = JSON.parse(v);
          } catch {
            return setError(`${f.key} 不是合法的 JSON`);
          }
        } else props[f.key] = v;
      }
    }
    setBusy(true);
    try {
      const id = await client.widgetInsert(picked.ref, props, parentId, pos);
      ui.closeMenu();
      onDone?.(id);
      if (id) setTimeout(() => ui.focusNode(id), 300);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  if (!picked) {
    return (
      <div className="rel-form widget-form">
        <div className="rel-dir">插入组件</div>
        {templates === null && !error && <div className="muted">加载中…</div>}
        {templates?.length === 0 && <div className="muted">还没有组件模板。技能目录下的 widgets/ 里放 .html + .json 即可</div>}
        {templates?.map((t) => (
          <button key={t.ref} className="widget-pick" onClick={() => pick(t)}>
            <span className="name">
              {t.title} <span className="ref">{t.ref}</span>
            </span>
            {t.description && <span className="desc">{t.description}</span>}
          </button>
        ))}
        {error && <div className="form-error">{error}</div>}
      </div>
    );
  }

  const fields = fieldsOf(picked);
  return (
    <div className="rel-form widget-form">
      <div className="rel-dir">
        插入「{picked.title}」<span className="ref">{picked.ref}</span>
      </div>
      {fields.length === 0 && <div className="muted">这个组件没有参数</div>}
      {fields.map((f, i) => {
        const v = values[f.key];
        const set = (nv: string | boolean) => setValues({ ...values, [f.key]: nv });
        const label = (
          <span className="rel-dir" title={f.schema.description}>
            {f.key}
            {f.required ? " *" : ""}
            {f.schema.description ? `：${f.schema.description}` : ""}
          </span>
        );
        if (f.kind === "check") {
          return (
            <label key={f.key} className="rel-both">
              <input type="checkbox" checked={v === true} onChange={(e) => set(e.target.checked)} />
              {label}
            </label>
          );
        }
        return (
          <label key={f.key}>
            {label}
            {f.kind === "select" ? (
              <select value={String(v)} onChange={(e) => set(e.target.value)}>
                {!f.required && <option value="">（默认）</option>}
                {f.schema.enum!.map((o) => (
                  <option key={String(o)} value={String(o)}>
                    {String(o)}
                  </option>
                ))}
              </select>
            ) : f.kind === "json" ? (
              <textarea autoFocus={i === 0} spellCheck={false} rows={Math.min(10, String(v).split("\n").length + 1)} value={String(v)} onChange={(e) => set(e.target.value)} />
            ) : (
              <input autoFocus={i === 0} type={f.kind === "number" ? "number" : undefined} value={String(v)} onChange={(e) => set(e.target.value)} />
            )}
          </label>
        );
      })}
      {error && <div className="form-error">{error}</div>}
      <div className="rel-actions">
        <button className="ghost" onClick={() => (onCancel ? onCancel() : setPicked(null))}>
          {onCancel ? "取消" : "返回"}
        </button>
        <button className="primary" disabled={busy} onClick={insert}>
          插入
        </button>
      </div>
    </div>
  );
}
