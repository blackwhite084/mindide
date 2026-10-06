// 方向的时间维度：每次整理后记一份方向快照（整理日志），对比前后两份得出方向的演变（新出现、状态变化、合并、分化、删除）；
// 方向链接到的白板的修改记录按天统计成投入量。方向白板上的时间轴组件和整理方向的 AI 都读这里
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { firstLine } from "./store.ts";
import { dayKey, isDone } from "./due.ts";
import type { Board, BoardNode, Change } from "./types.ts";
import type { Story } from "./story.ts";

/** 方向白板正文里指向其他白板的链接：[白板名](#board=id)，或指向其中的节点 [标题](#board=id/节点id) */
export const BOARD_LINK = /\(#board=([\w-]+)(?:\/[\w-]+)?\)/g;
export const STATUS_TAGS = new Set(["萌芽", "升温", "持续", "冷却", "临时"]);
/** /review 写的复盘主题，不算方向 */
export const REVIEW_TAG = "复盘";
/** 后台整理任务的标题，版本记录里是「任务：整理方向」 */
export const ORGANIZE_TASK = "整理方向";

/** 一次整理时的一个方向 */
export interface DirectionSnap {
  id: string;
  title: string;
  status?: string;
  /** 依据的白板（方向子树里链接到的） */
  boards: string[];
}

export type DirectionEvent =
  | { kind: "new"; id: string; title: string; status?: string }
  | { kind: "status"; id: string; title: string; from?: string; to?: string }
  /** 挂到了另一个方向下面 */
  | { kind: "merged"; id: string; title: string; into: string; intoTitle: string }
  /** 原来是某个方向下的分支，独立成了方向 */
  | { kind: "split"; id: string; title: string; from: string; fromTitle: string }
  | { kind: "removed"; id: string; title: string };

export interface OrganizeEntry {
  at: number;
  /** 整理的总结 */
  note?: string;
  directions: DirectionSnap[];
  /** 和上一次整理相比的变化 */
  events: DirectionEvent[];
  /** 从版本记录里补出来的（功能上线前的整理） */
  backfilled?: true;
}

/** 节点上的日期：计划、下一步、截止 */
export interface DueItem {
  id: string;
  title: string;
  due: string;
  done: boolean;
}

/** 给方向时间轴组件的数据 */
export interface SpaceTimeline {
  now: number;
  /** 空间里的普通白板；days：每天的投入量，键是本地日期 YYYY-MM-DD */
  boards: { id: string; name: string; createdAt: number; updatedAt: number; days: Record<string, number> }[];
  /** 现在的方向 */
  directions: (DirectionSnap & {
    /** 第一次出现：整理日志里第一次出现，或方向节点的创建时间 */
    since: number;
    /** 状态的变化：从旧到新，每次变化一条 */
    statuses: { at: number; status?: string }[];
    /** 方向子树里设了日期的节点 */
    due: DueItem[];
    /** 所在的分组（方向白板上用 canvas_group 分的大类） */
    groupId?: string;
  })[];
  /** 方向白板上的分组，按画布上的先后 */
  groups: { id: string; title: string }[];
  organizes: { at: number; note?: string; events: DirectionEvent[] }[];
  /** 方向的故事：线、关键时刻、建议 */
  story: Story;
  /** 修改记录从什么时候开始有：更早的投入量统计不到 */
  recordsSince?: number;
}

const nodeTitle = (n: Pick<BoardNode, "title" | "md">) => n.title || firstLine(n.md, 16) || "未命名";

/** 方向：方向白板上的根节点，不含复盘、组件和草稿 */
export function isDirection(n: BoardNode) {
  return !n.parentId && !n.draft && n.kind !== "widget" && !n.tags?.includes(REVIEW_TAG);
}

/** 节点 id → 所在的根节点 id */
function rootMap(board: Board) {
  const byId = new Map(board.nodes.map((n) => [n.id, n]));
  const roots = new Map<string, string>();
  const find = (id: string): string => {
    const hit = roots.get(id);
    if (hit) return hit;
    const seen = new Set<string>();
    let cur = byId.get(id);
    while (cur?.parentId && byId.has(cur.parentId) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.parentId);
    }
    const root = cur?.id ?? id;
    roots.set(id, root);
    return root;
  };
  for (const n of board.nodes) find(n.id);
  return roots;
}

