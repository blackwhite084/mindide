import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import { DATA_DIR } from "./paths.ts";
import { BoardStore, firstLine } from "./store.ts";
import { lastSeqOf, readChanges } from "./changes.ts";
import { storyContext, type SpaceBoard, type SpaceReader } from "./overview.ts";
import { StoryStore } from "./story.ts";
import { asksOf } from "./conversations.ts";
import { compactTrail, freshAsks, readTrail, writeTrail, writtenBy, type BoardTrail } from "./trail.ts";
import { BOARD_LINK, buildTimeline, directionsOf, OrganizeLog, REVIEW_TAG, STATUS_TAGS, type SpaceTimeline } from "./timeline.ts";
import type { Board, BoardMeta, SpaceMeta } from "./types.ts";
import { Workspace } from "./workspace.ts";

export const DEFAULT_NAME = "未命名白板";
export const DEFAULT_SPACE = "默认空间";
const OVERVIEW_NAME = "方向";
type Directions = NonNullable<BoardMeta["directions"]>;

/** 空间的持久化记录 */
export interface SpaceRecord extends Omit<SpaceMeta, "organizing"> {
  /** 上次尝试整理（含失败）的时间，用来控制自动整理的频率 */
  triedAt?: number;
  /** 上次整理完成时每块白板记到的修改序号 */
  seen?: Record<string, number>;
  /** 已经在方向白板上放过时间轴组件（用户删掉后不再放） */
  timelinePlaced?: boolean;
}

interface Index {
  boards: Omit<BoardMeta, "nodeCount">[];
  current: string;
  counts?: Record<string, number>;
  spaces?: SpaceRecord[];
}

/** 多白板：data/boards/<id>/ 下各自保存内容与版本，按需加载。白板分属不同的空间，每个空间有一块方向白板 */
export class BoardManager {
  private index: Index;
  private open = new Map<string, Promise<Workspace>>();
  private loaded = new Map<string, Workspace>();
  private file: string;
  onChange: (() => void) | undefined;
  /** 空间是否正在整理方向（由调度器提供） */
  isOrganizing: ((space: string) => boolean) | undefined;

  constructor(private dataDir = DATA_DIR) {
    this.file = join(dataDir, "boards.json");
    mkdirSync(join(dataDir, "boards"), { recursive: true });
    if (existsSync(this.file)) {
      this.index = JSON.parse(readFileSync(this.file, "utf8"));
    } else {
      this.index = { boards: [], current: "" };
      this.migrate();
    }
    this.ensureSpaces();
    if (!this.index.boards.some((b) => !b.kind)) this.create(DEFAULT_NAME, this.spaceList[0].id, false);
    if (!this.index.boards.some((b) => b.id === this.index.current)) this.index.current = this.entryOf(this.spaceList[0].id);
    this.save();
  }

  /** 旧版单白板数据（data/board.json）迁移为第一块白板 */
  private migrate() {
    const old = join(this.dataDir, "board.json");
    if (!existsSync(old)) return;
    const meta = this.create(guessName(old), "", false);
    const dir = this.dir(meta.id);
    renameSync(old, join(dir, "board.json"));
    const versions = join(this.dataDir, "versions.json");
    if (existsSync(versions)) renameSync(versions, join(dir, "versions.json"));
    console.log(`[boards] 已迁移旧数据到白板「${meta.name}」`);
  }

  /** 还没有空间的旧数据：所有白板放进默认空间；每个空间补上方向白板 */
  private ensureSpaces() {
    this.index.spaces ??= [];
    if (!this.index.spaces.length) this.createSpace(DEFAULT_SPACE, false);
    const ids = new Set(this.spaceList.map((s) => s.id));
    for (const b of this.index.boards) if (!ids.has(b.space)) b.space = this.spaceList[0].id;
    for (const s of this.spaceList) {
      if (!this.index.boards.some((b) => b.id === s.overview && b.kind === "overview")) s.overview = this.createOverview(s.id);
    }
  }

  private get spaceList() {
    return (this.index.spaces ??= []);
  }

