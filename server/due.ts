// 节点日期（due）的状态判断，前后端共用

/** 表示已经做完的标签 */
export const DONE_TAGS = new Set(["done", "完成", "已完成"]);

export const isDone = (n: { tags?: string[] }) => !!n.tags?.some((t) => DONE_TAGS.has(t));

/** 本地日期 YYYY-MM-DD */
export const dayKey = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** 离今天还有几天（过去为负） */
export const daysUntil = (due: string, now = Date.now()) =>
  Math.round((new Date(`${due}T00:00:00`).getTime() - new Date(`${dayKey(now)}T00:00:00`).getTime()) / 86_400_000);

/** done 已完成；late 过期；soon 三天内；later 更晚 */
export function dueState(n: { due?: string; tags?: string[] }, now = Date.now()) {
  if (!n.due) return undefined;
  if (isDone(n)) return "done" as const;
  const d = daysUntil(n.due, now);
  return d < 0 ? ("late" as const) : d <= 3 ? ("soon" as const) : ("later" as const);
}

/** 「今天」「3 天后」「过期 2 天」 */
export function dueText(due: string, now = Date.now()) {
  const d = daysUntil(due, now);
  if (d === 0) return "今天";
  if (d === 1) return "明天";
  if (d === -1) return "昨天";
  return d > 0 ? `${d} 天后` : `${-d} 天前`;
}
