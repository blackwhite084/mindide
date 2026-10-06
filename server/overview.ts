// 方向白板：每个空间一块，AI 定期从空间里所有白板的内容和修改记录，整理出整体的思考方向。
// 方向白板上的 AI 可以读空间里的其他白板（space_boards / space_board_read），但只改方向白板自己
import { Type } from "typebox";
import { defineTool } from "./activity.ts";
import { asActor, changeText } from "./changes.ts";
import { firstLine, type BoardStore } from "./store.ts";
import type { BoardManager } from "./boards.ts";
import { historyText, isDirection, ORGANIZE_TASK, type SpaceTimeline } from "./timeline.ts";
import { createStoryTools, STORY_RULES, storyText, type Ask, type StoryStore } from "./story.ts";
import { trailText, type BoardTrail } from "./trail.ts";
import type { Change, Task } from "./types.ts";
import type { Workspace } from "./workspace.ts";

export interface SpaceBoard {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  nodeCount: number;
}

/** 方向白板读取所在空间的其他白板（只读） */
export interface SpaceReader {
  name(): string;
  /** 用户写的空间说明 */
  description(): string | undefined;
  /** 空间里的普通白板（不含方向白板），最近更新的在前 */
  boards(): SpaceBoard[];
  /** 一块白板的内容；不在这个空间时返回 undefined */
  store(id: string): BoardStore | undefined;
  /** 一块白板的全部修改记录，旧的在前 */
  changes(id: string): Change[];
  /** 上次整理时每块白板记到的修改序号；没整理过时为空 */
  seen(): Record<string, number>;
  /** 方向的历史：整理日志、每块白板每天的投入量、日期 */
  timeline(): SpaceTimeline | undefined;
  /** 一块白板上用户的提问 */
  asks(id: string): Ask[];
  /** 方向的故事 */
  story(): StoryStore;
  /** 方向白板上现在的方向 */
  directions(): { id: string; title: string }[];
  /** 一块白板的思路脉络 */
  trail(id: string): BoardTrail;
}

const DAY = 86_400_000;

const date = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

const ago = (t: number, now: number) => {
  const h = (now - t) / 3_600_000;
  if (h < 1) return "1 小时内";
  if (h < 24) return `${Math.round(h)} 小时前`;
  return `${Math.round(h / 24)} 天前`;
};

const result = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });

/** 一块白板最上层的主题标题 */
function topics(store: BoardStore, max = 8) {
  const roots = store.children(null).filter((n) => !n.draft && !n.scope);
  const titles = roots.slice(0, max).map((n) => n.title || firstLine(n.md, 16) || "未命名");
  return titles.join("、") + (roots.length > max ? ` 等 ${roots.length} 个` : "");
}

