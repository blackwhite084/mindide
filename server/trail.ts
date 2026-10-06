// 思路脉络：每块白板自己的一份，像压缩对话记录一样，把用户在这块白板上的对话压成几步——只记用户的思维走向。
// 整理方向时，先给上次之后有新对话的白板各补一段（只看新增的，旧的步骤不动），方向白板再拿各块白板的脉络串成方向和故事。
// 存在白板目录下的 trail.json
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nanoid } from "nanoid";
import { getRuntime, listModels, resolveModel } from "./agents.ts";
import { settings } from "./settings.ts";
import { MOMENT_KINDS, trivialAsk, type Ask, type MomentKind } from "./story.ts";
import type { Change } from "./types.ts";

export interface TrailStep {
  id: string;
  at: number;
  /** 对应的提问（对话记录里的消息 id） */
  ask?: string;
  kind: MomentKind;
  title: string;
  outcome: string;
}

export interface BoardTrail {
  /** 整块白板到现在的脉络 */
  summary: string;
  steps: TrailStep[];
  /** 压缩到了哪条提问（时间）；之后的是新对话 */
  coveredUntil?: number;
  updatedAt?: number;
}

export function readTrail(dir: string): BoardTrail {
  const file = join(dir, "trail.json");
  if (existsSync(file)) {
    try {
      return { summary: "", steps: [], ...JSON.parse(readFileSync(file, "utf8")) };
    } catch {
      // 坏了就从头压
    }
  }
  return { summary: "", steps: [] };
}

export const writeTrail = (dir: string, trail: BoardTrail) => writeFileSync(join(dir, "trail.json"), JSON.stringify(trail));

const stamp = (t: number) => {
  const d = new Date(t);
  return `${d.getMonth() + 1}-${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

// 用到时再生成：和 story.ts 互相引用，模块初始化时 MOMENT_KINDS 可能还没有
const system = () => `你在给一块思维白板写「思路脉络」：像压缩对话记录一样，把用户在这块白板上的对话压成几步，只记用户的思维走向——他想弄明白什么、追问了什么、在哪改了口、卡在哪、坚持什么、放弃了什么、得出了什么。AI 做了多少工作不重要，重要的是用户的想法怎么变。

只输出一个 JSON 对象，不要任何别的文字：
{"summary": "…", "steps": [{"ask": "提问编号", "kind": "…", "title": "…", "outcome": "…"}]}

- summary：整块白板到现在的脉络，两三句，不超过 120 字。有「之前的脉络」时结合新对话重写，不要只写新的部分。
- steps：这次新对话里值得记的几步。大约每 2~4 条有内容的提问记一步，少了会漏掉转折；新冒出来的想法、用户改口和反复强调的要求一定要记。
  - 琐碎的不记（「继续」「展开」「写吧」、测试、只是让 AI 动手的话）；同一个意思反复说只记一步，kind 用 坚持 或 追问，outcome 里写说了几次。
  - ask：对应的编号（必填）：提问照 # 后面的抄；来自用户亲手写的内容时照 @ 后面的抄。
  - kind 只用这些：${MOMENT_KINDS.join(" ")}。
    在这块白板上开头的问题用 起点（整块白板的第一问）、提出 或 尝试；追问 是接着上一个回答往深里问；转折 是用户改口、纠正、换方向；坚持 是同一个要求说了好几遍；卡住 是提出了还没有答案的难题；结论、发现 是这一问得出了关键的东西；放弃 是明确不要某条路了。
  - title：不超过 12 字，写这一步思路上发生了什么（想要什么、改了什么、卡在哪、得出了什么），不要写成话题名。✗「Muse硬件agent」✓「Muse 会催生什么生意」；✗「物理层入行」✓「想进机器人和算力，从哪入行」。
  - outcome：不超过 60 字，这一问得出了什么、对用户意味着什么。`;

export interface CompactInput {
  name: string;
  trail: BoardTrail;
  /** 这块白板的全部提问，旧的在前 */
  asks: Ask[];
  /** 这块白板的修改记录：看每一轮新建了什么 */
  changes: Change[];
  /** 没在设置里选模型时用的模型（provider/id），一般是白板 AI 正在用的 */
  modelKey?: string;
}

/** 新的对话：上次压缩之后的提问 */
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
  const firstReal = asks.find((a) => !trivialAsk(a.text));
  const made = new Map<string, string[]>();
  for (const c of changes) {
    const turn = c.actor.turn;
    if (!turn || c.entity !== "node" || c.op !== "create" || !c.title) continue;
    const list = made.get(turn) ?? [];
    if (list.length < 8) list.push(`「${c.title}」`);
    made.set(turn, list);
  }
  const lines = fresh.map((a) => {
    const flag = a.id === firstReal?.id ? "（整块白板的第一问）" : trivialAsk(a.text) ? "（琐碎）" : "";
    const nodes = made.get(a.id);
    return (
      `#${a.id} ${stamp(a.at)}${flag} 用户：${a.text.replace(/\s+/g, " ").slice(0, 600)}` +
      (a.reply ? `\n   AI 回答开头：${a.reply}` : "") +
      (nodes?.length ? `\n   这一轮在白板上新建了：${nodes.join("")}` : "")
    );
  });
  const before = trail.steps.slice(-4).map((s) => `- ${stamp(s.at)} ${s.kind}「${s.title}」：${s.outcome}`);
  return (
    `白板「${name}」\n\n之前的脉络：${trail.summary || "（还没有，这是第一次）"}` +
    (before.length ? `\n之前记下的最后几步：\n${before.join("\n")}` : "") +
    `\n\n新的对话（旧的在前）：\n${lines.join("\n\n") || "（没有新的提问）"}` +
    (written.length ? `\n\n这段时间用户亲手写的内容：\n${written.map((w) => `@${w.id} ${stamp(w.at)} 「${w.title || "未命名"}」${w.text ? `：${w.text}` : ""}`).join("\n")}` : "")
  );
}

