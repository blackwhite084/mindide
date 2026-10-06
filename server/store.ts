import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { nanoid } from "nanoid";
import type { AskAnswer, Board, BoardEdge, BoardGroup, BoardNode, ChatEntry, EdgePatch, EditField, GroupPatch, ServerMsg, Task, WidgetData } from "./types.ts";
import { cleanDigest, cleanState, cleanWidget, runHash } from "./widget.ts";
import { scopeOf, scopePath } from "./scope.ts";
import { findTemplate, widgetCode } from "./skills.ts";

type Listener = (msg: ServerMsg) => void;

/** 白板状态 + 持久化 + 变更广播 */
export class BoardStore {
  board: Board = { nodes: [], edges: [], groups: [], chat: [] };
  tasks = new Map<string, Task>();
  private listeners = new Set<Listener>();
  private saveTimer: NodeJS.Timeout | undefined;

  constructor(private file: string) {
    if (existsSync(file)) {
      const data = JSON.parse(readFileSync(file, "utf8"));
      if (data.board) this.board = normalizeBoard(data.board);
      for (const t of data.tasks ?? []) {
        if (t.status === "running") t.status = "aborted";
        this.tasks.set(t.id, t);
      }
    }
  }

  onMessage(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(msg: ServerMsg) {
    for (const fn of this.listeners) fn(msg);
    if (msg.type !== "queue" && msg.type !== "busy" && msg.type !== "history") this.scheduleSave();
  }

  private closed = false;

  /** 白板被删除时停止写盘 */
  close() {
    this.closed = true;
    clearTimeout(this.saveTimer);
    this.listeners.clear();
  }

  private scheduleSave() {
    if (this.closed) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 300);
  }