  private dir(id: string) {
    return join(this.dataDir, "boards", id);
  }

  private save() {
    writeFileSync(this.file, JSON.stringify(this.index, null, 2));
  }

  get current() {
    return this.index.current;
  }

  list(): BoardMeta[] {
    const directions = new Map(this.spaceList.flatMap((s) => [...this.directionsIn(s.overview)]));
    return this.index.boards
      .map((b) => {
        const dirs = directions.get(b.id);
        return { ...b, nodeCount: this.loaded.get(b.id)?.nodeCount ?? this.index.counts?.[b.id] ?? 0, ...(dirs ? { directions: dirs } : {}) };
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private directionCache = new Map<string, { at: number; map: Map<string, Directions>; store: BoardStore }>();

  /** 方向白板里每块白板被哪些方向链接到：找正文里的 #board=id，归到所在的根节点（方向） */
  private directionsIn(overview: string): Map<string, Directions> {
    return this.directionIndex(overview)?.map ?? new Map();
  }

  private directionIndex(overview: string) {
    const meta = this.meta(overview);
    if (!meta) return undefined;
    const cached = this.directionCache.get(overview);
    if (cached && cached.at === meta.updatedAt) return cached;
    const store = this.loaded.get(overview)?.store ?? new BoardStore(join(this.dir(overview), "board.json"));
    const map = new Map<string, Directions>();
    for (const n of store.board.nodes) {
      if (n.draft) continue;
      for (const [, id] of n.md.matchAll(BOARD_LINK)) {
        const root = store.rootOf(n.id)!;
        // 复盘不是方向
        if (root.tags?.includes(REVIEW_TAG)) continue;
        const list = map.get(id) ?? [];
        if (list.some((d) => d.id === root.id)) continue;
        const status = root.tags?.find((t) => STATUS_TAGS.has(t));
        list.push({ id: root.id, title: root.title || firstLine(root.md, 16) || "未命名", ...(status ? { status } : {}) });
        map.set(id, list);
      }
    }
    const entry = { at: meta.updatedAt, map, store };
    this.directionCache.set(overview, entry);
    return entry;
  }

  /** 给普通白板上的 AI 看的：这块白板属于方向白板里的哪些方向，同一方向下还有哪些白板 */
  directionBrief(id: string): string | undefined {
    const space = this.spaceRecord(this.spaceOf(id));
    const index = space && this.directionIndex(space.overview);
    const dirs = index?.map.get(id);
    if (!space || !index || !dirs?.length) return undefined;
    const lines = dirs.map((d) => {
      const root = index.store.get(d.id);
      const others = [...index.map]
        .filter(([bid, list]) => bid !== id && this.has(bid) && list.some((x) => x.id === d.id))
        .map(([bid]) => `「${this.boardName(bid)}」`);
      return `- 方向「${d.title}」${d.status ? `（${d.status}）` : ""}${root?.summary ? `：${root.summary}` : ""}${others.length ? `；同一方向的其他白板：${others.join("、")}` : ""}`;
    });
    return `这块白板在空间「${space.name}」的方向白板里属于：\n${lines.join("\n")}\n相关时可以把讨论和这些方向联系起来，但不要因此偏离用户眼前的问题。`;
  }

  spaces(): SpaceMeta[] {
    return this.spaceList.map(({ triedAt: _t, seen: _s, timelinePlaced: _p, ...s }) => ({ ...s, ...(this.isOrganizing?.(s.id) ? { organizing: true } : {}) }));
  }

  has(id: string) {
    return this.index.boards.some((b) => b.id === id);
  }

  private meta(id: string) {
    return this.index.boards.find((b) => b.id === id);
  }

  async get(id: string): Promise<Workspace> {
    let p = this.open.get(id);
    if (!p) {
      mkdirSync(this.dir(id), { recursive: true });
      const meta = this.meta(id);
      const ws = new Workspace(id, this.dir(id), meta?.kind === "overview" ? { space: this.reader(meta.space) } : { brief: () => this.directionBrief(id) });
      p = ws.init().then(() => {
        this.loaded.set(id, ws);
        this.watch(ws);
        return ws;
      });
      this.open.set(id, p);
    }
    return p;
  }

  /** 内容变化时更新时间与节点数；未命名的白板用第一个主题的标题命名 */
  private watch(ws: Workspace) {
    let timer: NodeJS.Timeout | undefined;
    ws.store.onMessage((msg) => {
      if (msg.type === "queue" || msg.type === "busy" || msg.type === "versions" || msg.type === "history") return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const meta = this.meta(ws.id);
        if (!meta) return;
        meta.updatedAt = Date.now();
        this.index.counts = { ...this.index.counts, [ws.id]: ws.nodeCount };
        const root = ws.store.board.nodes.find((n) => !n.parentId && !n.draft && n.title);
        if (meta.name === DEFAULT_NAME && root) meta.name = root.title.slice(0, 30);
        this.save();
        this.onChange?.();
      }, 800);
    });
  }

  switchTo(id: string) {
    if (!this.has(id)) return;
    this.index.current = id;
    this.save();
  }

  isOverview(id: string) {
    return this.meta(id)?.kind === "overview";
  }

  boardName(id: string) {
    return this.meta(id)?.name ?? "";
  }

  /** 白板所在的空间 */
  spaceOf(id: string) {
    return this.meta(id)?.space ?? this.spaceList[0].id;
  }

  /** 进入空间时打开的白板：最近更新的普通白板，没有时是方向白板 */
  entryOf(space: string) {
    const recent = this.list().find((b) => b.space === space && !b.kind);
    return recent?.id ?? this.spaceRecord(space)?.overview ?? this.list()[0].id;
  }

  create(name: string, space: string, notify = true): BoardMeta {
    const now = Date.now();
    const meta = { id: nanoid(8), name: name.trim() || DEFAULT_NAME, createdAt: now, updatedAt: now, space };
    mkdirSync(this.dir(meta.id), { recursive: true });
    this.index.boards.push(meta);
    this.save();
    if (notify) this.onChange?.();
    return { ...meta, nodeCount: 0 };
  }

  private createOverview(space: string) {
    const now = Date.now();
    const meta = { id: nanoid(8), name: OVERVIEW_NAME, createdAt: now, updatedAt: now, space, kind: "overview" as const };
    mkdirSync(this.dir(meta.id), { recursive: true });
    this.index.boards.push(meta);
    return meta.id;
  }

  rename(id: string, name: string) {
    const meta = this.meta(id);
    if (!meta || !name.trim()) return;
    meta.name = name.trim().slice(0, 40);
    this.save();
    this.onChange?.();
  }

  /** 删除白板；返回删除后应切换到的白板 id */
  async remove(id: string): Promise<string> {
    const meta = this.meta(id);
    if (!meta) return this.index.current;
    if (meta.kind === "overview") throw new Error("方向白板不能单独删除，它随空间一起删除");
    await this.drop(id);
    if (this.index.current === id) this.index.current = this.entryOf(meta.space);
    this.save();
    this.onChange?.();
    return this.index.current;
  }

  /** 关掉并删除一块白板的数据 */
  private async drop(id: string) {
    const ws = await this.open.get(id);
    ws?.dispose();
    this.open.delete(id);
    this.loaded.delete(id);
    this.index.boards = this.index.boards.filter((b) => b.id !== id);
    rmSync(this.dir(id), { recursive: true, force: true });
  }

  /** 把白板移到另一个空间 */
  move(id: string, space: string) {
    const meta = this.meta(id);
    if (!meta || meta.kind === "overview" || !this.spaceRecord(space)) return;
    meta.space = space;
    this.save();
    this.onChange?.();
  }

  createSpace(name: string, notify = true): SpaceRecord {
    const id = nanoid(8);
    const space: SpaceRecord = { id, name: name.trim().slice(0, 40) || "新空间", createdAt: Date.now(), overview: this.createOverview(id) };
    this.spaceList.push(space);
    this.save();
    if (notify) this.onChange?.();
    return space;
  }

  renameSpace(id: string, name: string) {
    const s = this.spaceRecord(id);
    if (!s || !name.trim()) return;
    s.name = name.trim().slice(0, 40);
    this.save();
    this.onChange?.();
  }

  describeSpace(id: string, description: string) {
    const s = this.spaceRecord(id);
    if (!s) return;
    s.description = description.trim().slice(0, 300) || undefined;
    this.save();
    this.onChange?.();
  }

  /** 删除空间（只能删没有白板的，连同方向白板）；返回删除后应切换到的白板 id */
  async removeSpace(id: string): Promise<string> {
    const s = this.spaceRecord(id);
    if (!s) return this.index.current;
    if (this.spaceList.length === 1) throw new Error("至少保留一个空间");
    if (this.index.boards.some((b) => b.space === id && !b.kind)) throw new Error("空间里还有白板，先把它们移走或删除");
    if (this.isOrganizing?.(id)) throw new Error("正在整理方向，稍后再删");
    await this.drop(s.overview);
    this.index.spaces = this.spaceList.filter((x) => x.id !== id);
    if (!this.has(this.index.current)) this.index.current = this.entryOf(this.spaceList[0].id);
    this.save();
    this.onChange?.();
    return this.index.current;
  }

  spaceRecords(): readonly SpaceRecord[] {
    return this.spaceList;
  }

  spaceRecord(id: string) {
    return this.spaceList.find((s) => s.id === id);
  }

  updateSpace(id: string, patch: Partial<Pick<SpaceRecord, "organizedAt" | "organizedNote" | "organizedFrom" | "triedAt" | "seen" | "timelinePlaced">>) {
    const s = this.spaceRecord(id);
    if (!s) return;
    Object.assign(s, patch);
    this.save();
    this.onChange?.();
  }

  /** 空间里的普通白板（不含方向白板），最近更新的在前 */
  spaceBoards(space: string): SpaceBoard[] {
    return this.list()
      .filter((b) => b.space === space && !b.kind)
      .map(({ id, name, createdAt, updatedAt, nodeCount }) => ({ id, name, createdAt, updatedAt, nodeCount }));
  }

  /** 一块白板最后一条修改记录的序号 */
  lastSeq(id: string) {
    return this.loaded.get(id)?.changes.lastSeq ?? lastSeqOf(join(this.dir(id), "changes.jsonl"));
  }

  /** 让前端刷新白板和空间列表 */
  notify() {
    this.onChange?.();
  }

  /** 方向白板读取所在空间：已加载的白板直接用内存里的，没加载的从文件读，不启动 agent */
  private reader(space: string): SpaceReader {
    const inSpace = (id: string) => {
      const meta = this.meta(id);
      return meta && meta.space === space && !meta.kind;
    };
    return {
      name: () => this.spaceRecord(space)?.name ?? "",
      description: () => this.spaceRecord(space)?.description,
      boards: () => this.spaceBoards(space),
      store: (id) => (inSpace(id) ? (this.loaded.get(id)?.store ?? new BoardStore(join(this.dir(id), "board.json"))) : undefined),
      changes: (id) => (inSpace(id) ? (this.loaded.get(id)?.changes.all() ?? readChanges(join(this.dir(id), "changes.jsonl"))) : []),
      seen: () => this.spaceRecord(space)?.seen ?? {},
      timeline: () => this.timeline(space),
      asks: (id) => (inSpace(id) ? this.asks(id) : []),
      story: () => this.storyStore(space)!,
      trail: (id) => (inSpace(id) ? this.trail(id) : { narrative: "", summary: "" }),
      directions: () => {
        const board = this.overviewBoard(space);
        return board ? directionsOf(board).map(({ id, title }) => ({ id, title })) : [];
      },
    };
  }

  private logs = new Map<string, OrganizeLog>();

  /** 空间的整理日志；第一次读取时从方向白板的版本记录里补出以前的整理 */
  organizeLog(space: string): OrganizeLog | undefined {
    const s = this.spaceRecord(space);
    if (!s) return;
    let log = this.logs.get(s.overview);
    if (!log) {
      const dir = this.dir(s.overview);
      log = new OrganizeLog(dir, () => {
        const file = join(dir, "versions.json");
        const versions = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")).versions ?? []) : [];
        return { versions, note: s.organizedAt && s.organizedNote ? { at: s.organizedAt, text: s.organizedNote } : undefined };
      });
      this.logs.set(s.overview, log);
    }
    return log;
  }

  private stories = new Map<string, StoryStore>();

  /** 空间的故事 */
  storyStore(space: string): StoryStore | undefined {
    const s = this.spaceRecord(space);
    if (!s) return;
    let story = this.stories.get(s.overview);
    if (!story) {
      story = new StoryStore(this.dir(s.overview));
      this.stories.set(s.overview, story);
    }
    return story;
  }

  storyContext(space: string) {
    return this.spaceRecord(space) ? storyContext(this.reader(space)) : undefined;
  }

  /** 一块白板上用户的提问：已加载的白板带上当前对话里还没同步的 */
  asks(id: string) {
    const ws = this.loaded.get(id);
    if (ws) return asksOf([...ws.conversations.chats(), ws.store.board.chat]);
    const file = join(this.dir(id), "conversations.json");
    if (!existsSync(file)) return [];
    try {
      return asksOf((JSON.parse(readFileSync(file, "utf8")).list ?? []).map((c: { chat?: [] }) => c.chat ?? []));
    } catch {
      return [];
    }
  }

  /** 一块白板的思路脉络 */
  trail(id: string): BoardTrail {
    return readTrail(this.dir(id));
  }

  /** 给空间里有新对话的白板各补一段思路脉络（一块一块来，出错的跳过，下次再补）；返回补了几块 */
  async compactTrails(space: string) {
    const reader = this.reader(space);
    // 和白板上的 AI 用同一个模型
    const modelKey = (await this.get(this.spaceRecord(space)!.overview)).main.modelKey ?? undefined;
    let n = 0;
    for (const b of [...this.spaceBoards(space)].sort((a, c) => a.createdAt - c.createdAt)) {
      const trail = this.trail(b.id);
      const asks = this.asks(b.id);
      const changes = reader.changes(b.id);
      if (!freshAsks(trail, asks).length && !writtenBy(changes, trail.coveredUntil).length) continue;
      try {
        writeTrail(this.dir(b.id), await compactTrail({ name: b.name, trail, asks, changes, modelKey }));
        n++;
      } catch (err) {
        console.error(`[trail] ${b.name}`, err);
      }
    }
    return n;
  }

  /** 方向白板现在的内容：已加载的用内存里的，没加载的从文件读 */
  private overviewBoard(space: string): Board | undefined {
    const s = this.spaceRecord(space);
    return s && (this.loaded.get(s.overview)?.store ?? new BoardStore(join(this.dir(s.overview), "board.json"))).board;
  }

  /** 方向时间轴组件和整理方向的 AI 用的数据 */
  timeline(space: string): SpaceTimeline | undefined {
    const board = this.overviewBoard(space);
    const log = this.organizeLog(space);
    if (!board || !log) return;
    const reader = this.reader(space);
    const story = this.storyStore(space)!.story;
    return buildTimeline({
      board,
      story,
      log: log.entries,
      boards: this.spaceBoards(space).map(({ id, name, createdAt, updatedAt }) => ({ id, name, createdAt, updatedAt })),
      changes: (id) => reader.changes(id),
    });
  }

  /** 空间的方向白板，已加载时 */
  loadedOverview(space: string) {
    const s = this.spaceRecord(space);
    return s ? this.loaded.get(s.overview) : undefined;
  }

  /** 已加载的白板（切换模型时需要逐个更新） */
  workspaces() {
    return [...this.loaded.values()];
  }
}

function guessName(file: string) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    const root = (data.board?.nodes ?? []).find((n: any) => !n.parentId && n.title);
    return root ? firstLine(root.title, 30) : "我的白板";
  } catch {
    return "我的白板";
  }
}
