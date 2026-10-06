// 思维链路：每块白板自己的一份，由 AI 用几百字讲清楚用户在这块白板上的思路是怎么走的（研究的对象、追问、改口、卡在哪、得出了什么），
// 关键处标上对应提问的编号，方便后面引用原话。整理方向时，先给上次之后有新对话的白板续写（只看新增的对话，旧的由上一版链路代表），
// 方向白板再把所有白板的链路放在一起，整理方向树和故事。存在白板目录下的 trail.json
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRuntime, listModels, resolveModel } from "./agents.ts";
import { settings } from "./settings.ts";
import { trivialAsk, type Ask } from "./story.ts";
import type { Change } from "./types.ts";

export interface BoardTrail {
  /** 几百字的思维链路，关键处带（#提问编号）或（@亲手写的内容编号） */
  narrative: string;
  /** 链路的第一句，列表里用 */
  summary: string;
  /** 写到了哪条提问 / 哪次亲手修改（时间）；之后的是新的 */
  coveredUntil?: number;
  updatedAt?: number;
}

/** 链路的写法变了要重写时加一 */
const TRAIL_VERSION = 2;
const EMPTY: BoardTrail = { narrative: "", summary: "" };

export function readTrail(dir: string): BoardTrail {
  const file = join(dir, "trail.json");
  if (existsSync(file)) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      // 旧版（一条条步骤）的不要了，重写
      if (saved.version === TRAIL_VERSION) return { ...EMPTY, ...saved };
    } catch {
      // 坏了就重写
    }
  }
  return { ...EMPTY };
}

export const writeTrail = (dir: string, trail: BoardTrail) => writeFileSync(join(dir, "trail.json"), JSON.stringify({ ...trail, version: TRAIL_VERSION }));

