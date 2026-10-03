// AI 改动白板的范围：每条消息带一份，写工具执行前检查，越界时报错说明原因，让模型自己调整
import type { BoardStore } from "./store.ts";
import type { AiBounds } from "./types.ts";

/** 工具会做的一项改动，执行前按改动范围检查（id 都是解析后的完整 id） */
export type Write =
  /** 新建节点：parent 为 null 表示新主题，scope 是新主题会放进的白板 */
  | { op: "create"; parent: string | null; scope: string | undefined }
  /** 修改已有节点 / 删除或转为子白板（子节点会换到别处） */
  | { op: "touch" | "detach"; id: string }
  | { op: "move"; id: string; parent: string | null }
  | { op: "link"; source: string; target: string }
  | { op: "unlink"; edgeId: string; source: string; target: string }
  /** 分组、子白板这类整块白板的布局；groupId 是要修改的已有分组 */
  | { op: "layout"; what: string; groupId?: string }
  | { op: "crossBoard" | "dispatch" };

export class Guard {
  /** 这一轮开始前就有的内容：保护已有内容时只读 */
  private nodes: Set<string>;
  private edges: Set<string>;
  private groups: Set<string>;

  constructor(
    private store: BoardStore,
    readonly bounds: AiBounds,
    /** subtree：关注的节点，只能动它们和它们的子孙 */
    readonly roots: string[],
    /** 用户所在的白板（undefined 为主白板） */
    readonly view: string | undefined,
  ) {
    // subtree 没有关注节点时退回到当前白板
    if (bounds.reach === "subtree" && !roots.some((id) => store.get(id))) this.bounds = { ...bounds, reach: "board" };
    this.nodes = new Set(store.board.nodes.filter((n) => !n.draft).map((n) => n.id));
    this.edges = new Set(store.board.edges.map((e) => e.id));
    this.groups = new Set(store.board.groups.map((g) => g.id));
  }

  get reach() {
    return this.bounds.reach;
  }

  /** 节点在不在范围里（不管保护） */
  private within(id: string) {
    switch (this.reach) {
      case "chat":
        return false;
      case "subtree":
        return this.roots.some((r) => r === id || this.store.isDescendant(id, r));
      case "board":
        return this.store.scopeOf(id) === this.view;
      case "all":
        return true;
    }
  }

  private name(id: string) {
    const n = this.store.get(id);
    return `[${id}]${n ? `「${n.title}」` : ""}`;
  }

  private fail(why: string): never {
    throw new Error(`超出改动范围：${why}。${this.hint()}`);
  }

  private hint() {
    return this.reach === "chat"
      ? "用户这条消息只想讨论，请直接在回复里回答"
      : "请在允许的范围内完成；确实需要越界时，在回复里说明要改哪里、为什么，让用户放宽范围后再做";
  }

  private ensureWritable() {
    if (this.reach === "chat") this.fail("不能修改白板");
  }

  /** 用户锁定的节点（含锁定节点的子孙）：什么范围下都不能动 */
  private ensureUnlocked(id: string, what: string) {
    const by = this.store.lockedBy(id);
    if (!by) return;
    const where = by.id === id ? "已被用户锁定" : `在用户锁定的 ${this.name(by.id)} 里`;
    throw new Error(`${this.name(id)} ${where}，${what}。需要改时在回复里请用户解锁`);
  }

  /** 检查一项改动，越界时抛出说明 */
  check(w: Write) {
    switch (w.op) {
      case "create":
        return this.create(w.parent, w.scope);
      case "touch":
        return this.touch(w.id);
      case "detach":
        return this.detach(w.id);
      case "move":
        return this.move(w.id, w.parent);
      case "link":
        return this.link(w.source, w.target);
      case "unlink":
        return this.unlink(w.edgeId, w.source, w.target);
      case "layout":
        return this.layout(w.what, w.groupId);
      case "crossBoard":
        return this.crossBoard();
      case "dispatch":
        return this.dispatch();
    }
  }

  /** 新建节点：parent 为 null 表示新主题，scope 是新主题会放进的白板 */
  create(parent: string | null, scope: string | undefined) {
    this.ensureWritable();
    if (parent) {
      this.ensureUnlocked(parent, "不能在下面新增");
      if (!this.within(parent)) this.fail(`不能在 ${this.name(parent)} 下面新建`);
      return;
    }
    if (this.reach === "subtree") this.fail("只能在关注节点之下新建，不能新建主题");
    if (this.reach === "board" && scope !== this.view) this.fail("只能在用户所在的白板上新建主题");
  }

  /** 修改、移动、删除已有节点 */
  touch(id: string) {
    this.ensureWritable();
    this.ensureUnlocked(id, "不能修改、移动或删除");
    if (!this.within(id)) this.fail(`${this.name(id)} 不在允许改动的范围里`);
    if (this.bounds.protect && this.nodes.has(id)) this.fail(`${this.name(id)} 是已有内容，用户要求保护，只能在它下面新增`);
  }

