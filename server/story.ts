// 方向的故事：方向白板上的 AI 从用户的提问和白板里的结论，整理出横跨几个方向的「线」、每条线上的关键时刻，以及从故事里看出来的建议。
// 关键时刻是历史，只追加（写错了才删）；线的标题和走向、建议每次整理时更新。存在方向白板目录下的 story.json
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import { Type } from "typebox";
import { defineTool } from "./activity.ts";

export const MOMENT_KINDS = ["起点", "提出", "追问", "转折", "发现", "结论", "卡住", "尝试", "坚持", "放弃"] as const;
export type MomentKind = (typeof MOMENT_KINDS)[number];

/** 线：横跨几个方向的同一件心事 */
export interface StoryThread {
  id: string;
  title: string;
  /** 这条线怎么走到现在（不写以后） */
  arc: string;
  /** 涉及的方向（方向白板上的根节点 id） */
  directions: string[];
}

export interface StoryMoment {
  id: string;
  thread: string;
  at: number;
  kind: MomentKind;
  title: string;
  /** 用户提问的原话（核对过） */
  quote?: string;
  /** 这一刻得出了什么、意味着什么 */
  outcome: string;
  board?: string;
  node?: string;
  /** 这条线最关键的几刻 */
  key?: boolean;
}

export interface StorySuggestion {
  thread?: string;
  text: string;
  /** 依据的时刻 */
  basis: string[];
}

export interface Story {
  threads: StoryThread[];
  moments: StoryMoment[];
  suggestions: StorySuggestion[];
  /** 读到了什么时候的提问：下次整理从这里接着读；没有表示还没写过故事 */
  coveredUntil?: number;
}

/** 用户的一条提问 */
export interface Ask {
  at: number;
  text: string;
  /** AI 回答的开头，帮助判断这一问得出了什么 */
  reply?: string;
}

export class StoryStore {
  private file: string;
  story: Story;

  constructor(dir: string) {
    this.file = join(dir, "story.json");
    this.story = { threads: [], moments: [], suggestions: [] };
    if (existsSync(this.file)) {
      try {
        this.story = { ...this.story, ...JSON.parse(readFileSync(this.file, "utf8")) };
      } catch {
        // 坏了就从空的开始，下次整理会重新补
      }
    }
  }

  save() {
    writeFileSync(this.file, JSON.stringify(this.story));
  }

  cover(at: number) {
    this.story.coveredUntil = at;
    this.save();
  }
}

/** 核对原话用：去掉空白和常见标点，全角半角统一 */
const norm = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/[\s，。、；：？！,.;:?!"'“”‘’「」『』（）()\-—…·]/g, "")
    .toLowerCase();

/** 原话是否出自某条提问：可以用「……」省略中间，每一段都要按顺序出现在同一条提问里 */
export function quoteFrom(quote: string, asks: Ask[]): Ask | undefined {
  const parts = quote.split(/…+|\.{3,}/).map(norm).filter((p) => p.length >= 2);
  if (!parts.length) return;
  return asks.find((a) => {
    const text = norm(a.text);
    let from = 0;
    for (const p of parts) {
      const i = text.indexOf(p, from);
      if (i < 0) return false;
      from = i + p.length;
    }
    return true;
  });
}

const ID = /^[\w-]{1,32}$/;
/** 时刻和提问相差这么久以内，算同一件事 */
const ASK_WINDOW = 3 * 60_000;
const QUOTE_MAX = 120;

/** 时刻没写原话时，用同一时间（同一块白板）的那条提问补上 */
export function askNear(at: number, asks: Ask[]): Ask | undefined {
  let best: Ask | undefined;
  for (const a of asks) if (Math.abs(a.at - at) <= ASK_WINDOW && (!best || Math.abs(a.at - at) < Math.abs(best.at - at))) best = a;
  return best;
}

export const clipQuote = (text: string) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > QUOTE_MAX ? t.slice(0, QUOTE_MAX - 1) + "…" : t;
};
const DAY = 86_400_000;

const stamp = (t: number) => {
  const d = new Date(t);
  return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** 「2026-10-02 14:15」「10-2 14:15」「2026-10-02」→ 时间戳 */
function parseAt(s: string, now = Date.now()): number | undefined {
  const m = s.trim().match(/^(?:(\d{4})[-/.])?(\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?$/);
  if (!m) return;
  const year = m[1] ? Number(m[1]) : new Date(now).getFullYear();
  const t = new Date(year, Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 12), Number(m[5] ?? 0)).getTime();
  // 没写年份又落在未来：是去年
  return !m[1] && t > now + DAY ? new Date(year - 1, Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 12), Number(m[5] ?? 0)).getTime() : t;
}