/** 从模型的回答里取出 JSON 对象 */
function parseJson(text: string): any {
  const body = text.replace(/```(?:json)?/g, "");
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("回答里没有 JSON");
  return JSON.parse(body.slice(start, end + 1));
}

/** 按规则核对模型给的步骤，不合格的丢掉 */
function cleanSteps(raw: unknown, fresh: Ask[], all: Ask[], trail: BoardTrail, written: Written[]): TrailStep[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map(fresh.map((a) => [a.id, a]));
  const byW = new Map(written.map((w) => [w.id, w]));
  const firstReal = all.find((a) => !trivialAsk(a.text));
  const seen = new Set<string>();
  const out: TrailStep[] = [];
  for (const s of raw) {
    const ref = String(s?.ask ?? "").replace(/^[#@]/, "");
    const w = byW.get(ref);
    if (w) {
      // 来自用户亲手写的内容：没有提问
      const title = String(s.title ?? "").trim().slice(0, 24);
      if (!title || seen.has(w.id)) continue;
      seen.add(w.id);
      const kind = MOMENT_KINDS.includes(s.kind) ? (s.kind as MomentKind) : "提出";
      out.push({ id: "s" + nanoid(5), at: w.at, kind: kind === "追问" ? "提出" : kind, title, outcome: String(s.outcome ?? "").trim().slice(0, 140) });
      continue;
    }
    const ask = byId.get(ref);
    if (!ask || seen.has(ask.id) || trivialAsk(ask.text)) continue;
    let kind = MOMENT_KINDS.includes(s.kind) ? (s.kind as MomentKind) : "提出";
    const first = ask.id === firstReal?.id;
    // 白板上的第一问不是追问；起点只能是第一问
    if (first && (kind === "追问" || kind === "坚持")) kind = "起点";
    if (!first && kind === "起点") kind = trail.steps.length || out.length ? "提出" : "起点";
    const title = String(s.title ?? "").trim().slice(0, 24);
    if (!title) continue;
    seen.add(ask.id);
    out.push({ id: "s" + nanoid(5), at: ask.at, ask: ask.id, kind, title, outcome: String(s.outcome ?? "").trim().slice(0, 140) });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** 和白板上的 AI 用同一个模型：设置里选的，没选时是 agent 会话的默认模型 */
async function model(fallback?: string) {
  return (await resolveModel(settings.model)) ?? (await resolveModel(fallback)) ?? (await resolveModel((await listModels())[0]?.key));
}

/** 给一块白板补上新对话的脉络；没有新对话时原样返回 */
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
    { systemPrompt: system(), messages: [{ role: "user", content: prompt(input), timestamp: Date.now() }] },
    m.reasoning ? { reasoning: "low" } : {},
  );
  if (res.stopReason === "error") throw new Error(res.errorMessage || "模型出错");
  const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  const json = parseJson(text);
  const steps = cleanSteps(json.steps, fresh, input.asks, input.trail, written);
  return {
    summary: String(json.summary ?? input.trail.summary ?? "").trim().slice(0, 300),
    steps: [...input.trail.steps, ...steps],
    coveredUntil: last,
    updatedAt: Date.now(),
  };
}

/** 给 AI 看的一块白板的脉络。fresh：只把这个时间之后的步骤标为新 */
export function trailText(boardId: string, trail: BoardTrail, fresh?: number, full = true) {
  if (!trail.summary && !trail.steps.length) return "（还没有脉络）";
  const steps = full ? trail.steps : trail.steps.filter((s) => fresh === undefined || s.at > fresh);
  const lines = steps.map((s) => `  - [${boardId}/${s.id}] ${stamp(s.at)} ${s.kind}「${s.title}」：${s.outcome}${fresh === undefined || s.at > fresh ? " 〔新〕" : ""}`);
  const hidden = trail.steps.length - steps.length;
  return `脉络：${trail.summary}\n${lines.join("\n")}${hidden ? `\n  （之前还有 ${hidden} 步，没有变化，需要时用 boards 参数单独看）` : ""}`;
}
