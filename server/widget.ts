// 组件节点（kind = "widget"）：md 字段存一份自包含的 HTML，前端放进沙箱 iframe 里运行。前后端共用
import type { WidgetData } from "./types.ts";

/** 代码指纹：前端上报运行结果时带上，服务端据此判断结果是不是针对当前这版代码 */
export function codeHash(code: string) {
  let h = 5381;
  for (let i = 0; i < code.length; i++) h = ((h << 5) + h + code.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** 一次运行的指纹：模板组件的参数变了也算新的一版（会重新运行） */
export const runHash = (code: string, w?: WidgetData) => codeHash(w?.props ? `${code}\0${JSON.stringify(w.props)}` : code);

/** 状态序列化后的上限，超过就拒绝写入 */
export const STATE_MAX = 64_000;
export const DIGEST_MAX = 200;
/** 给模型看的 state 最多这么长，超过截断 */
const STATE_PREVIEW = 2000;

/** 检查并规范化组件写入的状态；不合法时返回错误说明 */
export function cleanState(state: unknown): { state: Record<string, unknown> } | { error: string } {
  if (!state || typeof state !== "object" || Array.isArray(state)) return { error: "state 必须是一个对象" };
  let json: string;
  try {
    json = JSON.stringify(state);
  } catch {
    return { error: "state 无法序列化为 JSON" };
  }
  if (json.length > STATE_MAX) return { error: `state 太大（${json.length} 字符，上限 ${STATE_MAX}）` };
  return { state: JSON.parse(json) };
}

/** 模板引用：技能名/模板名 */
export const REF_RE = /^[\w-]+\/[\w-]+$/;

/** 模板组件：代码在模板里，节点只记 ref 和 props */
export const isTemplate = (n: { kind: string; widget?: WidgetData }) => n.kind === "widget" && !!n.widget?.ref;

/** 有可以展开的内容：正文，或者模板组件 */
export const hasBody = (n: { kind: string; md: string; widget?: WidgetData }) => !!n.md.trim() || isTemplate(n);

export const cleanDigest = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, DIGEST_MAX);

/** 导入文件里的组件数据：不合法的部分丢掉 */
export function cleanWidget(w: unknown): WidgetData | undefined {
  if (!w || typeof w !== "object") return;
  const { ref, props, state, digest } = w as Record<string, unknown>;
  const out: WidgetData = {};
  if (typeof ref === "string" && REF_RE.test(ref)) out.ref = ref;
  const p = props !== undefined ? cleanState(props) : undefined;
  if (p && "state" in p) out.props = p.state;
  const r = state === undefined ? undefined : cleanState(state);
  if (r && "state" in r && Object.keys(r.state).length) out.state = r.state;
  if (typeof digest === "string" && cleanDigest(digest)) out.digest = cleanDigest(digest);
  return Object.keys(out).length ? out : undefined;
}

/** 给模型看的组件状态（canvas_read / 选中节点） */
export function widgetStateText(w: WidgetData | undefined) {
  const parts: string[] = [];
  if (w?.ref || w?.props) parts.push(`<props>${JSON.stringify(w.props ?? {})}</props>`);
  if (w?.digest) parts.push(`<digest>${w.digest}</digest>`);
  if (w?.state && Object.keys(w.state).length) {
    const json = JSON.stringify(w.state);
    parts.push(
      json.length > STATE_PREVIEW
        ? `<state truncated="${json.length} 字符">${json.slice(0, STATE_PREVIEW)}…</state>`
        : `<state>${json}</state>`,
    );
  }
  return parts.join("\n");
}

/** 给模型看的写法约定（放在工具说明里） */
export const WIDGET_GUIDE = `代码是一份自包含的 HTML 片段（可含 <style>、<script>、<svg>、<canvas>），在白板节点内的沙箱 iframe 中运行：
- 完全离线：不能联网，不能引用任何外部脚本、样式、字体或图片（CDN 也不行），图表、图形请用原生 SVG / Canvas / JS 手写；图片只能用 data: URI。
- 宽度约 500px，自适应宽度；高度由内容决定（不要用 100vh / height:100%，给 SVG / Canvas 明确的高度）。
- 深色背景：页面背景透明，默认文字色 #e6e8eb；配色可用 #7aa2f7 #9ece6a #e0af68 #bb9af7 #7dcfff #f7768e #73daca #ff9e64，次要文字 #8b939e，线条 #3a414c。
- 读白板数据：window.minder.onData(cb) 注册回调，拿到数据和数据变化时都会调用，参数 data = { self, nodes, edges, state }。
  self 是本节点 { id, title, summary, parentId, tags }；nodes 是所有节点 [{ id, title, summary, md, parentId, kind, tags, seq, createdAt }]（组件节点的 md 为空；有序子节点按 seq、再按 createdAt 排）；
  edges 是关系线 [{ source, target, dir, label, reverseLabel }]。辅助方法：minder.children(id)、minder.node(id)。节点设了日期时有 due（YYYY-MM-DD）。
  方向白板上还有 data.space：空间的时间轴（boards 每块白板每天的投入 days、directions 每个方向的依据白板 / 起点 since / 状态变化 statuses / 日期 due / 分组 groupId、groups 分组、organizes 每次整理的变化 events、story 方向的故事 { threads 线, moments 关键时刻, suggestions 建议 }），其他白板上为 null。
  需要展示白板内容（例如把子节点画成图表、时间线、关系图）时用它，数据变了要能重新渲染。
- 持久化状态：用户在组件里的输入、勾选、进度等需要保留的东西，用 minder.setState(patch) 保存（浅合并，值为 null 删除该键；只放 JSON，≤ 64KB），
  刷新或重新打开后从 data.state（或 minder.state）恢复；不要用 localStorage。状态变化后用 minder.setDigest(text) 写一句话描述当前状态（≤ 200 字，例如「已完成 3/5 项」），模型平时只看到这句话。
- 只能改本节点的标签：minder.setTags(add, remove)，适合把组件状态同步成白板上可筛选的标记（例如 done）。不能修改其他节点。
- minder.focusNode(id) 在白板上定位并选中一个节点（例如点击组件里的条目跳到对应节点）。
- 不能弹窗（alert / confirm 无效），不能打开新页面或跳转。
- 运行报错会回传给你，请据此修正。`;
