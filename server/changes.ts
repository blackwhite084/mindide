// 变更日志：白板上每个节点、关系线、分组的每次创建 / 修改 / 删除，连同修改者，追加写进 changes.jsonl。
// 订阅 store 的事件，和上一次记下的样子比较出变化的字段；位置、展开折叠、组件状态这类浏览状态不算改动
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { firstLine, type BoardStore } from "./store.ts";
import { ENTITY_NAMES, fieldName, NODE_FIELDS, OP_NAMES } from "./changeFields.ts";
import type { Actor, Board, BoardEdge, BoardGroup, BoardNode, Change, ServerMsg } from "./types.ts";

const actors = new AsyncLocalStorage<Actor>();

/** 以 actor 的身份执行：期间（包括其中的异步操作）白板上的改动都记在它名下 */
export const asActor = <T>(actor: Actor, fn: () => T): T => actors.run(actor, fn);

const SYSTEM: Actor = { kind: "system", name: "系统" };

type Fields = Record<string, unknown>;
type Entity = Change["entity"];

/** 去掉空值：false、null、undefined 都当作没有，免得「没设置」和「设成 false」算成一次改动 */
function clean(o: Fields): Fields {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== false));
}

const nodeFields = (n: BoardNode) =>
  clean({
    kind: n.kind,
    title: n.title,
    summary: n.summary,
    md: n.md,
    parentId: n.parentId,
    groupId: n.groupId,
    scope: n.scope,
    subboard: n.subboard,
    locked: n.locked,
    side: n.side,
    ordered: n.ordered,
    seq: n.seq,
    tags: n.tags?.length ? n.tags : undefined,
    due: n.due,
    ref: n.widget?.ref,
    props: n.widget?.props,
  });
const edgeFields = (e: BoardEdge) => clean({ source: e.source, target: e.target, dir: e.dir, label: e.label, reverseLabel: e.reverseLabel });
const groupFields = (g: BoardGroup) => clean({ title: g.title, scope: g.scope });

/** 只留下变化了的字段；没有变化返回 undefined */
function diff(before: Fields, after: Fields) {
  const b: Fields = {};
  const a: Fields = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[k]) === JSON.stringify(after[k])) continue;
    if (k in before) b[k] = before[k];
    if (k in after) a[k] = after[k];
  }
  return Object.keys(a).length || Object.keys(b).length ? { before: b, after: a } : undefined;
}

const FLUSH_MS = 300;