export function createSpaceTools(space: SpaceReader) {
  const mustStore = (id: string) => {
    const store = space.store(id);
    if (!store) throw new Error(`白板 ${id} 不在这个空间里，先用 space_boards 查看`);
    return store;
  };

  const boards = defineTool({
    name: "space_boards",
    label: "查看空间",
    description:
      "列出所在空间里的每块白板（不含方向白板）：id、名称、节点数、创建时间、最近改动、近 7 天 / 30 天的改动次数、上次整理方向后的改动次数，以及最上层的主题。用来判断哪些方向在升温、哪些在冷却。",
    parameters: Type.Object({}),
    activity: () => ({ label: "查看空间里的白板" }),
    execute: async () => {
      const now = Date.now();
      const seen = space.seen();
      const list = space.boards();
      if (!list.length) return result(`空间「${space.name()}」里还没有白板`);
      const fresh: string[] = [];
      const still: string[] = [];
      for (const b of list) {
        const changes = space.changes(b.id);
        const count = (days: number) => changes.filter((c) => c.at > now - days * DAY).length;
        const n = b.id in seen ? changes.filter((c) => c.seq > seen[b.id]).length : -1;
        const head = `- [${b.id}]「${b.name}」 ${b.nodeCount} 个节点 · 建于 ${date(b.createdAt)} · 最近改动 ${ago(b.updatedAt, now)} · 近 7 天 ${count(7)} 次 / 近 30 天 ${count(30)} 次`;
        // 没有变化的只列一行：它们的结论已经在方向树和故事里了
        if (n === 0) { still.push(head); continue; }
        const store = space.store(b.id);
        const main = store ? topics(store) : "";
        fresh.push(`${head} · ${n < 0 ? "上次整理后新出现" : `上次整理后 ${n} 次`}${main ? `\n  主题：${main}` : ""}`);
      }
      const lines = [
        `【上次整理后有改动或新出现的，共 ${fresh.length} 块】`, ...(fresh.length ? fresh : ["（没有）"]),
        "", `【上次整理后没有变化的，共 ${still.length} 块：不用再读】`, ...(still.length ? still : ["（没有）"]),
      ];
      const first = Math.min(...list.flatMap((b) => space.changes(b.id).slice(0, 1).map((c) => c.at)), now);
      const note = `\n\n注意：改动次数只统计有修改记录以来的（最早一条在 ${date(first)}）；更早的白板以「最近改动」时间判断活跃度，不要因为次数是 0 就当作冷却。`;
      return result(`空间「${space.name()}」共 ${list.length} 块白板（最近更新的在前）：\n${lines.join("\n")}${note}`);
    },
  });

  const read = defineTool({
    name: "space_board_read",
    label: "读取白板",
    description:
      "读取空间里另一块白板：整棵思维树的结构（标题和摘要），以及修改记录（上次整理后的；没有时给最近的）。只读，不能修改那块白板。",
    parameters: Type.Object({
      id: Type.String({ description: "白板 id（space_boards 里方括号中的）" }),
      changes: Type.Optional(Type.Number({ description: "最多返回几条修改记录，默认 40" })),
    }),
    activity: ({ id }) => {
      const name = id ? space.boards().find((b) => b.id === id)?.name : undefined;
      // 参数还在流式生成时 id 不完整，先不显示
      return { label: `读取白板「${name ?? "…"}」` };
    },
    execute: async (_id, { id, changes: limit }) => {
      const store = mustStore(id);
      const meta = space.boards().find((b) => b.id === id)!;
      const all = space.changes(id);
      const seen = space.seen()[id];
      const fresh = seen === undefined ? [] : all.filter((c) => c.seq > seen);
      const shown = (fresh.length ? fresh : all).slice(-(limit ?? 40));
      const name = (nid: string) => {
        const n = store.get(nid);
        return n ? `「${n.title || firstLine(n.md, 16)}」` : `[${nid}]`;
      };
      const head = fresh.length
        ? `上次整理后的修改记录（共 ${fresh.length} 条，显示最近 ${shown.length} 条）`
        : `最近的修改记录（共 ${all.length} 条，显示最近 ${shown.length} 条）`;
      const log = shown.length ? shown.map((c) => changeText(c, name, 120)).join("\n") : "（没有修改记录）";
      const tr = space.trail(id);
      const trail = tr.narrative ? `\n\n[思维链路]\n${trailText(tr)}` : "";
      return result(`白板 [${id}]「${meta.name}」${trail}\n\n[结构]\n${store.outline(200)}\n\n[${head}]\n${log}`);
    },
  });

  const history = defineTool({
    name: "space_history",
    label: "方向的历史",
    description:
      "查看方向的时间维度：每个方向从什么时候开始、状态标签怎么变过、最近 8 周每周的投入量（依据的白板合计）、方向下设了日期的节点（计划、截止），以及最近几次整理时方向的变化（新出现、合并、分化、删除）。判断升温 / 冷却、复盘精力分布时用。",
    parameters: Type.Object({}),
    activity: () => ({ label: "查看方向的历史" }),
    execute: async () => {
      const t = space.timeline();
      return result(t ? historyText(t) : "（没有数据）");
    },
  });

  return [boards, read, history, ...createStoryTools(storyContext(space))];
}

export const storyContext = (space: SpaceReader) => ({
  story: space.story(),
  // 按创建的先后读，才是故事的顺序
  boards: () => [...space.boards()].sort((a, b) => a.createdAt - b.createdAt).map(({ id, name }) => ({ id, name })),
  asks: (id: string) => space.asks(id),
  directions: () => space.directions(),
  trail: (id: string) => space.trail(id),
});