  /** 把节点挂到新的父节点下 */
  move(id: string, parent: string | null) {
    this.touch(id);
    if (parent) {
      this.ensureUnlocked(parent, "不能挂到它下面");
      if (!this.within(parent)) this.fail(`不能挂到 ${this.name(parent)} 下面`);
    } else if (this.reach === "subtree") this.fail("不能变成独立主题");
  }

  /** 删除节点、把节点转为子白板：子节点会换到别处，锁定的子节点不能被带走 */
  detach(id: string) {
    this.touch(id);
    for (const c of this.store.children(id)) this.ensureUnlocked(c.id, "不能改变它的位置");
  }

  /** 建立 / 修改关系线：新建只要两端在范围里（连到锁定节点也可以），修改已有的关系线算改动 */
  link(source: string, target: string) {
    this.ensureWritable();
    for (const id of [source, target]) if (!this.within(id)) this.fail(`${this.name(id)} 不在允许改动的范围里`);
    const e = this.store.findEdge(source, target);
    if (!e || !this.edges.has(e.id)) return;
    for (const id of [source, target]) this.ensureUnlocked(id, "不能修改它已有的关系线");
    if (this.bounds.protect && this.edges.has(e.id)) this.fail("这条关系线是已有内容，用户要求保护");
  }

  unlink(edgeId: string, source: string, target: string) {
    this.ensureWritable();
    if (this.edges.has(edgeId)) for (const id of [source, target]) this.ensureUnlocked(id, "不能删除它已有的关系线");
    for (const id of [source, target]) if (!this.within(id)) this.fail(`${this.name(id)} 不在允许改动的范围里`);
    if (this.bounds.protect && this.edges.has(edgeId)) this.fail("这条关系线是已有内容，用户要求保护");
  }

  /** 分组、子白板是整块白板的布局，只在 board / all 下允许；groupId 是要修改的已有分组 */
  layout(what: string, groupId?: string) {
    this.ensureWritable();
    if (this.reach === "subtree") this.fail(`只能在关注节点之下改动，不能${what}`);
    if (groupId && this.bounds.protect && this.groups.has(groupId)) this.fail("这个分组是已有内容，用户要求保护");
  }

  /** 跨白板的操作（移到别的白板、解散子白板）只在 all 下允许 */
  crossBoard() {
    this.ensureWritable();
    if (this.reach !== "all") this.fail("不能把内容移到别的白板，也不能解散子白板");
  }

  /** 派发后台任务：任务继承同样的范围，只聊时不派 */
  dispatch() {
    this.ensureWritable();
  }

  /** 写进 prompt 的说明，让模型一开始就按范围规划 */
  describe(): string | undefined {
    const parts: string[] = [];
    switch (this.reach) {
      case "chat":
        return "用户这条消息只想讨论：不要修改白板（写操作会被拒绝），直接在回复里回答，回复可以比平时详细。";
      case "subtree":
        parts.push(
          `只能改动这些节点和它们的子孙：${this.roots.filter((id) => this.store.get(id)).map((id) => this.name(id)).join("、")}。` +
            "不能新建主题，不能动范围外的节点、分组和子白板。",
        );
        break;
      case "board":
        parts.push(`只能改动用户所在的这一层白板（${this.store.scopeName(this.view)}）上的内容，不能动其他白板，也不能跨白板移动。`);
        break;
    }
    const locked = this.store.board.nodes.filter((n) => n.locked);
    if (locked.length) {
      parts.push(`用户锁定了 ${locked.map((n) => this.name(n.id)).join("、")}：它们和它们的子孙都不能修改、移动、删除，也不能在下面新增。`);
    }
    if (this.bounds.protect) {
      parts.push("保护已有内容：这一轮之前就有的节点、关系线、分组都不能修改、移动或删除，只能在它们下面新增；你这一轮新建的内容可以随意修改。");
    }
    return parts.length ? parts.join("\n") + "\n越界的操作会被拒绝。" : undefined;
  }
}

/** 没有指定范围时不限，但锁定的节点仍然不能动 */
export function makeGuard(store: BoardStore, bounds: AiBounds | undefined, roots: string[], view: string | undefined) {
  return new Guard(store, bounds ?? { reach: "all", protect: false }, roots, view);
}

const REACHES = new Set(["chat", "subtree", "board", "all"]);

/** 来自客户端的范围：不认识的当作不限 */
export function cleanBounds(v: unknown): AiBounds | undefined {
  const b = v as AiBounds | undefined;
  if (!b || typeof b !== "object" || !REACHES.has(b.reach)) return undefined;
  return { reach: b.reach, protect: !!b.protect };
}