export class ChangeLog {
  /** 上一次记下的样子 */
  private known: Record<Entity, Map<string, Fields>> = { node: new Map(), edge: new Map(), group: new Map() };
  private seq = 0;
  private pending: Change[] = [];
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private file: string,
    private store: BoardStore,
  ) {
    this.seq = lastSeqOf(file);
    // 现有内容是起点，不记成创建
    this.sync(store.board, false);
    store.onMessage((msg) => this.onMessage(msg));
  }

  private onMessage(msg: ServerMsg) {
    switch (msg.type) {
      case "node:upsert":
        // AI 正在生成的草稿不记，转正时才算新建
        if (!msg.node.draft) this.upsert("node", msg.node.id, nodeFields(msg.node));
        break;
      case "node:delete":
        this.remove("node", msg.id);
        break;
      case "edge:add":
        this.upsert("edge", msg.edge.id, edgeFields(msg.edge));
        break;
      case "edge:delete":
        this.remove("edge", msg.id);
        break;
      case "group:upsert":
        this.upsert("group", msg.group.id, groupFields(msg.group));
        break;
      case "group:delete":
        this.remove("group", msg.id);
        break;
      case "board:replace":
        // 撤销、回到版本、导入：整块白板换掉，逐个比较
        this.sync(msg.board, true);
        break;
    }
  }

  private sync(board: Board, record: boolean) {
    const next: Record<Entity, Map<string, Fields>> = {
      node: new Map(board.nodes.filter((n) => !n.draft).map((n) => [n.id, nodeFields(n)])),
      edge: new Map(board.edges.map((e) => [e.id, edgeFields(e)])),
      group: new Map((board.groups ?? []).map((g) => [g.id, groupFields(g)])),
    };
    if (!record) {
      this.known = next;
      return;
    }
    // 先删关系线再删节点、先建节点再建关系线：关系线的名字要用到两端节点的标题
    for (const entity of ["edge", "group", "node"] as const) {
      for (const id of [...this.known[entity].keys()]) if (!next[entity].has(id)) this.remove(entity, id);
    }
    for (const entity of ["node", "group", "edge"] as const) {
      for (const [id, fields] of next[entity]) this.upsert(entity, id, fields);
    }
  }

  private upsert(entity: Entity, id: string, fields: Fields) {
    const prev = this.known[entity].get(id);
    this.known[entity].set(id, fields);
    if (!prev) return this.push(entity, "create", id, fields, { after: fields });
    const d = diff(prev, fields);
    if (d) this.push(entity, "update", id, fields, d);
  }

  private remove(entity: Entity, id: string) {
    const prev = this.known[entity].get(id);
    if (!prev) return;
    this.known[entity].delete(id);
    this.push(entity, "delete", id, prev, { before: prev });
  }

  private push(entity: Entity, op: Change["op"], id: string, fields: Fields, d: Pick<Change, "before" | "after">) {
    this.pending.push({ seq: ++this.seq, at: Date.now(), actor: actors.getStore() ?? SYSTEM, entity, op, id, title: this.titleOf(entity, id, fields), refs: this.refsOf(entity, id, fields), ...d });
    if (!this.timer && !this.closed) this.timer = setTimeout(() => this.flush(), FLUSH_MS);
  }

  private nodeTitle(id: unknown) {
    const f = typeof id === "string" ? this.known.node.get(id) : undefined;
    return f ? String(f.title || firstLine(String(f.md ?? ""), 16) || "未命名") : String(id);
  }

  private titleOf(entity: Entity, id: string, f: Fields) {
    if (entity === "edge") return `${this.nodeTitle(f.source)} → ${this.nodeTitle(f.target)}`;
    if (entity === "group") return String(f.title ?? "");
    return String(f.title || firstLine(String(f.md ?? ""), 16) || "未命名") || id;
  }

  private refsOf(entity: Entity, id: string, f: Fields): string[] {
    if (entity === "node") return [id];
    if (entity === "edge") return [f.source, f.target].filter((x): x is string => typeof x === "string");
    return [];
  }

  /** 全部修改记录，旧的在前 */
  all(): Change[] {
    return [...readChanges(this.file), ...this.pending];
  }

  /** 最后一条记录的序号 */
  get lastSeq() {
    return this.seq;
  }

  /** 一个节点的修改记录（含连到它的关系线），新的在前 */
  forNode(id: string, limit = 100): Change[] {
    return this.all().filter((c) => c.refs.includes(id)).slice(-limit).reverse();
  }

  /** 某类修改者新建或修改过的节点 */
  touchedBy(kind: Actor["kind"]): string[] {
    const ids = this.all().filter((c) => c.entity === "node" && c.op !== "delete" && c.actor.kind === kind).map((c) => c.id);
    return [...new Set(ids)];
  }

  /** 立即写盘（退出前调用） */
  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.length) return;
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, this.pending.map((c) => JSON.stringify(c) + "\n").join(""));
    this.pending = [];
  }

  close() {
    this.flush();
    this.closed = true;
  }
}

/** 读出一个 changes.jsonl 里的全部记录 */
export function readChanges(file: string): Change[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Change);
}

const TAIL = 64 * 1024;

/** 一个 changes.jsonl 最后一条记录的序号（只读文件末尾）；没有记录时为 0 */
export function lastSeqOf(file: string): number {
  if (!existsSync(file)) return 0;
  const size = statSync(file).size;
  let text: string;
  if (size <= TAIL) text = readFileSync(file, "utf8");
  else {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(TAIL);
      readSync(fd, buf, 0, TAIL, size - TAIL);
      text = buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
    // 最后一行比读到的这段还长：整个读
    if (text.trimEnd().lastIndexOf("\n") < 0) text = readFileSync(file, "utf8");
  }
  const last = text.trimEnd().split("\n").pop();
  return last ? JSON.parse(last).seq : 0;
}

/** 给模型看的一条修改记录 */
export function changeText(c: Change, name: (id: string) => string, max = 200) {
  const d = new Date(c.at);
  const p = (n: number) => String(n).padStart(2, "0");
  const time = `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  const who = c.actor.name + (c.actor.via ? `（${c.actor.via}）` : "");
  const head = `${time} ${who} ${OP_NAMES[c.op]}${ENTITY_NAMES[c.entity]}「${c.title}」`;
  if (c.op !== "update") return head;
  const show = (k: string, v: unknown) => {
    if (v === undefined) return "（无）";
    if (v === "") return "（空）";
    if (NODE_FIELDS.has(k) && typeof v === "string") return name(v);
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.length > max ? s.slice(0, max) + "…" : s;
  };
  const keys = new Set([...Object.keys(c.before ?? {}), ...Object.keys(c.after ?? {})]);
  return `${head}：${[...keys].map((k) => `${fieldName(k)} ${show(k, c.before?.[k])} → ${show(k, c.after?.[k])}`).join("；")}`;
}