export interface StoryContext {
  story: StoryStore;
  /** 空间里的普通白板 */
  boards(): { id: string; name: string }[];
  /** 一块白板上用户的提问，旧的在前 */
  asks(id: string): Ask[];
  /** 方向白板上现在的方向（根节点） */
  directions(): { id: string; title: string }[];
}

const result = (s: string) => ({ content: [{ type: "text" as const, text: s }], details: {} });

/** 给 AI 看的故事现状 */
export function storyText(ctx: StoryContext, recent = 4) {
  const { threads, moments, suggestions, coveredUntil } = ctx.story.story;
  if (!threads.length && !moments.length) return "（还没有写过故事）";
  const dirs = new Map(ctx.directions().map((d) => [d.id, d.title]));
  const lines = threads.map((t) => {
    const ms = moments.filter((m) => m.thread === t.id).sort((a, b) => a.at - b.at);
    const shown = ms.slice(-recent).map((m) => `    - [${m.id}] ${stamp(m.at)} ${m.kind}「${m.title}」${m.key ? " ★" : ""}${m.quote ? ` 原话：${m.quote.slice(0, 40)}` : ""}`);
    return (
      `- 线 [${t.id}]「${t.title}」：${t.arc}\n  方向：${t.directions.map((id) => `「${dirs.get(id) ?? `已不在的方向 ${id}`}」`).join("、") || "（无）"}\n` +
      `  共 ${ms.length} 个时刻${ms.length > recent ? `，最近 ${recent} 个` : ""}：\n${shown.join("\n")}`
    );
  });
  const sug = suggestions.map((s) => `- ${s.text}（依据 ${s.basis.join("、")}）`);
  return `${lines.join("\n")}\n\n现在的建议：\n${sug.join("\n") || "（无）"}${coveredUntil ? `\n\n提问读到了 ${stamp(coveredUntil)}` : ""}`;
}

const MAX_ASKS_CHARS = 30_000;