  /** 立即写盘（退出前调用） */
  flush() {
    if (this.closed) return;
    clearTimeout(this.saveTimer);
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify({ board: this.board, tasks: [...this.tasks.values()] }, null, 2));
  }

  get(id: string) {
    return this.board.nodes.find((n) => n.id === id);
  }

  /** 支持用 id 前缀查找，方便模型引用 */
  resolve(idOrPrefix: string) {
    return this.get(idOrPrefix) ?? this.board.nodes.find((n) => n.id.startsWith(idOrPrefix));
  }

  children(id: string | null) {
    const list = this.board.nodes.filter((n) => n.parentId === id);
    return id && this.get(id)?.ordered ? list.sort(byOrder) : list;
  }

  /** 所在主题（根节点） */
  rootOf(id: string) {
    let n = this.get(id);
    while (n?.parentId) {
      const p = this.get(n.parentId);
      if (!p) break;
      n = p;
    }
    return n;
  }

  /** 节点所在的分组：由它所在的主题决定 */
  groupOf(id: string) {
    return this.rootOf(id)?.groupId;
  }

  /** 节点所在的白板：子白板入口的 id，undefined 为主白板 */
  scopeOf(id: string) {
    return scopeOf(this.getFn, id);
  }

  private getFn = (id: string) => this.get(id);

  /** 节点是否在子白板 entry 里（含更深层） */
  isInside(id: string, entry: string) {
    return scopePath(this.getFn, this.scopeOf(id)).includes(entry);
  }

  /** 把 id（连同子树）放进 scope 会不会形成环：scope 本身在这棵子树里的某个子白板中 */
  private wouldNest(id: string, scope: string | undefined) {
    return scopePath(this.getFn, scope).some((s) => s === id || this.isDescendant(s, id));
  }

  /** 主题的 scope：在分组里时跟随分组；子节点不记 scope */
  private fixScope(node: BoardNode) {
    if (node.parentId) delete node.scope;
    else if (node.groupId) {
      const s = this.getGroup(node.groupId)?.scope;
      if (s) node.scope = s;
      else delete node.scope;
    } else if (node.scope && (!this.get(node.scope)?.subboard || this.wouldNest(node.id, node.scope))) delete node.scope;
    if (!node.scope) delete node.scope;
  }

  /** 让这个节点被锁定的节点：它自己或最近的锁定祖先 */
  lockedBy(id: string) {
    for (let n = this.get(id), i = 0; n && i < 10_000; n = n.parentId ? this.get(n.parentId) : undefined, i++) {
      if (n.locked) return n;
    }
    return undefined;
  }

  isDescendant(id: string, ancestorId: string): boolean {
    for (let n = this.get(id); n?.parentId; n = this.get(n.parentId)) {
      if (n.parentId === ancestorId) return true;
    }
    return false;
  }

  /** 所有标签及使用次数 */
  tagCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const n of this.board.nodes) for (const t of n.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
    return counts;
  }

  addRemoveTags(id: string, add: string[] = [], remove: string[] = []) {
    const node = this.get(id);
    if (!node) return;
    const drop = new Set(normalizeTags(remove));
    const tags = normalizeTags([...(node.tags ?? []), ...add]).filter((t) => !drop.has(t));
    if (tags.join("\n") === (node.tags ?? []).join("\n")) return node;
    return this.updateNode(id, { tags });
  }

  createNode(init: Partial<BoardNode>, animate = false): BoardNode {
    const now = Date.now();
    const node: BoardNode = {
      id: nanoid(8),
      kind: "note",
      title: "",
      summary: "",
      md: "",
      parentId: null,
      pinned: false,
      x: 0,
      y: 0,
      open: false,
      fold: false,
      createdAt: now,
      updatedAt: now,
      ...init,
    };
    if (!isSide(node.side)) delete node.side;
    if (node.tags) {
      node.tags = normalizeTags(node.tags);
      if (!node.tags.length) delete node.tags;
    }
    if (!(node.due = normalizeDue(node.due))) delete node.due;
    if (node.parentId && !this.get(node.parentId)) node.parentId = null;
    if (node.parentId || (node.groupId && !this.getGroup(node.groupId))) delete node.groupId;
    this.fixScope(node);
    this.board.nodes.push(node);
    this.emit({ type: "node:upsert", node, animate: animate ? "create" : undefined });
    return node;
  }

  updateNode(id: string, patch: Partial<Omit<BoardNode, "side">> & { side?: BoardNode["side"] | "auto" }) {
    const node = this.get(id);
    if (!node) return;
    if (patch.parentId !== undefined && patch.parentId !== null) {
      // 不能挂到自己或自己的子孙下面
      // 也不能挂进自己（或子孙）这个子白板里面
      if (
        patch.parentId === id ||
        this.isDescendant(patch.parentId, id) ||
        !this.get(patch.parentId) ||
        this.wouldNest(id, this.scopeOf(patch.parentId))
      ) {
        delete patch.parentId;
      }
    }
    if (patch.tags) patch.tags = normalizeTags(patch.tags);
    if ("due" in patch) patch.due = normalizeDue(patch.due);
    const groupBefore = this.groupOf(id);
    const scopeBefore = this.scopeOf(id);
    // 主题从树上断开时留在原来的分组和白板；挂到别的节点下则跟随新的主题
    if (patch.parentId === null && node.parentId) {
      if (!("groupId" in patch)) patch.groupId = groupBefore;
      if (!("scope" in patch)) patch.scope = scopeBefore;
    }
    const wasOrdered = !!node.ordered;
    Object.assign(node, patch, { updatedAt: Date.now() });
    if (!isSide(node.side)) delete node.side;
    if (!node.ordered) {
      delete node.ordered;
      for (const c of this.children(id)) {
        if (c.seq === undefined) continue;
        delete c.seq;
        this.emit({ type: "node:upsert", node: c });
      }
    } else if (!wasOrdered) {
      // 刚改成有序：按现在的先后固定下来
      this.children(id).sort(byOrder).forEach((c, i) => {
        c.seq = i;
        this.emit({ type: "node:upsert", node: c });
      });
    }
    if (node.tags && !node.tags.length) delete node.tags;
    if (!node.due) delete node.due;
    if (!node.subboard) delete node.subboard;
    if (!node.locked) delete node.locked;
    if (node.parentId || !node.groupId || !this.getGroup(node.groupId)) delete node.groupId;
    this.fixScope(node);
    // 换了分组或白板：原来固定的位置是相对旧位置的，不再有意义
    if (this.groupOf(id) !== groupBefore || this.scopeOf(id) !== scopeBefore) {
      if (patch.x === undefined) node.pinned = false;
      this.unpinDescendants(id);
    }
    this.emit({ type: "node:upsert", node });
    return node;
  }

  /** 按给定顺序重排有序节点的子节点（没列出的排在后面）；返回新的次序 */
  reorderChildren(id: string, ids: string[]) {
    const node = this.get(id);
    if (!node) return;
    const kids = this.children(id).sort(byOrder);
    const first = ids.map((i) => kids.find((c) => c.id === i)).filter((c): c is BoardNode => !!c);
    const rest = kids.filter((c) => !first.includes(c));
    [...new Set([...first, ...rest])].forEach((c, i) => {
      if (c.seq === i) return;
      c.seq = i;
      this.emit({ type: "node:upsert", node: c });
    });
    if (!node.ordered) this.updateNode(id, { ordered: true });
    return this.children(id).sort(byOrder);
  }

  private unpinDescendants(id: string) {
    for (const c of this.children(id)) {
      if (c.pinned) {
        c.pinned = false;
        this.emit({ type: "node:upsert", node: c });
      }
      this.unpinDescendants(c.id);
    }
  }

  /** 整体替换内容并触发前端的差异动画 */
  editNode(id: string, after: string, by: string, field: EditField = "md") {
    const node = this.get(id);
    if (!node) return;
    const before = node[field];
    if (before === after) return;
    node[field] = after;
    node.lastEdit = { field, before, after, at: Date.now(), by };
    node.updatedAt = Date.now();
    this.emit({ type: "node:edit", id, field, before, after, by });
    this.emit({ type: "node:upsert", node });
  }

  /** 删除节点，子节点上移到它的父节点下 */
  /** 连同子孙一起删除（从叶子开始删，没有需要挂回去的子节点）；连续的删除在撤销里算一步 */
  deleteSubtree(id: string) {
    for (const c of this.children(id)) this.deleteSubtree(c.id);
    this.deleteNode(id);
  }

  deleteNode(id: string) {
    const node = this.get(id);
    if (!node) return;
    // 子白板的入口：里面的内容先放回这一层
    if (node.subboard) this.dissolveSubboard(id);
    for (const c of this.children(id)) this.updateNode(c.id, { parentId: node.parentId });
    this.board.nodes = this.board.nodes.filter((n) => n.id !== id);
    const removed = this.board.edges.filter((e) => e.source === id || e.target === id);
    this.board.edges = this.board.edges.filter((e) => e.source !== id && e.target !== id);
    for (const e of removed) this.emit({ type: "edge:delete", id: e.id });
    this.emit({ type: "node:delete", id });
  }

  // ---------- 分组 ----------

  getGroup(id: string) {
    return this.board.groups.find((g) => g.id === id);
  }

  resolveGroup(idOrPrefix: string) {
    return this.getGroup(idOrPrefix) ?? this.board.groups.find((g) => g.id.startsWith(idOrPrefix));
  }

  /** 新建分组并装入节点；pos 给出时分组固定在那里，否则参与自动排列 */
  createGroup(init: { id?: string; title: string; nodeIds?: string[]; pos?: { x: number; y: number }; scope?: string }): BoardGroup {
    const ids = this.topMost(init.nodeIds ?? []);
    // 分组建在成员所在的白板上；空分组建在指定的白板上
    const scope = ids.length ? this.scopeOf(ids[0]) : init.scope && this.get(init.scope)?.subboard ? init.scope : undefined;
    // 自动排列时放在成员原来所在主题的位置上，而不是排到最后
    const orders = ids.map((id) => this.rootOf(id)!.createdAt);
    const now = Date.now();
    const group: BoardGroup = {
      id: init.id && !this.getGroup(init.id) ? init.id : nanoid(8),
      title: init.title,
      x: init.pos?.x ?? 0,
      y: init.pos?.y ?? 0,
      pinned: !!init.pos,
      fold: false,
      order: orders.length ? Math.min(...orders) - 0.5 : now,
      ...(scope ? { scope } : {}),
      createdAt: now,
    };
    this.board.groups.push(group);
    this.emit({ type: "group:upsert", group });
    for (const id of ids) this.moveToGroup(id, group.id);
    return group;
  }

  updateGroup(id: string, patch: GroupPatch) {
    const group = this.getGroup(id);
    if (!group) return;
    Object.assign(group, stripUndefined(patch));
    this.emit({ type: "group:upsert", group });
    return group;
  }

  /** withContent：连同里面的卡片一起删除；否则解散，主题变成未分组的 */
  deleteGroup(id: string, withContent = false) {
    if (!this.getGroup(id)) return;
    if (withContent) {
      const ids = new Set(this.board.nodes.filter((n) => this.groupOf(n.id) === id).map((n) => n.id));
      // 分组里的子白板连同里面的内容一起删
      for (const n of this.board.nodes) {
        if (scopePath(this.getFn, this.scopeOf(n.id)).some((s) => ids.has(s))) ids.add(n.id);
      }
      for (const g of this.board.groups.filter((g) => g.scope && ids.has(g.scope))) {
        this.board.groups = this.board.groups.filter((x) => x.id !== g.id);
        this.emit({ type: "group:delete", id: g.id });
      }
      const removed = this.board.edges.filter((e) => ids.has(e.source) || ids.has(e.target));
      this.board.nodes = this.board.nodes.filter((n) => !ids.has(n.id));
      this.board.edges = this.board.edges.filter((e) => !ids.has(e.source) && !ids.has(e.target));
      for (const e of removed) this.emit({ type: "edge:delete", id: e.id });
      for (const nid of ids) this.emit({ type: "node:delete", id: nid });
    } else {
      for (const n of this.board.nodes.filter((n) => !n.parentId && n.groupId === id)) this.moveToGroup(n.id, null);
    }
    this.board.groups = this.board.groups.filter((g) => g.id !== id);
    this.emit({ type: "group:delete", id });
  }

  /**
   * 把节点（连同子树）移到分组里（null 为不分组）。分组只装完整的主题，
   * 所以非主题会从原树上断开；跨分组时留一条关系线指回原来的父节点。
   */
  moveToGroup(id: string, groupId: string | null, pos?: { x: number; y: number }) {
    const node = this.get(id);
    if (!node || (groupId && !this.getGroup(groupId))) return;
    const oldParent = node.parentId;
    this.updateNode(id, {
      parentId: null,
      groupId: groupId ?? undefined,
      ...(pos ? { x: pos.x, y: pos.y, pinned: true } : { pinned: false }),
    });
    if (oldParent && this.groupOf(oldParent) !== (groupId ?? undefined)) this.addEdge(id, oldParent, { label: "来自" });
    return node;
  }

  // ---------- 子白板 ----------

  /**
   * 把节点（连同子树）作为主题移到某个白板（undefined 为主白板）。
   * 非主题会从原树上断开；link 时留一条关系线指回原来的父节点。
   */
  moveToScope(id: string, scope: string | undefined, link = true) {
    const node = this.get(id);
    if (!node) return;
    if (scope && (!this.get(scope)?.subboard || this.wouldNest(id, scope))) return;
    const oldParent = node.parentId;
    this.updateNode(id, { parentId: null, groupId: undefined, scope, pinned: false });
    if (link && oldParent && this.scopeOf(oldParent) !== scope) this.addEdge(id, oldParent, { label: "来自" });
    return node;
  }

  /** 新建子白板：入口卡片放在这些节点原来的位置（同一个父节点下则挂在它下面），节点成为里面的主题 */
  createSubboard(init: { id?: string; title: string; nodeIds: string[] }) {
    const nodes = this.topMost(init.nodeIds).map((id) => this.get(id)!);
    if (!nodes.length) return;
    const first = nodes[0];
    const parentId = nodes.every((n) => n.parentId === first.parentId) ? first.parentId : null;
    const entry = this.createNode({
      ...(init.id && !this.get(init.id) ? { id: init.id } : {}),
      title: init.title,
      subboard: true,
      parentId,
      ...(parentId ? {} : { groupId: this.groupOf(first.id), scope: this.scopeOf(first.id) }),
      // 排在这些节点原来的位置
      createdAt: Math.min(...nodes.map((n) => n.createdAt)) - 0.5,
    });
    for (const n of nodes) this.moveToScope(n.id, entry.id, n.parentId !== parentId);
    return entry;
  }

  /** 把节点转为子白板：它的子节点成为里面的主题 */
  convertToSubboard(id: string) {
    const node = this.get(id);
    if (!node || node.subboard) return;
    this.updateNode(id, { subboard: true, fold: false });
    for (const c of this.children(id)) this.updateNode(c.id, { parentId: null, groupId: undefined, scope: id, pinned: false });
    return node;
  }

  /** 解散子白板：里面的分组移到上一层，未分组的主题挂回入口卡片下（转为子白板的逆操作） */
  dissolveSubboard(id: string) {
    const node = this.get(id);
    if (!node?.subboard) return;
    const outer = this.scopeOf(id);
    for (const g of this.board.groups.filter((g) => g.scope === id)) {
      if (outer) g.scope = outer;
      else delete g.scope;
      g.pinned = false;
      this.emit({ type: "group:upsert", group: g });
    }
    for (const n of this.board.nodes.filter((n) => !n.parentId && n.scope === id)) {
      if (n.groupId) this.updateNode(n.id, {});
      else this.updateNode(n.id, { parentId: id, pinned: false });
    }
    this.updateNode(id, { subboard: undefined });
    return node;
  }

  /** 子白板里（含更深层）的卡片数 */
  subboardSize(id: string) {
    return this.board.nodes.filter((n) => this.isInside(n.id, id)).length;
  }

  /** 白板的路径名，例如「主白板 › 调研 › 竞品」 */
  scopeName(scope: string | undefined) {
    return ["主白板", ...scopePath(this.getFn, scope).map((s) => this.get(s)?.title || "未命名")].join(" › ");
  }

  /** 去掉祖先也在列表里的节点 */
  private topMost(ids: string[]) {
    const set = new Set(ids.map((id) => this.resolve(id)?.id).filter(Boolean) as string[]);
    return [...set].filter((id) => ![...set].some((a) => a !== id && this.isDescendant(id, a)));
  }

  findEdge(a: string, b: string) {
    return this.board.edges.find((e) => (e.source === a && e.target === b) || (e.source === b && e.target === a));
  }

  addEdge(source: string, target: string, patch: EdgePatch = {}): BoardEdge | undefined {
    if (source === target || !this.get(source) || !this.get(target)) return;
    const exists = this.findEdge(source, target);
    if (exists) {
      // 已有关系：按新的方向理解，更新文字和箭头
      if (exists.source !== source) {
        [exists.source, exists.target] = [exists.target, exists.source];
        [exists.label, exists.reverseLabel] = [exists.reverseLabel, exists.label];
      }
      return this.updateEdge(exists.id, patch);
    }
    const edge: BoardEdge = { id: nanoid(8), source, target, dir: "forward", ...stripUndefined(patch) };
    this.board.edges.push(edge);
    this.emit({ type: "edge:add", edge });
    return edge;
  }

  reverseEdge(id: string) {
    const edge = this.board.edges.find((e) => e.id === id);
    if (!edge) return;
    [edge.source, edge.target] = [edge.target, edge.source];
    if (edge.dir === "both") [edge.label, edge.reverseLabel] = [edge.reverseLabel, edge.label];
    this.emit({ type: "edge:add", edge });
  }

  updateEdge(id: string, patch: EdgePatch) {
    const edge = this.board.edges.find((e) => e.id === id);
    if (!edge) return;
    Object.assign(edge, stripUndefined(patch));
    if (edge.dir !== "both" || !edge.reverseLabel) delete edge.reverseLabel;
    if (!edge.label) delete edge.label;
    this.emit({ type: "edge:add", edge });
    return edge;
  }

  deleteEdge(id: string) {
    this.board.edges = this.board.edges.filter((e) => e.id !== id);
    this.emit({ type: "edge:delete", id });
  }

  // ---------- 对话记录 ----------

  addChat(init: Omit<ChatEntry, "id" | "at">): ChatEntry {
    const entry: ChatEntry = { id: nanoid(8), at: Date.now(), ...init };
    this.board.chat.push(entry);
    this.emit({ type: "chat:upsert", entry });
    return entry;
  }

  getChat(id: string) {
    return this.board.chat.find((c) => c.id === id);
  }

  updateChat(id: string, patch: Partial<ChatEntry>) {
    const entry = this.getChat(id);
    if (!entry) return;
    Object.assign(entry, patch);
    this.emit({ type: "chat:upsert", entry });
  }

  appendChat(id: string, delta: string, field: "text" | "thinking" = "text") {
    const entry = this.getChat(id);
    if (!entry) return;
    entry[field] = (entry[field] ?? "") + delta;
    this.emit({ type: "chat:delta", id, delta, field });
  }

  replaceChat(chat: ChatEntry[]) {
    this.board.chat = chat;
    this.emit({ type: "chat:replace", chat });
  }

  replaceBoard(board: Board) {
    this.board = normalizeBoard(board);
    this.emit({ type: "board:replace", board: this.board });
  }

  /** 导入一组节点和关系；merge 时重新分配 id，避免和现有节点冲突 */
  importNodes(
    mode: "replace" | "merge",
    nodes: (Pick<BoardNode, "id" | "title" | "summary" | "md" | "parentId" | "kind" | "tags" | "side"> & Partial<Pick<BoardNode, "subboard" | "scope" | "widget" | "due">>)[],
    edges: Pick<BoardEdge, "source" | "target" | "dir" | "label" | "reverseLabel">[],
    parentId: string | null = null,
  ) {
    const idMap = new Map<string, string>();
    for (const n of nodes) idMap.set(n.id, mode === "replace" ? n.id : nanoid(8));
    const now = Date.now();
    const imported: BoardNode[] = nodes.map((n, i) => ({
      id: idMap.get(n.id)!,
      kind: n.kind === "task" || n.kind === "widget" ? n.kind : "note",
      title: n.title ?? "",
      summary: n.summary ?? "",
      md: n.md ?? "",
      ...(isSide(n.side) ? { side: n.side } : {}),
      ...(Array.isArray(n.tags) && normalizeTags(n.tags).length ? { tags: normalizeTags(n.tags) } : {}),
      ...(normalizeDue(n.due) ? { due: normalizeDue(n.due) } : {}),
      ...(n.subboard ? { subboard: true } : {}),
      ...(n.kind === "widget" ? stripUndefined({ widget: cleanWidget(n.widget) }) : {}),
      // 子白板里的主题保持在子白板里；其余顶层节点按导入方式挂载
      ...(n.scope && idMap.has(n.scope) ? { scope: idMap.get(n.scope)! } : {}),
      parentId:
        n.parentId && idMap.has(n.parentId)
          ? idMap.get(n.parentId)!
          : mode === "merge" && !(n.scope && idMap.has(n.scope))
            ? parentId
            : null,
      pinned: false,
      x: 0,
      y: 0,
      open: false,
      fold: false,
      // 保持原有顺序（布局按创建时间排兄弟节点）
      createdAt: now + i,
      updatedAt: now,
    }));
    const importedEdges: BoardEdge[] = edges
      .filter((e) => idMap.has(e.source) && idMap.has(e.target))
      .map((e) => ({
        id: nanoid(8),
        source: idMap.get(e.source)!,
        target: idMap.get(e.target)!,
        dir: e.dir ?? "forward",
        ...stripUndefined({ label: e.label || undefined, reverseLabel: e.reverseLabel || undefined }),
      }));
    if (mode === "replace") {
      this.replaceBoard({ nodes: imported, edges: importedEdges, groups: [], chat: this.board.chat });
    } else {
      this.replaceBoard({
        nodes: [...this.board.nodes, ...imported],
        edges: [...this.board.edges, ...importedEdges],
        groups: this.board.groups,
        chat: this.board.chat,
      });
    }
    return imported.find((n) => !n.scope && (!n.parentId || n.parentId === parentId))?.id;
  }

  upsertTask(task: Task) {
    this.tasks.set(task.id, task);
    this.emit({ type: "task:upsert", task });
  }

  // ---------- 组件状态（持久化，不算内容编辑） ----------

  /**
   * 写组件状态：state 整体替换（组件运行时写入）或浅合并（stateMerge，模型写入，值为 null 删除该键）；
   * props 是模板组件已经校验过的完整参数。出错时抛出说明；没有变化则不广播
   */
  setWidget(
    id: string,
    { state, stateMerge, digest, props }: { state?: unknown; stateMerge?: Record<string, unknown>; digest?: string; props?: Record<string, unknown> },
  ) {
    const node = this.get(id);
    if (!node || node.kind !== "widget") throw new Error(`节点 ${id} 不是组件`);
    const next: WidgetData = { ...node.widget };
    if (props) next.props = props;
    if (stateMerge) {
      const merged: Record<string, unknown> = { ...next.state };
      for (const [k, v] of Object.entries(stateMerge)) {
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      state = merged;
    }
    if (state !== undefined) {
      const r = cleanState(state);
      if ("error" in r) throw new Error(r.error);
      next.state = r.state;
      if (!Object.keys(next.state).length) delete next.state;
    }
    if (digest !== undefined) {
      next.digest = cleanDigest(digest);
      if (!next.digest) delete next.digest;
    }
    if (JSON.stringify(next) === JSON.stringify(node.widget ?? {})) return node;
    if (Object.keys(next).length) node.widget = next;
    else delete node.widget;
    node.updatedAt = Date.now();
    this.emit({ type: "node:upsert", node });
    return node;
  }

  /** 模板组件转为自定义组件：代码复制进 md，去掉 ref；参数和状态保留 */
  ejectWidget(id: string) {
    const node = this.get(id);
    const ref = node?.kind === "widget" ? node.widget?.ref : undefined;
    if (!node || !ref) throw new Error(`节点 ${id} 不是模板组件`);
    const t = findTemplate(ref);
    if (!t) throw new Error(`找不到组件模板 ${ref}`);
    const { ref: _ref, ...rest } = node.widget!;
    node.md = t.code;
    node.widget = rest;
    node.updatedAt = Date.now();
    this.emit({ type: "node:upsert", node });
    return node;
  }

  // ---------- 组件运行结果（前端上报，不持久化） ----------

  private widgetStatus = new Map<string, { hash: string; error: string | null }>();
  private widgetWaiters = new Set<() => void>();

  reportWidget(id: string, hash: string, error: string | null) {
    this.widgetStatus.set(id, { hash, error });
    for (const fn of this.widgetWaiters) fn();
  }

  /** 当前这版代码的运行结果；还没有前端运行过则为 undefined */
  widgetResult(id: string) {
    const node = this.get(id);
    const s = this.widgetStatus.get(id);
    return node && s && s.hash === runHash(widgetCode(node), node.widget) ? s : undefined;
  }

  /** 等前端跑完当前这版代码（超时返回 undefined，例如没有打开白板） */
  waitWidget(id: string, timeoutMs = 6000) {
    return new Promise<{ error: string | null } | undefined>((resolve) => {
      const check = () => {
        const s = this.widgetResult(id);
        if (!s) return;
        done();
        resolve(s);
      };
      const done = () => {
        clearTimeout(timer);
        this.widgetWaiters.delete(check);
      };
      const timer = setTimeout(() => {
        done();
        resolve(undefined);
      }, timeoutMs);
      this.widgetWaiters.add(check);
      check();
    });
  }

  // ---------- ask_user 的回答（不持久化） ----------

  private askWaiters = new Map<string, (answers: AskAnswer[] | null) => void>();
  /** 工具开始执行前就收到的回答（流式生成时问题已经显示出来了） */
  private earlyAnswers = new Map<string, AskAnswer[] | null>();

  answerAsk(id: string, answers: AskAnswer[] | null) {
    const fn = this.askWaiters.get(id);
    if (fn) fn(answers);
    else this.earlyAnswers.set(id, answers);
  }

  /** 等用户回答（id 是工具调用 id）；中止时抛错 */
  waitAnswer(id: string, signal?: AbortSignal) {
    return new Promise<AskAnswer[] | null>((resolve, reject) => {
      if (this.earlyAnswers.has(id)) {
        const early = this.earlyAnswers.get(id)!;
        this.earlyAnswers.delete(id);
        return resolve(early);
      }
      const onAbort = () => {
        this.askWaiters.delete(id);
        reject(new Error("提问已取消"));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.askWaiters.set(id, (answers) => {
        this.askWaiters.delete(id);
        signal?.removeEventListener("abort", onAbort);
        resolve(answers);
      });
    });
  }

  /** 带某个标签的节点（平铺，注明所在的父节点） */
  private taggedOutline(tag: string) {
    const hits = this.board.nodes.filter((n) => n.tags?.includes(tag));
    if (!hits.length) return `(没有带 #${tag} 标签的节点)`;
    return hits
      .map((n) => {
        const summary = outlineSummary(n);
        const parent = n.parentId ? this.get(n.parentId) : undefined;
        const scope = this.scopeOf(n.id);
        return `- [${n.id}] ${n.title || "(无标题)"}${summary ? ` — ${summary}` : ""}${tagText(n)}${parent ? `（属于 [${parent.id}] ${parent.title || "(无标题)"}）` : "（主题）"}${scope ? `〔在 ${this.scopeName(scope)}〕` : ""}`;
      })
      .join("\n");
  }

  /** 给模型看的思维树（缩进表示层级） */
  outline(maxNodes = 150, tag?: string) {
    if (!this.board.nodes.length) return "(白板为空)";
    if (tag) return this.taggedOutline(normalizeTags([tag])[0] ?? tag);
    const lines: string[] = [];
    const entries: BoardNode[] = [];
    const walk = (list: BoardNode[], depth: number) => {
      for (const n of list) {
        if (lines.length >= maxNodes) return;
        const summary = outlineSummary(n);
        const tag = n.kind === "widget" ? (n.widget?.ref ? `[组件 ${n.widget.ref}] ` : "[组件] ") : n.subboard ? "[子白板] " : "";
        const inside = n.subboard ? `（入口卡片，里面 ${this.subboardSize(n.id)} 张卡片，见下方「子白板 [${n.id}]」）` : "";
        if (n.subboard) entries.push(n);
        lines.push(`${"  ".repeat(depth)}- [${n.id}] ${tag}${n.title || "(无标题)"}${summary ? ` — ${summary}` : ""}${tagText(n)}${inside}`);
        walk(this.children(n.id), depth + 1);
      }
    };
    /** 一块白板（主白板或某个子白板）上的主题，有分组时按分组分段 */
    const section = (scope: string | undefined) => {
      const roots = this.children(null).filter((n) => n.scope === scope);
      const groups = this.board.groups.filter((g) => g.scope === scope);
      if (!groups.length) {
        if (roots.length) walk(roots, 0);
        else lines.push("(空)");
        return;
      }
      for (const g of groups) {
        lines.push(`## 分组 [${g.id}] ${g.title || "(未命名)"}${g.fold ? "（已折叠）" : ""}`);
        const members = roots.filter((n) => n.groupId === g.id);
        if (members.length) walk(members, 0);
        else lines.push("(空)");
      }
      const rest = roots.filter((n) => !n.groupId);
      if (rest.length) {
        lines.push("## 未分组");
        walk(rest, 0);
      }
    };
    const nested = this.board.nodes.some((n) => n.subboard);
    if (nested) lines.push("# 主白板");
    section(undefined);
    // 子白板按发现的顺序（由外到内）逐个列出
    for (let i = 0; i < entries.length && lines.length < maxNodes; i++) {
      const e = entries[i];
      lines.push("", `# 子白板 [${e.id}] ${e.title || "(未命名)"}（位置：${this.scopeName(e.id)}）`);
      section(e.id);
    }
    const counts = this.tagCounts();
    if (counts.size) lines.push("", "标签（优先复用已有标签）：" + [...counts].map(([t, c]) => `#${t}(${c})`).join(" "));
    if (this.board.edges.length) {
      lines.push("", "关系：");
      for (const e of this.board.edges) {
        const arrow = e.dir === "both" ? "↔" : e.dir === "none" ? "—" : "→";
        const text = [e.label, e.reverseLabel].filter(Boolean).join(" / ");
        lines.push(`- ${e.source} ${arrow} ${e.target}${text ? `：${text}` : ""}`);
      }
    }
    return lines.join("\n");
  }
}

/** 有序子节点的次序：先按 seq，没有 seq 的（新加的）排在后面按创建时间 */
const byOrder = (a: BoardNode, b: BoardNode) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || a.createdAt - b.createdAt;

const isSide = (s: unknown): s is "left" | "right" | "bottom" => s === "left" || s === "right" || s === "bottom";

/** 节点日期：只认 YYYY-MM-DD（也接受 2026-1-5、2026/1/5 这类写法），不合法的当作没有 */
export function normalizeDue(due: unknown): string | undefined {
  if (typeof due !== "string") return;
  const m = due.trim().match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (!m) return;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  if (date.getMonth() !== mo - 1 || date.getDate() !== d) return;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function normalizeTags(tags: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of tags) {
    const t = String(raw).replace(/^#+/, "").replace(/\s+/g, " ").trim().slice(0, 20);
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 8);
}

const SIDE_TEXT = { left: "{左}", right: "{右}", bottom: "{下}" };
const tagText = (n: BoardNode) => (n.locked ? " {🔒锁定}" : "") + (n.ordered ? " {子节点有序}" : "") + (n.due ? ` {日期 ${n.due}}` : "") + (n.parentId && n.side ? ` ${SIDE_TEXT[n.side]}` : "") + (n.tags?.length ? " " + n.tags.map((t) => `#${t}`).join(" ") : "");

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function normalizeBoard(board: Partial<Board>): Board {
  const nodes = (board.nodes ?? []).filter((n: any) => !n.draft).map((n: any) => ({
    kind: "note",
    summary: "",
    parentId: null,
    pinned: false,
    open: false,
    fold: false,
    ...n,
    x: n.x ?? 0,
    y: n.y ?? 0,
  }));
  const edges = (board.edges ?? []).map((e: any) => ({ dir: "forward", ...e }));
  const groups: BoardGroup[] = (board.groups ?? []).map((g: any) => ({
    title: "",
    x: 0,
    y: 0,
    pinned: false,
    fold: false,
    order: g.createdAt ?? 0,
    ...g,
  }));
  const groupIds = new Set(groups.map((g) => g.id));
  for (const n of nodes) if (n.groupId && (n.parentId || !groupIds.has(n.groupId))) delete n.groupId;
  // 子白板：scope 必须指向存在的入口卡片；分组里的主题跟随分组
  const entries = new Set(nodes.filter((n: BoardNode) => n.subboard).map((n: BoardNode) => n.id));
  for (const g of groups) if (g.scope && !entries.has(g.scope)) delete g.scope;
  const groupScope = new Map(groups.map((g) => [g.id, g.scope]));
  for (const n of nodes) {
    const scope = n.parentId ? undefined : n.groupId ? groupScope.get(n.groupId) : entries.has(n.scope) ? n.scope : undefined;
    if (scope) n.scope = scope;
    else delete n.scope;
  }
  return { nodes, edges, groups, chat: board.chat ?? [] };
}

export function firstLine(md: string, max = 40) {
  const line = md.split("\n").find((l) => l.trim()) ?? "";
  const s = line.replace(/^[#>\-*\d.\s]+/, "").replace(/\*\*/g, "").trim();
  return s.length > max ? s.slice(0, max) + "…" : s;
}

/** 思维树里一行的摘要；组件附上它对自己状态的描述 */
function outlineSummary(n: BoardNode) {
  if (n.kind !== "widget") return n.summary || firstLine(n.md, 50);
  const digest = n.widget?.digest ? `〔状态：${n.widget.digest}〕` : "";
  return [n.summary, digest].filter(Boolean).join(" ");
}