/** 白板上现在的方向 */
export function directionsOf(board: Board): DirectionSnap[] {
  const roots = rootMap(board);
  const links = new Map<string, string[]>();
  for (const n of board.nodes) {
    if (n.draft) continue;
    for (const [, id] of n.md.matchAll(BOARD_LINK)) {
      const root = roots.get(n.id)!;
      const list = links.get(root) ?? [];
      if (!list.includes(id)) list.push(id);
      links.set(root, list);
    }
  }
  return board.nodes.filter(isDirection).map((n) => {
    const status = n.tags?.find((t) => STATUS_TAGS.has(t));
    return { id: n.id, title: nodeTitle(n), ...(status ? { status } : {}), boards: links.get(n.id) ?? [] };
  });
}

/**
 * 两次整理之间方向的变化。prev：上一次整理后的方向（期间用户手动删掉、改掉的也能比出来）；
 * before：这次整理前的白板，用来看节点原来挂在哪个方向下（合并、分化）
 */
export function diffDirections(prev: DirectionSnap[], before: Board | undefined, after: Board): DirectionEvent[] {
  const next = directionsOf(after);
  const prevById = new Map(prev.map((d) => [d.id, d]));
  const nextById = new Map(next.map((d) => [d.id, d]));
  const afterRoots = rootMap(after);
  const beforeRoots = before ? rootMap(before) : new Map<string, string>();
  const afterNodes = new Map(after.nodes.map((n) => [n.id, n]));
  const beforeNodes = new Map((before?.nodes ?? []).map((n) => [n.id, n]));
  const events: DirectionEvent[] = [];
  for (const d of next) {
    const old = prevById.get(d.id);
    if (old) {
      if (old.status !== d.status) events.push({ kind: "status", id: d.id, title: d.title, from: old.status, to: d.status });
      continue;
    }
    // 原来是某个方向下的分支
    const fromRoot = beforeNodes.has(d.id) ? beforeRoots.get(d.id) : undefined;
    const from = fromRoot && fromRoot !== d.id ? prevById.get(fromRoot) : undefined;
    if (from) events.push({ kind: "split", id: d.id, title: d.title, from: from.id, fromTitle: from.title });
    else events.push({ kind: "new", id: d.id, title: d.title, ...(d.status ? { status: d.status } : {}) });
  }
  for (const d of prev) {
    if (nextById.has(d.id)) continue;
    const into = afterNodes.has(d.id) ? nextById.get(afterRoots.get(d.id)!) : undefined;
    if (into && into.id !== d.id) events.push({ kind: "merged", id: d.id, title: d.title, into: into.id, intoTitle: into.title });
    // 节点还在但不再是方向（例如变成了复盘）：不算删除
    else if (!afterNodes.has(d.id)) events.push({ kind: "removed", id: d.id, title: d.title });
  }
  return events;
}

/** 版本记录里的一个快照 */
interface VersionLike {
  at: number;
  label: string;
  board: Board;
}

/** 整理日志：存在方向白板目录下的 organize-log.json */
export class OrganizeLog {
  private file: string;
  entries: OrganizeEntry[] = [];

  constructor(dir: string, backfill: () => { versions: VersionLike[]; note?: { at: number; text: string } }) {
    this.file = join(dir, "organize-log.json");
    if (existsSync(this.file)) {
      try {
        this.entries = JSON.parse(readFileSync(this.file, "utf8")).entries ?? [];
        return;
      } catch {
        // 文件坏了：重新从版本记录补
      }
    }
    this.entries = backfillEntries(backfill());
    this.save();
  }

  /** 记下一次整理：before 是整理前的方向白板 */
  record(at: number, before: Board | undefined, after: Board, note?: string) {
    const prev = this.entries.at(-1)?.directions ?? (before ? directionsOf(before) : []);
    const entry: OrganizeEntry = { at, ...(note ? { note } : {}), directions: directionsOf(after), events: diffDirections(prev, before, after) };
    this.entries.push(entry);
    this.save();
    return entry;
  }