const DIRECTION_RULES = `方向白板的写法：
- 不重复某一块白板的内容，而是从空间里所有白板的整体来看：用户在往哪些方向思考，这些方向之间是什么关系，哪些在升温、哪些在冷却。
- 每个根节点（主题）是一个方向：标题说清方向本身（如「用类比模型理解宏观」），不要直接用白板名；摘要一句话写现在走到了哪里。
- 方向下面长分支：子方向、正在推进的线索、关键结论、悬而未决的问题、下一步。一般 2~3 层，写判断和走向，不要抄白板里的细节。
- 方向的正文里用链接标出依据的白板：[白板名](#board=白板id)，用户点击就能跳过去；分支主要来自某一块白板时，分支的正文里也放上它的链接。要指向白板里的某个节点时写 [标题](#board=白板id/节点id)（节点 id 见 space_board_read）。一块白板可以出现在多个方向里。
- 方向用标签标出状态，只用这几个：萌芽（刚冒出来的单点）、升温（最近明显活跃）、持续（稳定推进）、冷却（一段时间没有动静）、临时（一次性的、和主线无关，如测试、生活杂事）。
- 方向是一棵会生长的树：归不进现有方向的新白板或新想法，先作为一个小的新根（萌芽）；用户也会从别的白板把一个想法「加到方向白板」，它带着萌芽标签作为新根出现，正文里链接着来源；长大了就展开分支；后来发现属于某个方向，就用 canvas_move_node 挂过去；两个方向合流时合并，一个方向分化时拆开。方向之间的关系（支撑、延伸、冲突、取代）用 canvas_link 连线。
- 方向多了（大约 6 个以上）用 canvas_group 按大类分组（如不同的工作线、学习、生活）。
- 时间：「下一步」「计划」这类往前看的节点，能看出时间的（用户提过的截止日期、白板里写的计划时间）用 due 写上日期（YYYY-MM-DD）；做完了打上「完成」标签。不要凭空编日期。
- 白板顶部的「方向时间轴」组件是程序维护的视图（按整理日志和白板的修改记录画出每个方向随时间的投入和状态变化），不要修改、移动或删除它。
- 带「复盘」标签的主题是 /review 写的复盘记录，不是方向：整理时不要修改、移动或删除它们。`;

/** 方向白板上的 AI（主对话和后台任务）额外的 system prompt */
export const overviewPrompt = (space: SpaceReader) => `

[方向白板]
这块白板是空间「${space.name()}」的方向白板。${space.description() ? `\n用户对这个空间的说明：${space.description()}\n按这个说明判断什么是主线、什么是临时的旁支。` : ""}
${DIRECTION_RULES}

${STORY_RULES}

- 用 space_boards 看空间里每块白板的概况和活跃度，用 space_board_read 读某块白板的结构和修改记录，用 space_history 看方向随时间的变化（投入走势、状态变化、日期）。其他白板只能读、不能改，改动只发生在这块方向白板上。
- 后台会定期自动整理这块白板（调度板里的「整理方向」任务）；用户也可能在这里和你讨论整体方向、要你调整。`;

/** 整理任务的说明。touched：用户亲手新建或改过的节点；story：故事现在的样子，undefined 表示还没写过 */
/** 这次整理的增量：哪些白板有新改动、哪些是新出现的、有几条新提问 */
export interface OrganizeDelta {
  changed: { id: string; name: string; changes: number }[];
  added: { id: string; name: string }[];
  unchanged: number;
  asks: number;
  /** 方向白板上已经有方向（不是第一次整理） */
  hasTree: boolean;
}

function deltaText(d: OrganizeDelta) {
  if (!d.hasTree) return "- 方向白板还是空的：这是第一次整理，需要读一遍所有白板。";
  if (!d.changed.length && !d.added.length && !d.asks) return "- 上次整理之后没有新的改动，也没有新的提问：不要重新分析旧内容，只按「方向的历史」核对一下状态标签（时间过去了，该冷却的标冷却），然后收尾。";
  const lines = [
    ...d.added.map((b) => `  - 新白板 [${b.id}]「${b.name}」`),
    ...d.changed.map((b) => `  - [${b.id}]「${b.name}」上次整理后 ${b.changes} 次改动`),
  ];
  return (
    `- 这次的增量（程序算好的）：\n${lines.join("\n") || "  - 白板没有新改动"}\n  - 新提问 ${d.asks} 条（space_asks 不带 since 就只给这些）` +
    `\n- 其余 ${d.unchanged} 块白板上次整理后没有变化：方向树和故事里已经写下的就是它们的结论，不要重新读、重新分析。只有新内容改变了对旧东西的理解（例如新白板其实是某个旧方向的延续）时，才按需回头读相关的旧白板。`
  );
}

