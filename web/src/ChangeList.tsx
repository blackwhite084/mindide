import type { BoardNode, Change } from "../../server/types.ts";
import { ENTITY_NAMES, fieldName, NODE_FIELDS, OP_NAMES, TEXT_FIELDS } from "../../server/changeFields.ts";
import { computeSegs } from "./animator.ts";
import { DiffText } from "./MdNode.tsx";

const pad = (n: number) => String(n).padStart(2, "0");

function timeOf(at: number) {
  const d = new Date(at);
  const today = new Date().toDateString() === d.toDateString();
  return `${today ? "" : `${d.getMonth() + 1}-${pad(d.getDate())} `}${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 一个节点的修改记录：谁、什么时候、改了哪些字段；文字类字段显示逐字对比 */
export function ChangeList({ changes, nodes }: { changes: Change[]; nodes: Map<string, BoardNode> }) {
  if (!changes.length) return <div className="muted">还没有修改记录（记录从这个功能上线后开始）</div>;
  const show = (k: string, v: unknown) => {
    if (v === undefined) return k === "parentId" ? "（主题）" : k === "scope" ? "主白板" : "（无）";
    if (NODE_FIELDS.has(k) && typeof v === "string") {
      const n = nodes.get(v);
      return n ? n.title || "未命名" : "（已删除的节点）";
    }
    if (v === true) return "是";
    if (Array.isArray(v)) return v.join("、") || "（无）";
    return typeof v === "string" ? v || "（空）" : JSON.stringify(v);
  };
  return (
    <div className="change-list">
      {changes.map((c) => {
        const keys = c.op === "update" ? [...new Set([...Object.keys(c.before ?? {}), ...Object.keys(c.after ?? {})])] : [];
        return (
          <div key={c.seq} className={`change ${c.op}`}>
            <div className="change-head">
              <span className="change-time">{timeOf(c.at)}</span>
              <span className={`change-actor ${c.actor.kind}`}>
                {c.actor.name}
                {c.actor.via ? `（${c.actor.via}）` : ""}
              </span>
              <span>
                {OP_NAMES[c.op]}
                {ENTITY_NAMES[c.entity]}
              </span>
              {c.entity !== "node" && <span className="change-title">「{c.title}」</span>}
            </div>
            {keys.map((k) => (
              <div key={k} className="change-field">
                <span className="change-key">{fieldName(k)}</span>
                {TEXT_FIELDS.has(k) ? (
                  <DiffText segs={computeSegs(String(c.before?.[k] ?? ""), String(c.after?.[k] ?? ""))} still />
                ) : (
                  <span>
                    {show(k, c.before?.[k])} → {show(k, c.after?.[k])}
                  </span>
                )}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}