export function createStoryTools(ctx: StoryContext) {
  const asks = defineTool({
    name: "space_asks",
    label: "读用户的提问",
    description:
      "读空间里各块白板上用户问过 AI 的话（原话，带时间），以及 AI 回答的开头。用户的思路主要体现在这些提问里：他在追问什么、改口了什么、反复要求什么。写故事的关键时刻时从这里摘原话。",
    parameters: Type.Object({
      since: Type.Optional(Type.String({ description: "从什么时候起（YYYY-MM-DD 或 YYYY-MM-DD HH:mm）；省略时从上次写故事读到的地方接着读，从没写过则读全部" })),
      boards: Type.Optional(Type.Array(Type.String(), { description: "只读这些白板（id）；省略为全部" })),
    }),
    activity: () => ({ label: "读用户的提问" }),
    execute: async (_id, { since, boards }) => {
      const from = since ? parseAt(since) : ctx.story.story.coveredUntil;
      if (since && from === undefined) throw new Error(`since 要写成 YYYY-MM-DD：${since}`);
      const list = ctx.boards().filter((b) => !boards?.length || boards.includes(b.id));
      const out: string[] = [];
      let size = 0, count = 0, cut = false;
      for (const b of list) {
        const items = ctx.asks(b.id).filter((a) => from === undefined || a.at > from);
        if (!items.length) continue;
        const lines = items.map((a) => `  ${stamp(a.at)}  ${a.text.replace(/\s+/g, " ").slice(0, 400)}${a.reply ? `\n      → AI：${a.reply}` : ""}`);
        const block = `[${b.id}]「${b.name}」\n${lines.join("\n")}`;
        if (size + block.length > MAX_ASKS_CHARS) { cut = true; break; }
        out.push(block);
        size += block.length;
        count += items.length;
      }
      if (!out.length) return result(from ? `${stamp(from)} 之后没有新的提问` : "空间里还没有提问");
      return result(
        `${from ? `${stamp(from)} 之后` : "全部"}的提问，共 ${count} 条（按白板，旧的在前）：\n\n${out.join("\n\n")}` +
          (cut ? "\n\n（内容太多，后面的白板没列出；用 boards 或 since 分批读）" : ""),
      );
    },
  });

  const read = defineTool({
    name: "story_read",
    label: "读故事",
    description: "读方向的故事现在的样子：每条线的标题、走向、涉及的方向和关键时刻（含 id），以及现在的建议。",
    parameters: Type.Object({ thread: Type.Optional(Type.String({ description: "只看这条线的全部时刻" })) }),
    activity: () => ({ label: "读故事" }),
    execute: async (_id, { thread }) => {
      if (!thread) return result(storyText(ctx));
      const t = ctx.story.story.threads.find((x) => x.id === thread);
      if (!t) throw new Error(`没有线 ${thread}`);
      const ms = ctx.story.story.moments.filter((m) => m.thread === thread).sort((a, b) => a.at - b.at);
      return result(`线 [${t.id}]「${t.title}」：${t.arc}\n${ms.map((m) => `- [${m.id}] ${stamp(m.at)} ${m.kind}「${m.title}」${m.key ? " ★" : ""}：${m.outcome}${m.quote ? `\n  原话：${m.quote}` : ""}`).join("\n")}`);
    },
  });

  const update = defineTool({
    name: "story_update",
    label: "写故事",
    description:
      "更新方向的故事：新建或修改线、追加关键时刻、删除写错的时刻、整体替换建议。原话（quote）必须摘自 space_asks 里用户的提问，会核对，对不上的整次拒绝。",
    parameters: Type.Object({
      threads: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.String({ description: "线的 id：已有的线用原 id 修改；新线自己起一个简短的英文 id（如 money、product）" }),
            title: Type.String({ description: "线的标题，像一句话，≤ 16 字，如「AI 时代，我的钱在哪」" }),
            arc: Type.String({ description: "这条线怎么走到现在，两三句，≤ 90 字；只写已经发生的，不写以后会怎样" }),
            directions: Type.Array(Type.String(), { description: "涉及的方向（方向白板上的根节点 id）" }),
          }),
        ),
      ),
      moments: Type.Optional(
        Type.Array(
          Type.Object({
            thread: Type.String({ description: "所在的线 id" }),
            at: Type.String({ description: "发生的时间 YYYY-MM-DD HH:mm（提问的时间）" }),
            kind: Type.Union(MOMENT_KINDS.map((k) => Type.Literal(k))),
            title: Type.String({ description: "≤ 12 字，说清这一刻，如「旁观 → 我自己」" }),
            quote: Type.Optional(Type.String({ description: "用户提问的原话，可以用……省略中间；没有合适原话时省略" })),
            outcome: Type.String({ description: "一两句：这一刻得出了什么、意味着什么，≤ 70 字" }),
            board: Type.Optional(Type.String({ description: "发生在哪块白板（id）" })),
            node: Type.Optional(Type.String({ description: "对应的节点 id（那块白板上的）" })),
            key: Type.Optional(Type.Boolean({ description: "这条线最关键的几刻之一（转折、卡住、定下来的事）" })),
          }),
        ),
      ),
      removeMoments: Type.Optional(Type.Array(Type.String(), { description: "删除写错的时刻（id）" })),
      suggestions: Type.Optional(
        Type.Array(
          Type.Object({
            thread: Type.Optional(Type.String({ description: "主要关于哪条线；跨线的省略" })),
            text: Type.String({ description: "一条从故事里看出来的观察或建议，≤ 110 字；不预测、不替用户做决定" }),
            basis: Type.Array(Type.String(), { description: "依据的时刻 id（可以引用这次新加的，用「新#序号」表示这次 moments 里的第几个，从 1 开始）" }),
          }),
        ),
      ),
    }),
    activity: () => ({ label: "写故事" }),
    execute: async (_id, { threads, moments, removeMoments, suggestions }) => {
      const s = ctx.story.story;
      const errors: string[] = [];
      const boardIds = new Set(ctx.boards().map((b) => b.id));
      const dirIds = new Set(ctx.directions().map((d) => d.id));
      const threadIds = new Set([...s.threads.map((t) => t.id), ...(threads ?? []).map((t) => t.id)]);
      for (const t of threads ?? []) {
        if (!ID.test(t.id)) errors.push(`线 id 只能用字母、数字、- 和 _：${t.id}`);
        const bad = t.directions.filter((d) => !dirIds.has(d));
        if (bad.length) errors.push(`线「${t.title}」的方向不存在：${bad.join("、")}`);
      }
      const now = Date.now();
      const added: StoryMoment[] = [];
      (moments ?? []).forEach((m, i) => {
        const where = `第 ${i + 1} 个时刻「${m.title}」`;
        if (!threadIds.has(m.thread)) return errors.push(`${where}：没有线 ${m.thread}`);
        const at = parseAt(m.at, now);
        if (at === undefined) return errors.push(`${where}：时间要写成 YYYY-MM-DD HH:mm：${m.at}`);
        if (m.board && !boardIds.has(m.board)) return errors.push(`${where}：白板 ${m.board} 不在这个空间里`);
        let quote = m.quote?.trim() || undefined;
        const pool = m.board ? ctx.asks(m.board) : ctx.boards().flatMap((b) => ctx.asks(b.id));
        if (quote) {
          if (!quoteFrom(quote, pool)) return errors.push(`${where}：原话「${quote.slice(0, 40)}」在${m.board ? "这块白板" : ""}用户的提问里找不到，请照 space_asks 摘录（可以用……省略），或者去掉 quote（会自动用同一时间的提问补上）`);
        } else {
          // 没写原话：同一时间的那条提问就是原话
          const ask = askNear(at, pool);
          if (ask) quote = clipQuote(ask.text);
        }
        added.push({
          id: "m" + nanoid(6),
          thread: m.thread,
          at,
          kind: m.kind,
          title: m.title.trim().slice(0, 24),
          ...(quote ? { quote } : {}),
          outcome: m.outcome.trim().slice(0, 160),
          ...(m.board ? { board: m.board } : {}),
          ...(m.node ? { node: m.node } : {}),
          ...(m.key ? { key: true } : {}),
        });
      });
      const removing = new Set(removeMoments ?? []);
      for (const id of removing) if (!s.moments.some((m) => m.id === id)) errors.push(`没有时刻 ${id}`);
      const known = new Set([...s.moments.filter((m) => !removing.has(m.id)).map((m) => m.id), ...added.map((m) => m.id)]);
      const resolve = (b: string) => {
        const n = b.match(/^新#?(\d+)$/);
        return n ? added[Number(n[1]) - 1]?.id : b;
      };
      const sugs = (suggestions ?? []).map((x, i) => {
        const basis = x.basis.map(resolve);
        const bad = x.basis.filter((_, k) => !basis[k] || !known.has(basis[k]!));
        if (bad.length) errors.push(`第 ${i + 1} 条建议引用的时刻不存在：${bad.join("、")}`);
        if (x.thread && !threadIds.has(x.thread)) errors.push(`第 ${i + 1} 条建议的线不存在：${x.thread}`);
        return { ...(x.thread ? { thread: x.thread } : {}), text: x.text.trim().slice(0, 220), basis: basis.filter(Boolean) as string[] };
      });
      if (errors.length) throw new Error(`没有写入，请改正后重试：\n${errors.map((e) => `- ${e}`).join("\n")}`);

      for (const t of threads ?? []) {
        const next = { id: t.id, title: t.title.trim().slice(0, 30), arc: t.arc.trim().slice(0, 200), directions: [...new Set(t.directions)] };
        const i = s.threads.findIndex((x) => x.id === t.id);
        if (i >= 0) s.threads[i] = next;
        else s.threads.push(next);
      }
      s.moments = [...s.moments.filter((m) => !removing.has(m.id)), ...added].sort((a, b) => a.at - b.at);
      if (suggestions) s.suggestions = sugs;
      ctx.story.save();
      const parts = [
        threads?.length ? `线 ${threads.length} 条` : "",
        added.length ? `新时刻 ${added.length} 个（${added.map((m, i) => `新#${i + 1}=${m.id}`).join("，")}）` : "",
        removing.size ? `删除 ${removing.size} 个时刻` : "",
        suggestions ? `建议 ${sugs.length} 条` : "",
      ].filter(Boolean);
      return result(`已写入：${parts.join("；") || "没有改动"}`);
    },
  });

  return [asks, read, update];
}