const stamp = (t: number) => {
  const d = new Date(t);
  return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

const SYSTEM = `你在给一块思维白板写「思维链路」：用 300~600 字，像讲给一个没看过这块白板的人听那样，按时间讲清楚用户在这块白板上的思路是怎么走的——一开始想弄明白什么、研究的对象是谁，接着追问了什么、在哪里改了口、反复强调了什么、卡在哪、得出了什么、还悬着什么。

- 写用户的思维，不写 AI 做了多少工作；AI 的回答只在它改变或推进了用户的想法时提一句（得出了什么）。
- 主语写清楚：每一段都点明在讨论的对象（例如「Pi Durable 和 Pi 为什么要分开做」），不要用「它」「这个」指代不明的东西。
- 用户的原意要准：疑问就写疑问、没懂就写没懂，不要拔高成「质疑」「反驳」；用户没说的不要替他说。
- 关键的地方在句末用括号标出对应的编号：用户的提问写（#编号），用户亲手写的内容写（@编号），编号照材料里的抄。琐碎的提问（继续、展开、写吧）不用提。
- 有「之前的思维链路」时：在它的基础上续写或改写成一份新的完整链路（旧的部分可以压缩，但关键处和它们的编号要保留），不要只写新增的部分。
- 只输出链路正文（可以分两三段），不要标题、列表和任何额外说明。`;

export interface CompactInput {
  name: string;
  trail: BoardTrail;
  /** 这块白板的全部提问，旧的在前 */
  asks: Ask[];
  /** 这块白板的修改记录：看每一轮新建了什么、用户亲手写了什么 */
  changes: Change[];
  /** 没在设置里选模型时用的模型（provider/id），一般是白板 AI 正在用的 */
  modelKey?: string;
}

/** 新的对话：上次写链路之后的提问 */
export const freshAsks = (trail: BoardTrail, asks: Ask[]) => asks.filter((a) => trail.coveredUntil === undefined || a.at > trail.coveredUntil);

/** 用户亲手写的内容（新建或改了标题、正文的节点），也是思路的一部分：例如贴进来要拆解的文章 */
export interface Written {
  id: string;
  at: number;
  title: string;
  text: string;
}

export function writtenBy(changes: Change[], since?: number): Written[] {
  const out: Written[] = [];
  for (const c of changes) {
    if (c.actor.kind !== "user" || c.entity !== "node" || c.op === "delete" || c.actor.via) continue;
    if (since !== undefined && c.at <= since) continue;
    const md = typeof c.after?.md === "string" ? c.after.md : "";
    const title = typeof c.after?.title === "string" ? c.after.title : c.title;
    const text = md.replace(/\s+/g, " ").trim();
    if (text.length < 20 && !(title && title.length >= 4)) continue;
    out.push({ id: `w${c.seq}`, at: c.at, title: title || "", text: text.slice(0, 300) });
  }
  return out;
}

function prompt({ name, trail, asks, changes }: CompactInput) {
  const fresh = freshAsks(trail, asks);
  const written = writtenBy(changes, trail.coveredUntil);
  const made = new Map<string, string[]>();
  for (const c of changes) {
    const turn = c.actor.turn;
    if (!turn || c.entity !== "node" || c.op !== "create" || !c.title) continue;
    const list = made.get(turn) ?? [];
    if (list.length < 8) list.push(`「${c.title}」`);
    made.set(turn, list);
  }
  const lines = fresh.map((a) => {
    const nodes = made.get(a.id);
    return (
      `#${a.id} ${stamp(a.at)}${trivialAsk(a.text) ? "（琐碎）" : ""} 用户：${a.text.replace(/\s+/g, " ").slice(0, 600)}` +
      (a.reply ? `\n   AI 回答开头：${a.reply}` : "") +
      (nodes?.length ? `\n   这一轮 AI 在白板上新建了：${nodes.join("")}` : "")
    );
  });
  return (
    `白板「${name}」\n\n之前的思维链路：\n${trail.narrative || "（还没有，这是第一次）"}` +
    `\n\n新的对话（旧的在前）：\n${lines.join("\n\n") || "（没有新的提问）"}` +
    (written.length ? `\n\n这段时间用户亲手写的内容：\n${written.map((w) => `@${w.id} ${stamp(w.at)} 「${w.title || "未命名"}」${w.text ? `：${w.text}` : ""}`).join("\n")}` : "")
  );
}

/** 去掉编号对不上的标注，免得后面引用到不存在的提问 */
function cleanMarks(text: string, ids: Set<string>) {
  return text.replace(/[（(]\s*([#@][\w-]+(?:\s*[、,，\s]\s*[#@][\w-]+)*)\s*[）)]/g, (_, list: string) => {
    const kept = list.split(/\s*[、,，\s]\s*/).filter((x) => ids.has(x.slice(1)));
    return kept.length ? `（${kept.join("、")}）` : "";
  });
}

/** 和白板上的 AI 用同一个模型：设置里选的，没选时是 agent 会话的默认模型 */
async function model(fallback?: string) {
  return (await resolveModel(settings.model)) ?? (await resolveModel(fallback)) ?? (await resolveModel((await listModels())[0]?.key));
}

const NARRATIVE_MAX = 1500;

/** 给一块白板续写思维链路；没有新内容时原样返回 */
export async function compactTrail(input: CompactInput): Promise<BoardTrail> {
  const fresh = freshAsks(input.trail, input.asks);
  const written = writtenBy(input.changes, input.trail.coveredUntil);
  if (!fresh.length && !written.length) return input.trail;
  const last = Math.max(...fresh.map((a) => a.at), ...written.map((w) => w.at));
  // 新对话全是琐碎的、也没有亲手写的内容：直接记到这里
  if (fresh.every((a) => trivialAsk(a.text)) && !written.length) return { ...input.trail, coveredUntil: last, updatedAt: Date.now() };
  const m = await model(input.modelKey);
  if (!m) throw new Error("没有可用的模型");
  const runtime = await getRuntime();
  const res = await runtime.completeSimple(
    m,
    { systemPrompt: SYSTEM, messages: [{ role: "user", content: prompt(input), timestamp: Date.now() }] },
    m.reasoning ? { reasoning: "low" } : {},
  );
  if (res.stopReason === "error") throw new Error(res.errorMessage || "模型出错");
  const raw = res.content.map((c) => (c.type === "text" ? c.text : "")).join("").trim();
  if (!raw) throw new Error("模型没有写出链路");
  const ids = new Set([...input.asks.map((a) => a.id), ...writtenBy(input.changes).map((w) => w.id)]);
  const narrative = cleanMarks(raw.replace(/^#+\s.*\n/, ""), ids).trim().slice(0, NARRATIVE_MAX);
  const summary = (narrative.split(/(?<=[。！？])/)[0] ?? "").replace(/[（(][#@][^）)]*[）)]/g, "").trim().slice(0, 100);
  return { narrative, summary, coveredUntil: last, updatedAt: Date.now() };
}

/** 给 AI 看的一块白板的思维链路。since：这个时间之后更新过的标出来 */
export function trailText(trail: BoardTrail, since?: number) {
  if (!trail.narrative) return "（还没有思维链路）";
  const fresh = since === undefined || (trail.updatedAt ?? 0) > since;
  return `${trail.narrative}${fresh ? "\n〔上次写故事之后有更新〕" : ""}`;
}
