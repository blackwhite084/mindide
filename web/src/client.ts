import type {
  Board,
  BoardMeta,
  SpaceMeta,
  ModelInfo,
  SkillInfo,
  CommandInfo,
  Source,
  ThinkingLevel,
  BoardEdge,
  BoardGroup,
  BoardNode,
  Change,
  ChatEntry,
  ClientMsg,
  ConversationMeta,
  GroupPatch,
  NodePatch,
  QueueState,
  ServerMsg,
  Task,
  VersionMeta,
  WidgetWrite,
} from "../../server/types.ts";
import { animator } from "./animator.ts";
import { ui } from "./ui.ts";
import { scopeOf } from "../../server/scope.ts";

export interface ClientState {
  connected: boolean;
  nodes: Map<string, BoardNode>;
  edges: Map<string, BoardEdge>;
  groups: Map<string, BoardGroup>;
  chat: ChatEntry[];
  /** 这块白板上的所有对话，current 是正在进行的 */
  conversations: ConversationMeta[];
  conversation: string | null;
  tasks: Map<string, Task>;
  queue: QueueState;
  busy: boolean;
  /** 可撤销 / 可重做的步数 */
  history: { undo: number; redo: number };
  errors: { id: number; message: string }[];
  versions: VersionMeta[];
  head: string | null;
  boards: BoardMeta[];
  spaces: SpaceMeta[];
  board: string;
  skills: SkillInfo[];
  commands: CommandInfo[];
  /** 正在看的子白板（入口节点 id），null 为主白板；只在本地，按白板记住 */
  view: string | null;
  /** 按标签筛选（只在本地）：不匹配的节点变淡 */
  tagFilter: string | null;
  models: ModelInfo[];
  model: string | null;
  thinking: ThinkingLevel;
  sources: Source[];
  /** 用过的本地目录（全局记忆） */
  recentDirs: { path: string; name: string; lastUsed: number }[];
  /** 正在对比的历史版本 */
  compare: { id: string; label: string; board: Board } | null;
  /** 最近一次请求的节点修改记录，新的在前 */
  changes: { id: string; list: Change[] } | null;
}

type Listener = () => void;

class Client {
  state: ClientState = {
    connected: false,
    nodes: new Map(),
    edges: new Map(),
    groups: new Map(),
    chat: [],
    conversations: [],
    conversation: null,
    tasks: new Map(),
    queue: { steering: [], followUp: [] },
    busy: false,
    history: { undo: 0, redo: 0 },
    errors: [],
    versions: [],
    head: null,
    boards: [],
    spaces: [],
    board: "",
    skills: [],
    commands: [],
    tagFilter: null,
    view: null,
    models: [],
    model: null,
    thinking: "low",
    sources: [],
    compare: null,
    changes: null,
    recentDirs: [],
  };
  private listeners = new Set<Listener>();
  private ws: WebSocket | undefined;
  private outbox: ClientMsg[] = [];
  /** 新建后需要立即进入编辑状态的节点 */
  editRequest: string | undefined;
  /** 切到另一块白板后要定位的节点 */
  private pendingFocus: { board: string; node: string } | undefined;
  /** 等待服务端回复的组件写操作 */
  private widgetCalls = new Map<string, { resolve: (r?: string) => void; reject: (e: Error) => void }>();
  private widgetSeq = 0;

