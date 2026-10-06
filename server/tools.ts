import { Type, type TSchema } from "typebox";
import { defineTool, type ToolArgs, type ToolDef } from "./activity.ts";
import { firstLine, normalizeDue, type BoardStore } from "./store.ts";
import { cleanState, isTemplate, WIDGET_GUIDE, widgetStateText } from "./widget.ts";
import { findSkill, listSkills, resolveTemplate, skillBlock } from "./skills.ts";
import { resolveProps } from "./widgetTemplates.ts";
import type { Guard, Write } from "./bounds.ts";
import { asActor, changeText, type ChangeLog } from "./changes.ts";
import type { Actor } from "./types.ts";

export interface ToolContext {
  store: BoardStore;
  /** 修改者：记进变更日志，名字显示在“已修改”里 */
  actor: () => Actor;
  /** 变更日志：canvas_history 查询用 */
  changes?: ChangeLog;
  /** 新建节点未指定 parentId 时的默认父节点（通常是用户选中的节点） */
  defaultParent: () => string | null;
  /** 用户所在的子白板（undefined 为主白板）：没有选中节点时新主题放在这里 */
  view?: () => string | undefined;
  dispatch?: (title: string, instructions: string, contextNodeIds: string[]) => string;
  /** 领取流式生成时预先放上白板的草稿节点 */
  claimDraft?: (toolCallId: string) => string | undefined;
  /** 允许使用技能（use_skill） */
  skills?: boolean;
  /** 当前这条消息的改动范围；没有时不限 */
  guard?: () => Guard | undefined;
}

const result = (s: string, nodeId?: string) => ({
  content: [{ type: "text" as const, text: s }],
  details: { nodeId },
});

function must(ctx: ToolContext, id: string) {
  const node = ctx.store.resolve(id);
  if (!node) throw new Error(`节点 ${id} 不存在，先用 canvas_list 查看`);
  return node;
}

/** 等前端跑完组件，把运行结果告诉模型 */
async function widgetReport(ctx: ToolContext, id: string) {
  const r = await ctx.store.waitWidget(id);
  if (!r) return "（暂未收到运行结果：用户可能没有打开这个白板，或节点处于折叠状态）";
  if (!r.error) return "运行正常";
  // 模板的代码不归模型管：只可能是 props 传得不对，或者模板本身有问题
  return isTemplate(must(ctx, id))
    ? `运行报错（模板组件，代码你改不了；检查 props 是否合理，不行就告诉用户模板有问题）：\n${r.error}`
    : `运行报错，请用 canvas_edit_node 修复：\n${r.error}`;
}

export const tagAttr = (n: { tags?: string[] }) => (n.tags?.length ? ` tags="${n.tags.join(",")}"` : "");

const SIDE_DESC =
  "放在父节点的哪一边：left 左边、right 右边、bottom 下边（在父节点正下方，适合补充说明、结论或总结）；" +
  "省略时跟随父节点的展开方向（默认向右）。子树会沿这个方向继续展开。适合把正反两面、对立方案分在左右两边。";

const DUE_DESC =
  "日期 YYYY-MM-DD：计划什么时候做、截止日期、预计的里程碑。只写用户说过或材料里有的日期，不要凭空编；做完了打上「完成」标签。";
const ORDERED_DESC =
  "这个节点的子节点是否有先后顺序：true 有序（步骤、流程、排名、时间线、分阶段——顺序本身是信息，会显示序号并保持次序）；" +
  "false 无序（分类、候选项、要点罗列、标签——会铺成多列卡片墙）。默认无序，只有确有先后关系时才设 true。有序时按创建顺序依次新建子节点即可，不要在标题里自己写序号。";

const TAGS_DESC = "标签：自由文本的短标记（状态、类型、优先级……），不带 #；优先复用白板上已有的标签";

function parentOf(ctx: ToolContext, parentId: string | null | undefined) {
  if (parentId === null || parentId === "" || parentId === "root") return null;
  if (parentId === undefined) return ctx.defaultParent();
  return must(ctx, parentId).id;
}

/** 新主题默认放进用户选中节点所在的分组和白板；没有选中时放在用户所在的白板 */
function topicPlace(ctx: ToolContext, parent: string | null) {
  if (parent) return {};
  const focus = ctx.defaultParent();
  return focus ? { groupId: ctx.store.groupOf(focus), scope: ctx.store.scopeOf(focus) } : { scope: ctx.view?.() };
}

/** 新建节点这一项改动 */
function createWrite(ctx: ToolContext, parent: string | null): Write {
  return { op: "create", parent, scope: parent ? undefined : topicPlace(ctx, null).scope };
}

type CanvasToolDef<P extends TSchema, D> = ToolDef<P, D> & {
  /** 会改动白板的哪些地方，执行前统一按改动范围检查；只读的工具写 "none" */
  writes: "none" | ((args: ToolArgs<P>) => Write[]);
};