function organizeInstructions(manual: boolean, touched: string[], history: string | undefined, story: string | undefined, delta: OrganizeDelta) {
  const mine = touched.length
    ? `\n- 下面这些节点是用户亲手新建、改过或从白板加进来的，代表用户自己的判断：不要改它们的标题和正文，不要删除；可以把它挂到合适的方向下面、在下面补充分支、调整状态标签。\n${touched.map((t) => `  - ${t}`).join("\n")}`
    : "";
  return `${manual ? "用户要求现在整理一次方向。" : "这是定期的自动整理：用户最近在空间里的白板上有了新的改动。"}

## 1. 看变化（只看新增的）
${deltaText(delta)}
- 先用 space_trails 读各白板的思维链路——每块有新对话的白板刚刚由 AI 续写过，讲清楚了用户在那里的思路怎么走的。整理方向树和写故事都以它为主要依据。
- 需要看细节时，再用 space_board_read 读有改动的白板的结构和修改记录。
- 下面的「方向的历史」是程序统计的：每个方向的起点、状态变化和最近几周的投入量，以及之前几次整理的变化。状态标签要和投入的走势对得上。
- 白板索引就是方向白板现在的样子。

## 2. 更新方向树
- 方向白板为空时（第一次整理），从所有白板整理出初始的方向树。
- 否则在现有结构上增量调整：改摘要、补分支、换标签、调整层级和连线。不要推倒重建，已有的方向原地修改，这样用户能看出方向是怎么演变的。
- 按投入的走势更新状态标签：最近几周明显变多的标升温，稳定有投入的标持续，连续几周没有投入的标冷却；只有一两次投入的新方向是萌芽。冷却的方向保留，不要删除；只有依据的白板都不在了、方向也没有意义了才删除。
- 链接到已经不在空间里的白板（space_boards 里没有）的，去掉或更新链接。${mine}

## 3. 写故事
${story === undefined
    ? "- 这是第一次写故事：用 space_trails 读各块白板的思维链路，从整个空间来看分出几条线，每条线挑出关键时刻（整个历史里每条线 3~8 个，ask 写链路里标的编号），再写建议。"
    : "- 已经写下的故事是固定的历史，不要重写。用 space_trails 读上次之后更新过的思维链路（标了〔上次写故事之后有更新〕的）：给有动静的线追加 0~2 个关键时刻，需要时更新线的走向（有新的线就新建，线并了就把方向挪过去），再根据新的情况更新建议。没有更新时，故事不用动。\n- 故事现在的样子：\n" + story}
- 按上面「方向的故事」的规则写，用 story_update 一次写入；原话对不上会被拒绝，照提示改正后重试。

## 4. 收尾
最终回答只写两三句话（不超过 120 字，不要列表和标题），说清这次方向上有什么变化（新出现、升温、冷却、合并了什么）；它会显示在方向白板顶部。${history ? `\n\n${history}` : ""}`;
}

/** 方向白板顶部的时间轴组件 */
export const TIMELINE_WIDGET = "thought-flow/directions";

/** 在方向白板最前面放一个时间轴组件：比所有主题和分组都早，排在第一列最上面 */
function placeTimeline(ws: Workspace) {
  const { board } = ws.store;
  if (board.nodes.some((n) => n.widget?.ref === TIMELINE_WIDGET)) return;
  const roots = board.nodes.filter((n) => !n.parentId && !n.scope);
  const first = Math.min(Date.now(), ...roots.map((n) => n.createdAt), ...board.groups.filter((g) => !g.scope).map((g) => g.order));
  // 已经定下分列时跟着放进第一列，否则没有列号的会排到最后一列
  const cols = [...roots.map((n) => n.col), ...board.groups.map((g) => g.col)].filter((c): c is number => c !== undefined);
  asActor({ kind: "system", name: "系统" }, () =>
    ws.store.createNode({
      kind: "widget",
      title: "方向时间轴",
      md: "",
      widget: { ref: TIMELINE_WIDGET, props: {} },
      parentId: null,
      open: true,
      createdAt: first - 1,
      ...(cols.length ? { col: Math.min(...cols) } : {}),
    }),
  );
}

/** 多久检查一次 */
const CHECK_MS = 10 * 60_000;
/** 启动后第一次检查 */
const FIRST_MS = 60_000;
/** 两次自动整理至少间隔 */
const MIN_GAP = 6 * 3_600_000;
/** 空间里最后一次改动之后安静多久才整理，避免打断正在进行的思考 */
const QUIET = 15 * 60_000;
/** 改动累计到这么多就整理 */
const ENOUGH = 40;
/** 有改动但不多时，距上次整理超过这么久也整理 */
const STALE = DAY;
/** 告诉 AI 的用户亲手写过的节点，最多这么多个（最近的） */
const MAX_TOUCHED = 40;