  private save() {
    writeFileSync(this.file, JSON.stringify({ entries: this.entries }));
  }
}

/** 从方向白板的版本记录里补出以前的整理：每个「任务：整理方向」版本是一次整理后的样子 */
function backfillEntries({ versions, note }: { versions: VersionLike[]; note?: { at: number; text: string } }): OrganizeEntry[] {
  const runs = versions.filter((v) => v.label === `任务：${ORGANIZE_TASK}`).sort((a, b) => a.at - b.at);
  let prev: Board | undefined;
  return runs.map((v) => {
    const entry: OrganizeEntry = {
      at: v.at,
      // 只有最后一次整理的总结还留着
      ...(note && Math.abs(note.at - v.at) < 60_000 ? { note: note.text } : {}),
      directions: directionsOf(v.board),
      events: diffDirections(prev ? directionsOf(prev) : [], prev, v.board),
      backfilled: true,
    };
    prev = v.board;
    return entry;
  });
}

/**
 * 一块白板每天的投入量：用户的每次修改算一次，AI 的一轮对话或一个后台任务（不管改了多少节点）算一次。
 * 这样 AI 一口气写出几十个节点不会显得比用户亲手推敲更「活跃」
 */
export function dailyActivity(changes: Change[]): Record<string, number> {
  const days: Record<string, number> = {};
  const turns = new Set<string>();
  for (const c of changes) {
    if (c.actor.kind === "system" || c.actor.kind === "widget") continue;
    if (c.actor.kind !== "user") {
      // 没有轮次的按分钟归并
      const turn = `${dayKey(c.at)}:${c.actor.turn ?? Math.floor(c.at / 60_000)}`;
      if (turns.has(turn)) continue;
      turns.add(turn);
    }
    const k = dayKey(c.at);
    days[k] = (days[k] ?? 0) + 1;
  }
  return days;
}

/** 方向子树里设了日期的节点 */
function dueItems(board: Board): Map<string, DueItem[]> {
  const roots = rootMap(board);
  const out = new Map<string, DueItem[]>();
  for (const n of board.nodes) {
    if (!n.due || n.draft) continue;
    const root = roots.get(n.id)!;
    const list = out.get(root) ?? [];
    list.push({ id: n.id, title: nodeTitle(n), due: n.due, done: isDone(n) });
    out.set(root, list);
  }
  for (const list of out.values()) list.sort((a, b) => a.due.localeCompare(b.due));
  return out;
}

export interface TimelineInput {
  board: Board;
  story: Story;
  log: OrganizeEntry[];
  boards: { id: string; name: string; createdAt: number; updatedAt: number }[];
  changes: (id: string) => Change[];
}

export function buildTimeline({ board, story, log, boards, changes }: TimelineInput): SpaceTimeline {
  const now = Date.now();
  let recordsSince: number | undefined;
  const list = boards.map((b) => {
    const all = changes(b.id);
    if (all.length) recordsSince = Math.min(recordsSince ?? Infinity, all[0].at);
    const days = dailyActivity(all);
    // 修改记录之前就有的白板：至少在创建那天记一次
    if (!all.length || all[0].at > b.createdAt + 60_000) {
      const k = dayKey(b.createdAt);
      days[k] = Math.max(days[k] ?? 0, 1);
    }
    return { ...b, days };
  });
  const due = dueItems(board);
  const nodes = new Map(board.nodes.map((n) => [n.id, n]));
  const directions = directionsOf(board).map((d) => {
    const statuses: { at: number; status?: string }[] = [];
    let since: number | undefined;
    for (const e of log) {
      const snap = e.directions.find((x) => x.id === d.id);
      if (!snap) continue;
      since ??= e.at;
      if (!statuses.length || statuses[statuses.length - 1].status !== snap.status) statuses.push({ at: e.at, ...(snap.status ? { status: snap.status } : {}) });
    }
    // 方向的起点：依据的白板里最早的那块
    const created = Math.min(nodes.get(d.id)!.createdAt, ...list.filter((b) => d.boards.includes(b.id)).map((b) => b.createdAt));
    // 整理之后用户又改了状态
    if (!statuses.length || statuses[statuses.length - 1].status !== d.status) statuses.push({ at: statuses.length ? now : created, ...(d.status ? { status: d.status } : {}) });
    const groupId = nodes.get(d.id)!.groupId;
    return { ...d, since: Math.min(since ?? created, created), statuses, due: due.get(d.id) ?? [], ...(groupId ? { groupId } : {}) };
  });
  return {
    now,
    boards: list,
    directions,
    groups: [...(board.groups ?? [])].sort((a, b) => a.order - b.order).map((g) => ({ id: g.id, title: g.title || "未命名分组" })),
    organizes: log.map(({ at, note, events }) => ({ at, ...(note ? { note } : {}), events })),
    story,
    ...(recordsSince !== undefined ? { recordsSince } : {}),
  };
}