/** 画布工具：执行前先检查 writes；越界时连同已经放上白板的草稿一起撤掉。执行期间的改动记在 ctx.actor 名下 */
function canvasTool<P extends TSchema, D = unknown>(ctx: ToolContext, { writes, execute, ...def }: CanvasToolDef<P, D>) {
  return defineTool<P, D>({
    ...def,
    execute: (toolCallId, args, signal, onUpdate, extCtx) => {
      const g = ctx.guard?.();
      if (g && writes !== "none") {
        try {
          for (const w of writes(args)) g.check(w);
        } catch (e) {
          const draft = ctx.claimDraft?.(toolCallId);
          if (draft) ctx.store.deleteNode(draft);
          throw e;
        }
      }
      return asActor(ctx.actor(), () => execute(toolCallId, args, signal, onUpdate, extCtx));
    },
  });
}

/** 子白板的入口卡片 */
function mustBoard(ctx: ToolContext, id: string) {
  const node = must(ctx, id);
  if (!node.subboard) throw new Error(`节点 ${id} 不是子白板`);
  return node;
}

function mustGroup(ctx: ToolContext, id: string) {
  const group = ctx.store.resolveGroup(id);
  if (!group) throw new Error(`分组 ${id} 不存在，先用 canvas_list 查看`);
  return group;
}