  connect() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.set({ connected: true });
      for (const m of this.outbox.splice(0)) ws.send(JSON.stringify(m));
    };
    ws.onclose = () => {
      this.set({ connected: false });
      setTimeout(() => this.connect(), 1000);
    };
    ws.onmessage = (ev) => this.receive(JSON.parse(ev.data));
  }

  send(msg: ClientMsg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
    else this.outbox.push(msg);
  }

  subscribe = (fn: Listener) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = () => this.state;

  private set(patch: Partial<ClientState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  private receive(msg: ServerMsg) {
    const s = this.state;
    switch (msg.type) {
      case "snapshot":
        animator.reset();
        this.set({ compare: null });
        this.loadBoard(msg.board);
        this.set({ tasks: new Map(msg.tasks.map((t) => [t.id, t])), queue: msg.queue, busy: msg.busy });
        this.consumeFocus();
        break;
      case "board:replace":
        animator.reset();
        this.set({ compare: null });
        this.loadBoard(msg.board);
        break;
      case "widget:reply": {
        const call = this.widgetCalls.get(msg.req);
        this.widgetCalls.delete(msg.req);
        if (msg.ok) call?.resolve(msg.result);
        else call?.reject(new Error(msg.error ?? "操作失败"));
        break;
      }
      case "changes":
        this.set({ changes: { id: msg.id, list: msg.changes } });
        break;
      case "version:board": {
        const meta = s.versions.find((v) => v.id === msg.id);
        this.set({ compare: { id: msg.id, label: meta?.label ?? "历史版本", board: msg.board } });
        break;
      }
      case "recentDirs":
        this.set({ recentDirs: msg.dirs });
        break;
      case "sources":
        this.set({ sources: msg.sources });
        break;
      case "boards":
        if (msg.current !== s.board) this.set({ view: loadView(msg.current) });
        this.set({ boards: msg.boards, spaces: msg.spaces, board: msg.current });
        break;
      case "skills":
        this.set({ skills: msg.skills });
        break;
      case "commands":
        this.set({ commands: msg.commands });
        break;
      case "models":
        this.set({ models: msg.models, model: msg.current, thinking: msg.thinking });
        break;
      case "versions":
        this.set({ versions: msg.versions, head: msg.head });
        break;
      case "node:upsert": {
        const nodes = new Map(s.nodes);
        const isNew = !nodes.has(msg.node.id);
        nodes.set(msg.node.id, msg.node);
        this.set({ nodes });
        if (msg.node.id === s.view) this.fixView();
        // 草稿节点出现时镜头顺带跟过去（已在视野内则不动）
        if (isNew && msg.node.draft) animator.focus?.(msg.node.id);
        if (isNew && msg.animate === "create") {
          animator.enqueue(msg.node.id, "summary", "", summaryOf(msg.node), "AI", "create");
        }
        break;
      }
      case "node:edit":
        // 组件代码的改动不逐字播放，直接重新运行
        if (msg.field === "md" && s.nodes.get(msg.id)?.kind === "widget") break;
        animator.enqueue(msg.id, msg.field ?? "md", msg.before, msg.after, msg.by);
        break;
      case "node:delete": {
        const nodes = new Map(s.nodes);
        nodes.delete(msg.id);
        this.set({ nodes });
        if (msg.id === s.view) this.fixView();
        break;
      }
      case "edge:add": {
        const edges = new Map(s.edges);
        edges.set(msg.edge.id, msg.edge);
        this.set({ edges });
        break;
      }
      case "edge:delete": {
        const edges = new Map(s.edges);
        edges.delete(msg.id);
        this.set({ edges });
        break;
      }
      case "group:upsert": {
        const groups = new Map(s.groups);
        groups.set(msg.group.id, msg.group);
        this.set({ groups });
        break;
      }
      case "group:delete": {
        const groups = new Map(s.groups);
        groups.delete(msg.id);
        this.set({ groups });
        break;
      }
      case "chat:upsert": {
        const i = s.chat.findIndex((c) => c.id === msg.entry.id);
        const chat = i >= 0 ? s.chat.map((c, j) => (j === i ? msg.entry : c)) : [...s.chat, msg.entry];
        this.set({ chat });
        break;
      }
      case "chat:replace":
        this.set({ chat: msg.chat });
        break;
      case "conversations":
        this.set({ conversations: msg.conversations, conversation: msg.current });
        break;
      case "chat:delta": {
        const field = msg.field ?? "text";
        this.set({ chat: s.chat.map((c) => (c.id === msg.id ? { ...c, [field]: (c[field] ?? "") + msg.delta } : c)) });
        break;
      }
      case "queue":
        this.set({ queue: msg.queue });
        break;
      case "busy":
        this.set({ busy: msg.busy });
        break;
      case "history":
        this.set({ history: { undo: msg.undo, redo: msg.redo } });
        break;
      case "task:upsert": {
        const tasks = new Map(s.tasks);
        tasks.set(msg.task.id, msg.task);
        this.set({ tasks });
        break;
      }
      case "task:delta": {
        const t = s.tasks.get(msg.id);
        if (!t) break;
        const tasks = new Map(s.tasks);
        tasks.set(t.id, { ...t, log: t.log + msg.delta });
        this.set({ tasks });
        break;
      }
      case "error": {
        const id = Date.now() + Math.random();
        this.set({ errors: [...s.errors, { id, message: msg.message }] });
        setTimeout(() => this.set({ errors: this.state.errors.filter((e) => e.id !== id) }), 6000);
        break;
      }
    }
  }

  private loadBoard(board: Board) {
    this.set({
      nodes: new Map(board.nodes.map((n) => [n.id, n])),
      edges: new Map(board.edges.map((e) => [e.id, e])),
      groups: new Map((board.groups ?? []).map((g) => [g.id, g])),
      chat: board.chat ?? [],
    });
    this.fixView();
  }

  /** 打开一块白板，node：打开后定位到的节点 */
  openBoard(board: string, node?: string) {
    if (board === this.state.board) {
      if (node) ui.focusNode(node);
      return;
    }
    this.pendingFocus = node ? { board, node } : undefined;
    this.send({ type: "boards:switch", id: board });
  }

  /** 白板内容到了以后定位；等切换白板时的「看全局」镜头先走完 */
  private consumeFocus() {
    const f = this.pendingFocus;
    if (!f || f.board !== this.state.board) return;
    this.pendingFocus = undefined;
    if (this.state.nodes.has(f.node)) setTimeout(() => ui.focusNode(f.node), 450);
  }

  /** 进入子白板（null 回到主白板） */
  setView(view: string | null) {
    if (view && !this.state.nodes.get(view)?.subboard) view = null;
    if (view === this.state.view) return;
    try {
      localStorage.setItem(`view:${this.state.board}`, view ?? "");
    } catch {}
    this.set({ view });
  }

  /** 正在看的子白板被解散或删除了：退到它所在的那一层 */
  private fixView() {
    const v = this.state.view;
    if (!v || this.state.nodes.get(v)?.subboard) return;
    const get = (id: string) => this.state.nodes.get(id);
    this.setView(get(v) ? (scopeOf(get, v) ?? null) : null);
  }

  /** 本地立即更新并同步给服务端（避免拖动、折叠等操作等待往返） */
  setTagFilter(tag: string | null) {
    this.set({ tagFilter: tag });
  }

  /** 发一个组件请求，等服务端的 widget:reply */
  private widgetRequest(msg: (req: string) => ClientMsg): Promise<string | undefined> {
    const req = `${Date.now().toString(36)}-${++this.widgetSeq}`;
    return new Promise((resolve, reject) => {
      this.widgetCalls.set(req, { resolve, reject });
      this.send(msg(req));
      setTimeout(() => {
        if (!this.widgetCalls.delete(req)) return;
        reject(new Error("服务端没有响应"));
      }, 10_000);
    });
  }

  /** 模板组件修改自己的子树；服务端检查权限，失败时 reject */
  widgetWrite(id: string, write: WidgetWrite) {
    return this.widgetRequest((req) => ({ type: "widget:write", id, req, write }));
  }

  /** 手动插入模板组件：挂在 parentId 下，或作为新主题放在 pos；返回新节点 id，参数不合法时 reject */
  widgetInsert(template: string, props: Record<string, unknown>, parentId: string | null, pos?: { x: number; y: number }) {
    return this.widgetRequest((req) => ({ type: "widget:insert", req, template, props, parentId, scope: this.state.view, ...(pos ?? {}) }));
  }

  patchNode(id: string, patch: NodePatch) {
    const n = this.state.nodes.get(id);
    if (!n) return;
    const nodes = new Map(this.state.nodes);
    const { side, ...rest } = patch;
    const next = { ...n, ...rest };
    if (side === "auto") delete next.side;
    else if (side) next.side = side;
    nodes.set(id, next);
    this.set({ nodes });
    this.send({ type: "node:update", id, patch });
  }

  patchGroup(id: string, patch: GroupPatch) {
    const g = this.state.groups.get(id);
    if (!g) return;
    const groups = new Map(this.state.groups);
    groups.set(id, { ...g, ...patch });
    this.set({ groups });
    this.send({ type: "group:update", id, patch });
  }

  /** 把节点打包成新分组（nodeIds 为空则是空分组），新建后直接进入改名 */
  createGroup(nodeIds: string[], pos?: { x: number; y: number }) {
    const id = Math.random().toString(36).slice(2, 10);
    this.editRequest = `group:${id}`;
    this.send({ type: "group:create", id, title: "新分组", nodeIds, scope: this.state.view, ...(pos ?? {}) });
    return id;
  }

  loadChanges(id: string) {
    this.send({ type: "changes:get", id });
  }

  startCompare(versionId: string) {
    this.send({ type: "version:get", id: versionId });
  }

  endCompare() {
    this.set({ compare: null });
  }

  /** 上传参考资料到当前白板 */
  async uploadSources(files: File[], folder?: string) {
    const form = new FormData();
    // 上传文件夹时带上相对路径（去掉最外层的文件夹名）
    for (const f of files) form.append("files", f, folder ? f.webkitRelativePath.split("/").slice(1).join("/") || f.name : f.name);
    const q = folder ? `?folder=${encodeURIComponent(folder)}` : "";
    const res = await fetch(`/api/boards/${this.state.board}/sources${q}`, { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `上传失败（${res.status}）`);
    return data as { added: string[]; rejected: string[] };
  }

  createNode(parentId: string | null, pos?: { x: number; y: number }, groupId?: string) {
    const id = Math.random().toString(36).slice(2, 10);
    this.editRequest = id;
    this.send({ type: "node:create", id, parentId, groupId, scope: this.state.view, ...(pos ?? {}) });
    return id;
  }

  /** 把节点收进新的子白板，新建后直接进入改名 */
  createSubboard(nodeIds: string[], title: string) {
    const id = Math.random().toString(36).slice(2, 10);
    this.editRequest = id;
    this.send({ type: "subboard:create", id, title, nodeIds });
    return id;
  }
}

export const client = new Client();

function loadView(board: string): string | null {
  try {
    return localStorage.getItem(`view:${board}`) || null;
  } catch {
    return null;
  }
}

/** 节点摘要：优先用 summary，没有则取正文第一行 */
export function summaryOf(n: BoardNode) {
  if (n.summary || n.kind === "widget") return n.summary;
  const line = n.md.split("\n").find((l) => l.trim()) ?? "";
  return line.replace(/^[#>\-*\d.\s]+/, "").replace(/\*\*/g, "").trim();
}