const DAY = 86_400_000;
const WEEKS = 8;

const md = (t: number) => {
  const d = new Date(t);
  return `${d.getMonth() + 1}-${d.getDate()}`;
};

/** 每个方向最近几周的投入量（旧 → 新），用依据的白板合计 */
export function weeklyActivity(t: SpaceTimeline, boardIds: string[], weeks = WEEKS) {
  const out = new Array<number>(weeks).fill(0);
  const byId = new Map(t.boards.map((b) => [b.id, b]));
  for (const id of boardIds) {
    const b = byId.get(id);
    if (!b) continue;
    for (const [k, n] of Object.entries(b.days)) {
      const age = Math.floor((t.now - new Date(`${k}T12:00:00`).getTime()) / (7 * DAY));
      if (age >= 0 && age < weeks) out[weeks - 1 - age] += n;
    }
  }
  return out;
}

const EVENT_TEXT: Record<DirectionEvent["kind"], (e: any) => string> = {
  new: (e) => `新出现「${e.title}」${e.status ? `（${e.status}）` : ""}`,
  status: (e) => `「${e.title}」${e.from ?? "无状态"} → ${e.to ?? "无状态"}`,
  merged: (e) => `「${e.title}」并入「${e.intoTitle}」`,
  split: (e) => `「${e.title}」从「${e.fromTitle}」分出`,
  removed: (e) => `删除了「${e.title}」`,
};

export const eventText = (e: DirectionEvent) => EVENT_TEXT[e.kind](e);

/** 给 AI 看的方向历史：每个方向的起点、状态变化、最近几周的投入量、日期；以及最近几次整理的变化 */
export function historyText(t: SpaceTimeline) {
  const today = dayKey(t.now);
  const lines = t.directions.map((d) => {
    const weeks = weeklyActivity(t, d.boards);
    const last = Math.max(0, ...t.boards.filter((b) => d.boards.includes(b.id)).flatMap((b) => Object.keys(b.days).map((k) => new Date(`${k}T12:00:00`).getTime())));
    const statuses = d.statuses.map((s) => `${s.status ?? "无状态"}（${md(s.at)}）`).join(" → ");
    const due = d.due.length
      ? `\n  日期：${d.due.map((x) => `${x.due}「${x.title}」${x.done ? "已完成" : x.due < today ? "已过期" : ""}`).join("；")}`
      : "";
    return (
      `- [${d.id}]「${d.title}」始于 ${md(d.since)} · 状态 ${statuses}\n` +
      `  近 ${weeks.length} 周投入（旧→新）：${weeks.join(" ")}${last ? ` · 最近一次推进 ${md(last)}` : d.boards.length ? "" : " · 没有链接白板"}${due}`
    );
  });
  const recent = t.organizes.slice(-5).map((o) => `- ${md(o.at)}：${o.events.length ? o.events.map(eventText).join("；") : "没有结构变化"}`);
  const since = t.recordsSince ? `\n（投入量从 ${md(t.recordsSince)} 开始有修改记录，更早的只算了白板创建那天）` : "";
  return `[方向的历史]（投入量：用户每次修改算 1，AI 每轮对话算 1）${since}\n${lines.join("\n") || "（还没有方向）"}\n\n[最近几次整理的变化]\n${recent.join("\n") || "（还没有整理过）"}`;
}