/** 写故事的规则（方向白板的 system prompt 里） */
export const STORY_RULES = `方向的故事（story_update）——方向树写「现在」，故事写「怎么走到这里」：
- 线：横跨几个方向的同一件心事（例如「AI 时代，我的钱在哪」串起几个找机会的方向；「思考 IDE：做给谁、怎么不乱」串起产品相关的方向）。一般 2~5 条，零散的放进一条「其他」。arc 写这条线怎么走到现在，不写以后会怎样。
- 关键时刻：真正改变了思路的那几下——提出了什么、追问什么、在哪里转了向、卡在哪、试了什么、得出了什么、坚持了什么、放弃了什么。用户的思路主要在他的提问里（space_asks），白板里的结论用来写 outcome。
  - at 写成那条提问的时间（space_asks 里的）并写上 board：没写 quote 时会自动用那条提问的原话；想只摘其中一句就写 quote（可以用……省略中间）。来自白板结论、没有对应提问的时刻，at 写结论出现的时间。
  - 同一个意思反复问只记一次（记成「追问」或「坚持」，outcome 里说问了几次）；测试、寒暄、「继续」「展开」这类不记。
  - 每条线每次整理 0~2 个；key 只给这条线最关键的那几刻。
  - 已经写下的时刻是历史，不要改；写错了才用 removeMoments 删掉重写。
- 建议：2~4 条，从故事里看出来的观察（例如几个方向都停在第一轮、几条线其实在回答同一个问题、某块白板该归进哪条线、用户反复说同一类话说明什么），每条写依据的时刻。只是建议：不预测接下来会怎样，不替用户做决定。每次整体替换。`;