/** 自动整理：空间里有新白板、改动累计够多或隔了足够久，且最近安静下来时，在方向白板上派一个后台任务 */
export class OverviewScheduler {
  private running = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private boards: BoardManager) {}

  start() {
    this.timer = setTimeout(() => {
      this.tick();
      this.timer = setInterval(() => this.tick(), CHECK_MS);
    }, FIRST_MS);
  }

  stop() {
    clearTimeout(this.timer);
    clearInterval(this.timer);
  }

  isRunning(space: string) {
    return this.running.has(space);
  }

  private tick() {
    for (const s of this.boards.spaceRecords()) {
      if (this.due(s.id)) this.organize(s.id, false).catch((err) => console.error(`[overview] ${s.name}`, err));
    }
  }

  private due(id: string) {
    const s = this.boards.spaceRecord(id);
    if (!s || this.running.has(id)) return false;
    const list = this.boards.spaceBoards(id).filter((b) => b.nodeCount);
    if (!list.length) return false;
    const now = Date.now();
    if (now - (s.triedAt ?? 0) < MIN_GAP) return false;
    if (now - Math.max(...list.map((b) => b.updatedAt)) < QUIET) return false;
    const seen = s.seen ?? {};
    if (list.some((b) => !(b.id in seen))) return true;
    const pending = list.reduce((n, b) => n + Math.max(0, this.boards.lastSeq(b.id) - seen[b.id]), 0);
    return pending >= ENOUGH || (pending > 0 && now - (s.organizedAt ?? 0) >= STALE);
  }

  /** 方向白板上还没放过时间轴组件时放一个：第一次整理时，或打开已经有方向的方向白板时 */
  ensureTimeline(space: string, ws: Workspace, organizing = false) {
    const s = this.boards.spaceRecord(space);
    if (!s || s.timelinePlaced) return;
    if (!organizing && !ws.store.board.nodes.some(isDirection)) return;
    placeTimeline(ws);
    this.boards.updateSpace(space, { timelinePlaced: true });
  }

  /** 整理一次；manual：用户点了「整理方向」 */
  async organize(id: string, manual: boolean) {
    const s = this.boards.spaceRecord(id);
    if (!s || this.running.has(id)) return;
    this.running.add(id);
    this.boards.notify();
    try {
      const ws = await this.boards.get(s.overview);
      // 用户正在方向白板上和 AI 对话：自动整理等下次
      if (!manual && ws.main.busy) return;
      const seen = Object.fromEntries(this.boards.spaceBoards(id).map((b) => [b.id, this.boards.lastSeq(b.id)]));
      const touched = ws.changes
        .touchedBy("user")
        .map((nid) => ws.store.get(nid))
        .filter((n) => n && !n.draft)
        .slice(-MAX_TOUCHED)
        .map((n) => `[${n!.id}]「${n!.title || firstLine(n!.md, 16) || "未命名"}」`);
      this.ensureTimeline(id, ws, true);
      // 整理前的样子记成一个版本，事后可以对比这次改了什么
      const before = ws.versions.commit("整理方向前", ws.main.messages);
      // 先给有新对话的白板各补一段思路脉络，方向白板再拿这些来串
      await this.boards.compactTrails(id);
      const t = this.boards.timeline(id);
      const story = this.boards.storyStore(id);
      const started = Date.now();
      const storyNow = story && story.story.coveredUntil !== undefined ? storyText(this.boards.storyContext(id)!) : undefined;
      const prevSeen = s.seen ?? {};
      const list = this.boards.spaceBoards(id);
      const delta: OrganizeDelta = {
        added: list.filter((b) => !(b.id in prevSeen) && b.nodeCount).map(({ id, name }) => ({ id, name })),
        changed: list.filter((b) => b.id in prevSeen && seen[b.id] > prevSeen[b.id]).map(({ id, name }) => ({ id, name, changes: seen[id] - prevSeen[id] })),
        unchanged: 0,
        asks: story?.story.coveredUntil === undefined ? 0 : list.reduce((n, b) => n + this.boards.asks(b.id).filter((a) => a.at > story!.story.coveredUntil!).length, 0),
        hasTree: ws.store.board.nodes.some(isDirection),
      };
      delta.unchanged = list.length - delta.added.length - delta.changed.length;
      const task: Task = await ws.runTask(ORGANIZE_TASK, organizeInstructions(manual, touched, t && historyText(t), storyNow, delta));
      // 任务结束（含出错、被用户中止）才记下这次尝试；服务中途重启的不算，下次启动会接着整理
      const now = Date.now();
      // 记进整理日志：和整理前比，方向上有什么变化
      if (task.status === "done") {
        this.boards.organizeLog(id)?.record(now, before.board, ws.store.board, task.summary || undefined);
        // 提问读到了整理开始的时候；之后的下次接着读
        story?.cover(started);
      }
      this.boards.updateSpace(
        id,
        task.status === "done"
          ? { triedAt: now, organizedAt: now, seen, organizedNote: task.summary || undefined, organizedFrom: before.id }
          : { triedAt: now },
      );
    } finally {
      this.running.delete(id);
      this.boards.notify();
    }
  }
}
