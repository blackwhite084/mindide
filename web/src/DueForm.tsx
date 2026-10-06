import { useState } from "react";
import { dayKey, dueText, isDone } from "../../server/due.ts";
import { client } from "./client.ts";
import { ui } from "./ui.ts";

const DAY = 86_400_000;

/** 设置节点的日期：计划什么时候做、截止日期 */
export function DueForm({ ids }: { ids: string[] }) {
  const nodes = ids.map((id) => client.state.nodes.get(id)).filter(Boolean);
  const first = nodes[0]?.due;
  const same = nodes.every((n) => n!.due === first);
  const [value, setValue] = useState(same ? (first ?? "") : "");
  const done = nodes.length > 0 && nodes.every((n) => isDone(n!));

  const apply = (due: string) => {
    setValue(due);
    for (const id of ids) client.patchNode(id, { due });
  };
  const toggleDone = () => {
    for (const n of nodes) {
      const tags = (n!.tags ?? []).filter((t) => t !== "完成" && t !== "done" && t !== "已完成");
      client.patchNode(n!.id, { tags: done ? tags : [...tags, "完成"] });
    }
    ui.closeMenu();
  };
  const now = Date.now();
  const quick = [
    ["今天", dayKey(now)],
    ["明天", dayKey(now + DAY)],
    ["下周", dayKey(now + 7 * DAY)],
    ["一个月后", dayKey(now + 30 * DAY)],
  ];

  return (
    <div className="rel-form due-form">
      <div className="rel-dir">
        {ids.length > 1 ? `${ids.length} 个节点的日期` : "日期"}
        {value && <span className="muted"> · {dueText(value)}</span>}
      </div>
      <input type="date" autoFocus value={value} onChange={(e) => apply(e.target.value)} />
      <div className="tag-chips wrap">
        {quick.map(([label, d]) => (
          <button key={label} className={`tag-chip ${value === d ? "on" : ""}`} style={{ "--tc": "var(--accent)" } as React.CSSProperties} onClick={() => apply(d)}>
            {label}
          </button>
        ))}
      </div>
      <div className="rel-actions">
        {value && (
          <button className="ghost" onClick={() => apply("")}>
            清除
          </button>
        )}
        {value && (
          <button className="ghost" onClick={toggleDone}>
            {done ? "标为未完成" : "标为完成"}
          </button>
        )}
        <button className="primary" onClick={() => ui.closeMenu()}>
          完成
        </button>
      </div>
    </div>
  );
}