export function createCanvasTools(ctx: ToolContext) {
  const tool = <P extends TSchema, D = unknown>(def: CanvasToolDef<P, D>) => canvasTool(ctx, def);

  // 参数校验在 writes 和 execute 里都会调用：参数有错时先报参数，再查范围
  const moveTarget = (id: string, parentId: string) => {
    const node = must(ctx, id);
    const target = parentOf(ctx, parentId);
    if (target && (target === node.id || ctx.store.isDescendant(target, node.id))) {
      throw new Error("不能挂到自己的子孙节点下");
    }
    if (target && ctx.store.scopeOf(target) !== ctx.store.scopeOf(node.id) && ctx.store.isInside(target, node.id)) {
      throw new Error("不能挂进自己这个子白板里面");
    }
    return { node, target };
  };
  const reorderTarget = (id: string, ids: string[]) => {
    const node = must(ctx, id);
    const resolved = ids.map((i) => must(ctx, i).id);
    const bad = resolved.find((i) => ctx.store.get(i)?.parentId !== node.id);
    if (bad) throw new Error(`节点 ${bad} 不是 ${node.id} 的子节点`);
    return { node, resolved };
  };

  /** 向用户提问，等用户在对话里回答后才返回 */
  const askUser = () =>
    tool({
      name: "ask_user",
      label: "提问",
      description:
        "向用户提问并等待回答：需求有歧义、有几个方向需要用户拍板、缺少只有用户知道的信息时使用。" +
        "一次可以问 1~4 个问题，每个问题可以给 2~4 个候选项（单选或多选），用户也总能自己输入回答；没有合适候选项时省略 options，让用户直接输入。" +
        "multiSelect 必须和 options 一起用；界面会自动标注「可多选」，不要在问题里自己写。" +
        "能合理假设的小事不要问，直接做。",
      parameters: Type.Object({
        questions: Type.Array(
          Type.Object({
            question: Type.String({ description: "完整的问题，以问号结尾" }),
            header: Type.Optional(Type.String({ description: "很短的标签，≤ 6 字，如「方向」「范围」" })),
            options: Type.Optional(
              Type.Array(
                Type.Object({
                  label: Type.String({ description: "候选项，1~8 字" }),
                  description: Type.Optional(Type.String({ description: "这个选项意味着什么、有什么取舍" })),
                }),
                { description: "2~4 个互斥的候选项（多选时可以不互斥）；不用自己加「其他」，用户总能自己输入" },
              ),
            ),
            multiSelect: Type.Optional(Type.Boolean({ description: "允许多选" })),
          }),
          { minItems: 1, maxItems: 4 },
        ),
      }),
      activity: (args) => {
        const questions = Array.isArray(args.questions) ? args.questions.filter((q) => q?.question) : [];
        const label = questions.length ? `提问：${questions.map((q) => q.header || q.question).join("、")}` : "提问…";
        // 多选却没给候选项：工具会报错让 AI 重问，这里不渲染表单
        if (questions.some((q) => q.multiSelect && !q.options?.length)) return { label };
        return { label, ask: { questions } };
      },
      writes: "none",
      execute: async (toolCallId, { questions }, signal) => {
        const bad = questions.find((q) => q.multiSelect && !q.options?.length);
        if (bad) throw new Error(`「${bad.question}」设了 multiSelect 却没有 options：请给出 2~4 个候选项后重新提问`);
        const answers = await ctx.store.waitAnswer(toolCallId, signal);
        const text = answers
          ? "用户的回答：\n" +
            questions
              .map((q, i) => {
                const a = answers[i];
                const parts = [...(a?.selected ?? []), ...(a?.text?.trim() ? [a.text.trim()] : [])];
                return `${i + 1}. ${q.question}\n   → ${parts.length ? parts.join("；") : "（未回答）"}`;
              })
              .join("\n")
          : "用户跳过了这些问题，请按你的判断继续。";
        return { content: [{ type: "text" as const, text }], details: { answers } };
      },
    });

  const list = tool({
    name: "canvas_list",
    label: "查看白板",
    description:
      "查看整棵思维树：每个节点的 id、标题、摘要和标签，缩进表示层级；有分组时按分组分段，有子白板时每个子白板单独一段。传 tag 时只列出带该标签的节点（平铺）。",
    parameters: Type.Object({ tag: Type.Optional(Type.String({ description: "只看带这个标签的节点，如 todo" })) }),
    activity: () => ({ label: "查看白板" }),
    writes: "none",
    execute: async (_id, { tag }) => result(ctx.store.outline(400, tag)),
  });

  const read = tool({
    name: "canvas_read",
    label: "读取节点",
    description: "读取一个或多个节点的完整正文",
    parameters: Type.Object({ ids: Type.Array(Type.String(), { description: "节点 id 列表" }) }),
    activity: ({ ids }, name) => ({ label: `读取 ${(ids ?? []).map((i) => name(i) || i).join("")}`, nodeId: ids?.[0] }),
    writes: "none",
    execute: async (_id, { ids }) =>
      result(
        ids
          .map((id) => {
            const n = must(ctx, id);
            if (n.kind === "widget") {
              const error = ctx.store.widgetResult(n.id)?.error;
              const state = widgetStateText(n.widget);
              // 模板组件不给代码：模型只需要知道用的哪个模板、传了什么参数
              const code = n.widget?.ref ? "" : `\n${n.md}\n`;
              const ref = n.widget?.ref ? ` ref="${n.widget.ref}"` : "";
              return `<widget id="${n.id}"${ref} parent="${n.parentId ?? "root"}" title="${n.title}" summary="${n.summary}"${tagAttr(n)}>${code}</widget>${state ? `\n${state}` : ""}${error ? `\n<runtime-error>\n${error}\n</runtime-error>` : ""}`;
            }
            return `<node id="${n.id}" parent="${n.parentId ?? "root"}" title="${n.title}" summary="${n.summary}"${tagAttr(n)}>\n${n.md}\n</node>`;
          })
          .join("\n\n"),
      ),
  });

  const history = tool({
    name: "canvas_history",
    label: "修改记录",
    description:
      "查看一个节点的修改记录（新的在前）：谁（用户 / AI / 后台任务 / 组件）在什么时候新建、修改、删除了它，改了哪些字段，以及连到它的关系线的变化。" +
      "用于回答「这是谁改的」「之前是什么样」，或者在恢复、撤回某次改动前先看清楚原来的内容。",
    parameters: Type.Object({
      id: Type.String({ description: "节点 id（已删除的节点也可以查）" }),
      limit: Type.Optional(Type.Number({ description: "最多返回几条，默认 20" })),
    }),
    activity: ({ id }, name) => ({ label: `查看 ${name(id) || id} 的修改记录`, nodeId: id }),
    writes: "none",
    execute: async (_id, { id, limit }) => {
      if (!ctx.changes) throw new Error("没有修改记录");
      const full = ctx.store.resolve(id)?.id ?? id;
      const list = ctx.changes.forNode(full, limit ?? 20);
      const name = (nid: string) => {
        const n = ctx.store.get(nid);
        return n ? `[${n.id}]「${n.title || firstLine(n.md, 16)}」` : `[${nid}]`;
      };
      return result(list.length ? list.map((c) => changeText(c, name)).join("\n") : `节点 ${id} 没有修改记录`, ctx.store.get(full)?.id);
    },
  });

  const create = tool({
    name: "canvas_create_node",
    label: "新建节点",
    description:
      "在思维树上新建一个内容节点。一个节点只讲一个要点；复杂内容拆成父节点 + 若干子节点。",
    // parentId 放在最前面：模型按顺序生成参数，草稿节点一出现就能挂到正确的位置
    parameters: Type.Object({
      parentId: Type.Optional(
        Type.String({ description: "父节点 id；传 root 表示新的主题。省略时挂在用户选中的节点下（没选中则为新主题）" }),
      ),
      title: Type.String({ description: "简短标题，≤ 16 字" }),
      summary: Type.String({ description: "一句话要点摘要，≤ 40 字，折叠时展示" }),
      md: Type.String({ description: "正文 Markdown，可展开查看；没有更多细节时可以为空" }),
      tags: Type.Optional(Type.Array(Type.String(), { description: TAGS_DESC })),
      side: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("bottom")], { description: SIDE_DESC })),
      ordered: Type.Optional(Type.Boolean({ description: ORDERED_DESC })),
      due: Type.Optional(Type.String({ description: DUE_DESC })),
    }),
    // 流式生成时标题可能还没写出来
    activity: ({ title }) => ({ label: title ? `新建「${title}」` : "新建节点…" }),
    writes: ({ parentId }) => [createWrite(ctx, parentOf(ctx, parentId))],
    execute: async (toolCallId, { title, summary, md, parentId, tags, side, ordered, due }) => {
      const parent = parentOf(ctx, parentId);
      if (due && !normalizeDue(due)) throw new Error(`日期要写成 YYYY-MM-DD：${due}`);
      const draftId = ctx.claimDraft?.(toolCallId);
      if (draftId) {
        ctx.store.updateNode(draftId, { title, summary, md, parentId: parent, draft: false, ...(tags ? { tags } : {}), ...(side ? { side } : {}), ...(ordered ? { ordered } : {}), ...(due ? { due } : {}) });
        return result(`已创建节点 ${draftId}`, draftId);
      }
      const node = ctx.store.createNode({ title, summary, md, parentId: parent, ...topicPlace(ctx, parent), tags, side, ordered: ordered || undefined, due }, true);
      return result(`已创建节点 ${node.id}`, node.id);
    },
  });

  const createWidget = tool({
    name: "canvas_create_widget",
    label: "新建组件",
    description: `在思维树上新建一个组件节点：一段自己写的 HTML/CSS/JS，在白板上直接运行，用于图表、SVG 插图、流程/结构示意、交互演示、小计算器、白板内容的自定义可视化等文字说不清的内容。\n${WIDGET_GUIDE}`,
    parameters: Type.Object({
      parentId: Type.Optional(
        Type.String({ description: "父节点 id；传 root 表示新的主题。省略时挂在用户选中的节点下（没选中则为新主题）" }),
      ),
      title: Type.String({ description: "简短标题，≤ 16 字" }),
      summary: Type.String({ description: "一句话说明这个组件展示什么，≤ 40 字，折叠时展示" }),
      code: Type.String({ description: "组件的 HTML 代码" }),
    }),
    activity: ({ title }) => ({ label: title ? `新建组件「${title}」` : "新建组件…" }),
    writes: ({ parentId }) => [createWrite(ctx, parentOf(ctx, parentId))],
    execute: async (toolCallId, { title, summary, code, parentId }) => {
      const parent = parentOf(ctx, parentId);
      const init = { kind: "widget" as const, title, summary, md: code, parentId: parent, open: true };
      const draftId = ctx.claimDraft?.(toolCallId);
      let id: string;
      if (draftId) {
        ctx.store.updateNode(draftId, { ...init, draft: false });
        id = draftId;
      } else id = ctx.store.createNode({ ...init, ...topicPlace(ctx, parent) }, true).id;
      return result(`已创建组件 ${id}，${await widgetReport(ctx, id)}`, id);
    },
  });

  const insertWidget = tool({
    name: "canvas_insert_widget",
    label: "插入组件",
    description:
      "在思维树上插入一个现成的组件模板（技能自带的看板等），只传模板名和参数，不需要写代码。可用的模板和参数见技能说明（use_skill 或用户指定的技能里的 <widget-templates>）。",
    parameters: Type.Object({
      parentId: Type.Optional(
        Type.String({ description: "父节点 id；传 root 表示新的主题。省略时挂在用户选中的节点下（没选中则为新主题）" }),
      ),
      template: Type.String({ description: "模板名，形如 技能名/模板名" }),
      props: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "模板参数，按模板的 props schema 传；省略的用默认值" })),
      title: Type.Optional(Type.String({ description: "简短标题，≤ 16 字；省略时用模板名称" })),
      summary: Type.Optional(Type.String({ description: "一句话说明，≤ 40 字" })),
    }),
    activity: ({ template }) => ({ label: template ? `插入组件 ${template}` : "插入组件…" }),
    // 模板不存在、参数不对时先报这个，再查范围
    writes: ({ parentId, template, props }) => (resolveTemplate(template, props), [createWrite(ctx, parentOf(ctx, parentId))]),
    execute: async (_id, { parentId, template, props, title, summary }) => {
      const { template: t, props: resolved } = resolveTemplate(template, props);
      const parent = parentOf(ctx, parentId);
      const node = ctx.store.createNode(
        {
          kind: "widget",
          title: title ?? t.title,
          summary: summary ?? "",
          md: "",
          widget: { ref: t.ref, props: resolved },
          parentId: parent,
          open: true,
          fold: t.fold,
          ...topicPlace(ctx, parent),
        },
        true,
      );
      return result(`已插入组件 ${node.id}（${t.ref}），${await widgetReport(ctx, node.id)}`, node.id);
    },
  });

  const edit = tool({
    name: "canvas_edit_node",
    label: "修改节点",
    description:
      "修改已有节点。正文优先用 edits 做局部替换（old 必须在原文中唯一出现），让用户看清改了哪里；只有大改时才传 md 整体重写。" +
      "自己写的组件节点的 md 就是它的 HTML 代码，同样用 edits / md 修改；模板组件（带 ref）没有代码可改，用 props 调整参数，" +
      "参数做不到而用户确实要改它的样子或行为时，先用 eject 转为自定义组件。",
    parameters: Type.Object({
      id: Type.String(),
      edits: Type.Optional(
        Type.Array(Type.Object({ old: Type.String({ description: "原文片段" }), new: Type.String({ description: "替换为" }) })),
      ),
      md: Type.Optional(Type.String({ description: "整体重写后的完整正文" })),
      title: Type.Optional(Type.String()),
      summary: Type.Optional(Type.String()),
      addTags: Type.Optional(Type.Array(Type.String(), { description: "要添加的" + TAGS_DESC })),
      removeTags: Type.Optional(Type.Array(Type.String(), { description: "要移除的标签" })),
      side: Type.Optional(
        Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("bottom"), Type.Literal("auto")], {
          description: SIDE_DESC + " auto 表示清除设置。",
        }),
      ),
      ordered: Type.Optional(Type.Boolean({ description: ORDERED_DESC })),
      due: Type.Optional(Type.String({ description: DUE_DESC + " 传空字符串清除。" })),
      props: Type.Optional(
        Type.Record(Type.String(), Type.Unknown(), {
          description: "只对带 props 的组件：浅合并进组件参数（值为 null 删除，模板组件恢复默认），模板组件按模板的 props schema 传",
        }),
      ),
      eject: Type.Optional(
        Type.Boolean({
          description:
            "只对模板组件：转为自定义组件，模板代码复制进来，之后可以用 edits / md 修改（先 canvas_read 看代码）；" +
            "代价是不再随模板更新，也失去模板的写权限（例如看板不能再拖动改状态）。只在 props 做不到用户要的改动时使用",
        }),
      ),
      state: Type.Optional(
        Type.Record(Type.String(), Type.Unknown(), {
          description:
            "只对组件节点：浅合并进组件的持久化状态（值为 null 删除该键）。状态属于用户（组件里的输入、进度等），只在用户要求时修改，并保持组件代码能识别的结构",
        }),
      ),
    }),
    activity: ({ id }, name) => ({ label: `修改 ${name(id)}`, nodeId: id }),
    writes: ({ id }) => [{ op: "touch", id: must(ctx, id).id }],
    execute: async (_id, { id, edits, md, title, summary, addTags, removeTags, side, ordered, due, props, state, eject }) => {
      const node = must(ctx, id);
      if (due && !normalizeDue(due)) throw new Error(`日期要写成 YYYY-MM-DD：${due}`);
      if (state && node.kind !== "widget") throw new Error(`节点 ${node.id} 不是组件，没有 state`);
      const template = isTemplate(node);
      if (eject && !template) throw new Error(`节点 ${node.id} 不是模板组件，不需要 eject`);
      if (eject && (md !== undefined || edits?.length)) throw new Error("eject 之后先用 canvas_read 看代码，再另外调用修改");
      if (template && !eject && (md !== undefined || edits?.length)) {
        throw new Error(`节点 ${node.id} 是模板组件（${node.widget!.ref}），代码不能修改；用 props 调整参数，确实需要改代码时先 eject`);
      }
      if (props && !template && !node.widget?.props) throw new Error(`节点 ${node.id} 没有 props`);
      // 先校验完所有输入再动手，免得改了一半报错
      let nextProps: Record<string, unknown> | undefined;
      if (props) {
        const merged: Record<string, unknown> = { ...node.widget!.props };
        for (const [k, v] of Object.entries(props)) {
          if (v === null) delete merged[k];
          else merged[k] = v;
        }
        // 模板组件按模板的 schema 校验并补默认值；自定义组件只检查能不能存
        const r = template ? resolveProps(resolveTemplate(node.widget!.ref!).template, merged) : cleanState(merged);
        if ("error" in r) throw new Error(r.error.replace("state", "props"));
        nextProps = "props" in r ? r.props : r.state;
      }
      if (eject) ctx.store.ejectWidget(node.id);
      if (nextProps) ctx.store.setWidget(node.id, { props: nextProps });
      if (state) ctx.store.setWidget(node.id, { stateMerge: state });
      if (ordered !== undefined && ordered !== !!node.ordered) ctx.store.updateNode(node.id, { ordered });
      if (due !== undefined && (normalizeDue(due) ?? "") !== (node.due ?? "")) ctx.store.updateNode(node.id, { due });
      if (side) ctx.store.updateNode(node.id, { side, ...(node.pinned ? { pinned: false } : {}) });
      if (addTags?.length || removeTags?.length) ctx.store.addRemoveTags(node.id, addTags, removeTags);
      let next = md ?? node.md;
      for (const e of edits ?? []) {
        const count = next.split(e.old).length - 1;
        if (count === 0) throw new Error(`未找到片段：${e.old.slice(0, 60)}`);
        if (count > 1) throw new Error(`片段出现了 ${count} 次，请提供更长的上下文：${e.old.slice(0, 60)}`);
        next = next.replace(e.old, () => e.new);
      }
      if (title !== undefined && title !== node.title) ctx.store.updateNode(node.id, { title });
      if (summary !== undefined) ctx.store.editNode(node.id, summary, ctx.actor().name, "summary");
      if (next === node.md) {
        if (eject) return result(`已把组件 ${node.id} 转为自定义组件，用 canvas_read 查看代码后再修改`, node.id);
        if (nextProps) return result(`已修改组件 ${node.id} 的参数，${await widgetReport(ctx, node.id)}`, node.id);
        return result(state ? `已修改组件 ${node.id} 的状态` : `已修改节点 ${node.id}`, node.id);
      }
      ctx.store.editNode(node.id, next, ctx.actor().name);
      if (node.kind !== "widget") return result(`已修改节点 ${node.id}`, node.id);
      // 展开才会运行，也让用户看到改动的效果
      if (!node.open) ctx.store.updateNode(node.id, { open: true });
      return result(`已修改组件 ${node.id}，${await widgetReport(ctx, node.id)}`, node.id);
    },
  });

  const move = tool({
    name: "canvas_move_node",
    label: "调整结构",
    description: "把节点（连同子树）挂到另一个父节点下，用于整理层级。parentId 传 root 表示变成独立主题。可同时指定放在父节点的哪一边。",
    parameters: Type.Object({
      id: Type.String(),
      parentId: Type.String(),
      side: Type.Optional(
        Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("bottom"), Type.Literal("auto")], { description: SIDE_DESC }),
      ),
    }),
    activity: ({ id }, name) => ({ label: `调整 ${name(id)} 的位置`, nodeId: id }),
    writes: ({ id, parentId }) => {
      const { node, target } = moveTarget(id, parentId);
      return [{ op: "move", id: node.id, parent: target }];
    },
    execute: async (_id, { id, parentId, side }) => {
      const { node, target } = moveTarget(id, parentId);
      ctx.store.updateNode(node.id, { parentId: target, ...(side ? { side } : {}) });
      return result(`已移动节点 ${node.id}`, node.id);
    },
  });

  const reorder = tool({
    name: "canvas_reorder_children",
    label: "调整顺序",
    description:
      "调整一个节点的子节点次序（会把它设为有序，显示序号）。用于步骤、流程、排名等顺序有意义的子节点。ids 按新的先后顺序列出子节点 id，没列出的排在最后。无序的分类 / 罗列不要用它。",
    parameters: Type.Object({
      id: Type.String({ description: "父节点 id" }),
      ids: Type.Array(Type.String(), { description: "子节点 id，按新的先后顺序" }),
    }),
    activity: ({ id }, name) => ({ label: `调整 ${name(id)} 的子节点顺序`, nodeId: id }),
    writes: ({ id, ids }) => ctx.store.children(reorderTarget(id, ids).node.id).map((c) => ({ op: "touch", id: c.id })),
    execute: async (_id, { id, ids }) => {
      const { node, resolved } = reorderTarget(id, ids);
      const order = ctx.store.reorderChildren(node.id, resolved) ?? [];
      return result(`已调整顺序：${order.map((c) => c.id).join(" → ")}`, node.id);
    },
  });

  const del = tool({
    name: "canvas_delete_node",
    label: "删除节点",
    description: "删除一个节点，它的子节点会上移一级。谨慎使用，仅在用户要求或合并整理后使用。",
    parameters: Type.Object({ id: Type.String() }),
    activity: ({ id }, name) => ({ label: `删除 ${name(id)}` }),
    writes: ({ id }) => [{ op: "detach", id: must(ctx, id).id }],
    execute: async (_id, { id }) => {
      const node = must(ctx, id);
      ctx.store.deleteNode(node.id);
      return result(`已删除「${node.title || firstLine(node.md)}」`);
    },
  });

  const link = tool({
    name: "canvas_link",
    label: "关系",
    description:
      "在两个节点之间建立（或更新）一条带箭头的关系线，并写上关系文字，例如「导致」「依赖」「对比」。父子关系不需要这个。双向关系可以给两个方向写不同的文字。",
    parameters: Type.Object({
      source: Type.String(),
      target: Type.String(),
      label: Type.Optional(Type.String({ description: "source → target 方向的关系，≤ 8 字" })),
      bidirectional: Type.Optional(Type.Boolean({ description: "是否双向" })),
      reverseLabel: Type.Optional(Type.String({ description: "双向时 target → source 方向的关系，≤ 8 字" })),
    }),
    activity: ({ source, target, label, bidirectional, reverseLabel }, name) => {
      const arrow = bidirectional || reverseLabel ? "↔" : "→";
      return { label: `关系 ${name(source)} ${arrow} ${name(target)}${label ? `：${label}` : ""}`, nodeId: target };
    },
    writes: ({ source, target }) => [{ op: "link", source: must(ctx, source).id, target: must(ctx, target).id }],
    execute: async (_id, { source, target, label, bidirectional, reverseLabel }) => {
      const s = must(ctx, source).id;
      const t = must(ctx, target).id;
      const dir = bidirectional || reverseLabel ? "both" : "forward";
      ctx.store.addEdge(s, t, { dir, label, reverseLabel });
      return result("已建立关系", t);
    },
  });

  const unlink = tool({
    name: "canvas_unlink",
    label: "删除关系",
    description: "删除两个节点之间的关系线",
    parameters: Type.Object({ source: Type.String(), target: Type.String() }),
    activity: ({ source, target }, name) => ({ label: `删除关系 ${name(source)} — ${name(target)}` }),
    writes: ({ source, target }) => {
      const e = ctx.store.findEdge(must(ctx, source).id, must(ctx, target).id);
      return e ? [{ op: "unlink", edgeId: e.id, source: e.source, target: e.target }] : [];
    },
    execute: async (_id, { source, target }) => {
      const e = ctx.store.findEdge(must(ctx, source).id, must(ctx, target).id);
      if (!e) throw new Error("两者之间没有关系线");
      ctx.store.deleteEdge(e.id);
      return result("已删除关系");
    },
  });

  const group = tool({
    name: "canvas_group",
    label: "分组",
    description:
      "分组是画布上的一块区域，装若干个完整的主题，用来把白板分成几块、减少杂乱（分组不属于思维树，主题内部的层级仍然用父子节点表达）。" +
      "不传 groupId 时新建分组并装入 ids；传 groupId 时把 ids 加进这个已有分组，或修改标题、折叠状态。" +
      "ids 里的非主题节点会从原来的树上断开，成为分组里的新主题。",
    parameters: Type.Object({
      groupId: Type.Optional(Type.String({ description: "已有分组的 id；省略则新建" })),
      title: Type.Optional(Type.String({ description: "分组标题，≤ 12 字；新建时必填" })),
      ids: Type.Optional(Type.Array(Type.String(), { description: "要放进分组的节点 id" })),
      fold: Type.Optional(Type.Boolean({ description: "折叠成一张小卡片（次要内容可以折叠）" })),
    }),
    activity: ({ groupId, title, ids }) => ({
      label: groupId ? `更新分组${title ? `「${title}」` : ""}` : title ? `新建分组「${title}」` : "新建分组…",
      nodeId: ids?.[0],
    }),
    writes: ({ groupId, ids }) => [
      { op: "layout", what: "动分组", groupId: groupId ? mustGroup(ctx, groupId).id : undefined },
      ...(ids ?? []).map((id): Write => ({ op: "touch", id: must(ctx, id).id })),
    ],
    execute: async (_id, { groupId, title, ids, fold }) => {
      const nodeIds = (ids ?? []).map((id) => must(ctx, id).id);
      if (!groupId) {
        if (!title) throw new Error("新建分组需要 title");
        const g = ctx.store.createGroup({ title, nodeIds, scope: ctx.view?.() });
        if (fold) ctx.store.updateGroup(g.id, { fold });
        return result(`已创建分组 ${g.id}`);
      }
      const g = mustGroup(ctx, groupId);
      for (const id of nodeIds) ctx.store.moveToGroup(id, g.id);
      ctx.store.updateGroup(g.id, { title, fold });
      return result(`已更新分组 ${g.id}`);
    },
  });

  const ungroup = tool({
    name: "canvas_ungroup",
    label: "移出分组",
    description: "把节点移出分组（变成未分组的主题）；只传 groupId 时解散整个分组，里面的主题保留。",
    parameters: Type.Object({
      ids: Type.Optional(Type.Array(Type.String(), { description: "要移出分组的节点 id" })),
      groupId: Type.Optional(Type.String({ description: "要解散的分组 id" })),
    }),
    activity: ({ ids }, name) => ({ label: ids?.length ? `移出分组 ${ids.map((i) => name(i)).join("")}` : "解散分组" }),
    writes: ({ ids, groupId }) => [
      { op: "layout", what: "动分组", groupId: ids?.length || !groupId ? undefined : mustGroup(ctx, groupId).id },
      ...(ids ?? []).map((id): Write => ({ op: "touch", id: must(ctx, id).id })),
    ],
    execute: async (_id, { ids, groupId }) => {
      if (ids?.length) {
        for (const id of ids) ctx.store.moveToGroup(must(ctx, id).id, null);
        return result(`已移出 ${ids.length} 个节点`);
      }
      if (!groupId) throw new Error("需要 ids 或 groupId");
      ctx.store.deleteGroup(mustGroup(ctx, groupId).id);
      return result("已解散分组");
    },
  });

  const subboard = tool({
    name: "canvas_subboard",
    label: "子白板",
    description:
      "子白板是白板上的一张入口卡片，点进去是一块独立的画布（可以有多个主题和分组），用来把一大块内容移出当前画面、减少杂乱。" +
      "用法：只传 id —— 把这个节点转为子白板，它的子节点成为子白板里的主题（适合展开得太大的分支）；" +
      "传 ids + title —— 新建子白板，入口卡片放在这些节点原来的位置，节点连同子树收进去；" +
      "传 ids + boardId —— 把节点（连同子树）移进已有的子白板，boardId 传 main 表示移回主白板；" +
      "传 boardId + dissolve —— 解散子白板，里面的分组移到上一层、其余主题挂回入口卡片下。" +
      "跨白板的关系线会保留。",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "要转为子白板的节点 id" })),
      ids: Type.Optional(Type.Array(Type.String(), { description: "要收进子白板的节点 id" })),
      title: Type.Optional(Type.String({ description: "新子白板的标题，≤ 16 字" })),
      boardId: Type.Optional(Type.String({ description: "已有子白板（入口卡片）的 id，或 main" })),
      dissolve: Type.Optional(Type.Boolean({ description: "解散 boardId 这个子白板" })),
    }),
    activity: ({ id, title, boardId, dissolve }, name) => ({
      label: dissolve
        ? "解散子白板"
        : id
          ? `把 ${name(id)} 转为子白板`
          : title
            ? `收进子白板「${title}」`
            : boardId
              ? `移到子白板 ${name(boardId)}`
              : "子白板…",
      nodeId: id ?? boardId,
    }),
    writes: ({ id, ids, boardId, dissolve }) => [
      ...(dissolve || boardId ? [{ op: "crossBoard" } as const] : []),
      { op: "layout", what: "动子白板" },
      ...(ids ?? []).map((i): Write => ({ op: "touch", id: must(ctx, i).id })),
      ...(id ? [{ op: "detach", id: must(ctx, id).id } as const] : []),
    ],
    execute: async (_id, { id, ids, title, boardId, dissolve }) => {
      if (dissolve) {
        if (!boardId) throw new Error("解散需要 boardId");
        const b = mustBoard(ctx, boardId);
        ctx.store.dissolveSubboard(b.id);
        return result(`已解散子白板「${b.title}」`, b.id);
      }
      const nodeIds = (ids ?? []).map((i) => must(ctx, i).id);
      if (nodeIds.length && boardId) {
        const scope = boardId === "main" || boardId === "root" ? undefined : mustBoard(ctx, boardId).id;
        for (const nid of nodeIds) {
          if (scope && (nid === scope || ctx.store.isInside(scope, nid) || ctx.store.isDescendant(scope, nid))) {
            throw new Error(`不能把 ${nid} 移进它自己里面的子白板`);
          }
          ctx.store.moveToScope(nid, scope);
        }
        return result(`已移动 ${nodeIds.length} 个节点到${scope ? `子白板 ${scope}` : "主白板"}`, scope);
      }
      if (nodeIds.length) {
        if (!title) throw new Error("新建子白板需要 title");
        const entry = ctx.store.createSubboard({ title, nodeIds });
        if (!entry) throw new Error("没有可以收进去的节点");
        return result(`已创建子白板 ${entry.id}，收进 ${nodeIds.length} 个节点`, entry.id);
      }
      if (id) {
        const node = must(ctx, id);
        if (node.subboard) throw new Error("它已经是子白板");
        ctx.store.convertToSubboard(node.id);
        if (title && title !== node.title) ctx.store.updateNode(node.id, { title });
        return result(`已把「${node.title}」转为子白板`, node.id);
      }
      throw new Error("需要 id、ids 或 boardId");
    },
  });

  const tools = [list, read, history, create, createWidget, insertWidget, edit, move, reorder, del, link, unlink, group, ungroup, subboard, askUser()];

  if (ctx.dispatch) {
    const dispatch = ctx.dispatch;
    tools.push(
      tool({
        name: "dispatch_task",
        label: "派发任务",
        description:
          "把耗时的工作（深入调研、大规模整理重构白板等）派给后台 agent 异步执行，不阻塞对话。后台 agent 可按需联网，结果直接写进白板。",
        parameters: Type.Object({
          title: Type.String({ description: "任务标题" }),
          instructions: Type.String({ description: "详细的任务说明" }),
          contextNodeIds: Type.Optional(Type.Array(Type.String(), { description: "相关节点；新内容默认挂在第一个节点下" })),
        }),
        activity: ({ title }) => ({ label: `派发任务「${title ?? ""}」` }),
        writes: () => [{ op: "dispatch" }],
        execute: async (_id, { title, instructions, contextNodeIds }) => {
          const ids = (contextNodeIds ?? []).map((id) => must(ctx, id).id);
          const taskId = dispatch(title, instructions, ids);
          return result(`已派发任务 ${taskId}，结果会自动出现在白板上`);
        },
      }) as (typeof tools)[number],
    );
  }

  if (ctx.skills) {
    tools.push(
      tool({
        name: "use_skill",
        label: "使用技能",
        description:
          "读取一个技能（固定的工作流程）并按它的流程工作。用户的需求明显符合系统提示里列出的某个技能、而用户没有指定时使用。",
        parameters: Type.Object({ name: Type.String({ description: "技能名" }) }),
        activity: ({ name }) => ({ label: `使用技能：${name ?? ""}` }),
        writes: "none",
        execute: async (_id, { name }) => {
          const skill = findSkill(name);
          if (!skill) throw new Error(`技能 ${name} 不存在，可用：${listSkills().map((s) => s.name).join("、") || "（无）"}`);
          return result(`${skillBlock(skill)}\n\n现在按这个技能的流程开始。`);
        },
      }) as (typeof tools)[number],
    );
  }

  return tools;
}
