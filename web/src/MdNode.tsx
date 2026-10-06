import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { BoardNode } from "../../server/types.ts";
import { animator, computeSegs, type Frame, type Seg } from "./animator.ts";
import { client, summaryOf } from "./client.ts";
import { fullText } from "./compare.ts";
import { ui } from "./ui.ts";
import { WidgetFrame } from "./WidgetFrame.tsx";
import { hasBody, isTemplate } from "../../server/widget.ts";
import { tagColor } from "./Tags.tsx";
import { DueForm } from "./DueForm.tsx";
import { useTemplateWidth } from "./templates.ts";
import { dueState, dueText } from "../../server/due.ts";

export type MdFlowNode = Node<
  {
    node: BoardNode;
    depth: number;
    color: string;
    childCount: number;
    /** 在有序父节点下的序号（从 1 开始） */
    order?: number;
    detail: "summary" | "full";
    dropTarget: boolean;
    pending: boolean;
    /** 向左展开（子树镜像） */
    mirror?: boolean;
    /** 有选中项时，与之无关的节点淡化 */
    dim?: boolean;
    /** 与选中项直接相连的节点 */
    related?: boolean;
    /** 版本对比：相对历史版本新增 / 有改动 */
    diff?: "added" | "modified";
    beforeText?: string;
    /** 子白板入口：里面的卡片数、主题标题 */
    subCards?: number;
    subTopics?: string;
    /** 和不在这一层白板上的节点之间的关系（对方的 id，逗号分隔） */
    external?: string;
    /** 折叠时：藏起来的卡片总数（含子孙）、前几个子节点的标题（换行分隔） */
    hidden?: number;
    hiddenTitles?: string;
  },
  "md"
>;

export function DiffText({ segs, frame, still }: { segs: Seg[]; frame?: Frame; still?: boolean }) {
  return (
    <div className={`diff-text ${frame?.phase === "fade" ? "fading" : ""}`}>
      {segs.map((s, i) => {
        const active = frame?.activeIndex === i ? { "data-active": true } : {};
        if (s.kind === "eq") return <span key={i}>{s.text}</span>;
        if (s.kind === "del") {
          if (still) return <del key={i} className="seg-del mark">{s.text}</del>;
          if (s.state === "idle") return <span key={i}>{s.text}</span>;
          if (s.state === "done") return null;
          return (
            <del key={i} className={`seg-del ${s.state}`} {...active}>
              {s.text.slice(0, s.shown)}
            </del>
          );
        }
        if (still) return <ins key={i} className="seg-ins">{s.text}</ins>;
        if (s.state === "idle") return null;
        return (
          <ins key={i} className={`seg-ins ${s.state}`} {...active}>
            {s.text.slice(0, s.shown)}
            {s.state === "active" && <span className="caret" />}
          </ins>
        );
      })}
    </div>
  );
}

const BOARD_LINK = "#board=";

/** 链接：[白板名](#board=id) 切到那块白板、[标题](#board=id/节点id) 再定位到节点（方向白板里用），其余在新窗口打开 */
function Link({ node: _node, href, ...p }: React.ComponentProps<"a"> & { node?: unknown }) {
  if (!href?.startsWith(BOARD_LINK)) return <a {...p} href={href} target="_blank" rel="noreferrer" />;
  const [id, node] = href.slice(BOARD_LINK.length).split("/");
  return (
    <a
      {...p}
      href={href}
      className="board-link"
      title="打开这块白板"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        client.openBoard(id, node);
      }}
    />
  );
}

export function Markdown({ md }: { md: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: Link }}>
        {md}
      </ReactMarkdown>
    </div>
  );
}

/** 让动画中正在变化的位置保持在可视区域内 */
function useFollowActive(ref: React.RefObject<HTMLDivElement | null>, frame: Frame | undefined) {
  useEffect(() => {
    const box = ref.current;
    const el = box?.querySelector<HTMLElement>("[data-active]");
    if (!box || !el) return;
    const top = el.offsetTop - box.offsetTop;
    if (top < box.scrollTop + 20 || top > box.scrollTop + box.clientHeight - 40) {
      box.scrollTo({ top: Math.max(0, top - box.clientHeight / 3), behavior: "smooth" });
    }
  }, [ref, frame?.activeIndex, frame?.segs]);
}

function MdNodeInner({ data, selected }: NodeProps<MdFlowNode>) {
  const { node, depth, color, childCount, order, detail, dropTarget, pending, mirror, dim, related, diff, beforeText, subCards, subTopics, external, hidden, hiddenTitles } = data;
  const mdFrame = useSyncExternalStore(animator.subscribe, () => animator.frame(node.id, "md"));
  const sumFrame = useSyncExternalStore(animator.subscribe, () => animator.frame(node.id, "summary"));
  const frame = mdFrame ?? sumFrame;
  const waitingMd = useSyncExternalStore(animator.subscribe, () =>
    animator.frame(node.id, "md") ? undefined : animator.pendingBefore(node.id, "md"),
  );
  const waitingSum = useSyncExternalStore(animator.subscribe, () =>
    animator.frame(node.id, "summary") ? undefined : animator.pendingBefore(node.id, "summary"),
  );
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftMd, setDraftMd] = useState("");
  const [showDiff, setShowDiff] = useState(false);
  const [showCompare, setShowCompare] = useState(false);
  const [runKey, setRunKey] = useState(0);
  const widget = node.kind === "widget";
  // 模板可以声明自己展开时的宽度（例如方向时间轴要横向铺开）
  const wideWidth = useTemplateWidth(widget ? node.widget?.ref : undefined);
  useEffect(() => {
    if (!diff) setShowCompare(false);
  }, [diff]);
  const bodyRef = useRef<HTMLDivElement>(null);
  const floatRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const editRef = useRef<HTMLDivElement>(null);

  const open = node.open || detail === "full";
  useFollowActive(open ? bodyRef : floatRef, mdFrame);

  const startEdit = (focus: "title" | "md" = "md") => {
    if (frame) return;
    setDraftTitle(node.title);
    setDraftMd(node.md);
    setEditing(true);
    // 新建的节点在测量完之前是隐藏的，拿不到焦点：多试几帧
    let tries = 0;
    const tryFocus = () => {
      const el = focus === "title" ? titleRef.current : taRef.current;
      el?.focus();
      if ((!el || document.activeElement !== el) && tries++ < 20) requestAnimationFrame(tryFocus);
    };
    requestAnimationFrame(tryFocus);
  };

  // 新建的空节点直接进入编辑；右键菜单“手动编辑”也走这里
  const startEditRef = useRef(startEdit);
  startEditRef.current = startEdit;
  useEffect(() => {
    if (client.editRequest === node.id) {
      client.editRequest = undefined;
      startEditRef.current("title");
    }
    return ui.onEditRequest((id) => {
      // 模板组件没有代码可编辑，只改标题
      if (id === node.id) startEditRef.current(isTemplate(node) ? "title" : "md");
    });
  }, [node.id]);

  // 双击：展开/收起正文（编辑在右键菜单里，修改优先交给 AI）；子白板则是进入
  const toggleOpen = () => {
    if (editing || node.draft) return;
    if (node.subboard) return client.setView(node.id);
    if (detail === "summary" && hasBody(node)) client.patchNode(node.id, { open: !node.open });
  };

  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = ta.scrollHeight + "px";
  }, [draftMd, editing]);

  const commit = () => {
    setEditing(false);
    const patch: { title?: string; md?: string } = {};
    if (draftTitle !== node.title) patch.title = draftTitle;
    if (draftMd !== node.md) patch.md = draftMd;
    if (Object.keys(patch).length) client.send({ type: "node:update", id: node.id, patch });
    // 清空了标题和正文的新节点直接删掉（模板组件正文本来就是空的）
    else if (!node.title && !node.md && !isTemplate(node)) client.send({ type: "node:delete", id: node.id });
  };

  const summary = waitingSum ?? summaryOf(node);
  const hasMore = hasBody(node) && (widget || node.md.trim() !== summaryOf(node));
  const summaryView = sumFrame ? (
    <div className="summary">
      <DiffText segs={sumFrame.segs} frame={sumFrame} />
    </div>
  ) : null;

  // 正文区：展开时显示全文（动画直接在正文里播放）；折叠时显示摘要，动画在浮层里播放，不影响整体排版
  let body: React.ReactNode = null;
  if (editing && !isTemplate(node)) {
    body = (
      <textarea
        ref={taRef}
        className="editor nodrag nowheel"
        value={draftMd}
        placeholder={widget ? "组件代码（HTML）" : "正文（Markdown）"}
        onChange={(e) => setDraftMd(e.target.value)}
      />
    );
  } else if (widget && open && !mdFrame && hasBody(node)) {
    body = (
      <>
        {summaryView ?? (node.summary && <div className="summary">{node.summary}</div>)}
        <WidgetFrame node={node} active={!!selected} runKey={runKey} />
      </>
    );
  } else if (open && (mdFrame || waitingMd !== undefined || node.md.trim())) {
    body = (
      <>
        {summaryView}
        {mdFrame ? (
          <DiffText segs={mdFrame.segs} frame={mdFrame} />
        ) : (
          <Markdown md={waitingMd ?? node.md} />
        )}
      </>
    );
  } else if (summaryView) {
    body = summaryView;
  } else if (node.draft) {
    body = (
      <div className="summary">
        {summary}
        <span className="caret" />
        {node.md && <div className="draft-meta">{widget ? "代码" : "正文"} {node.md.length} 字</div>}
      </div>
    );
  } else if (summary) {
    body = <div className="summary">{summary}</div>;
  } else if (!node.title) {
    body = <div className="placeholder">右键 → 手动编辑，或让 AI 来写</div>;
  }

  const floating =
    !editing && !open && mdFrame ? (
      <div ref={floatRef} className="float-panel nowheel">
        <div className="float-by">{mdFrame.by} 正在修改正文…</div>
        <DiffText segs={mdFrame.segs} frame={mdFrame} />
      </div>
    ) : !editing && showCompare && beforeText !== undefined ? (
      <div className="float-panel compare nowheel nodrag">
        <div className="float-by">与对比版本相比的变化</div>
        <DiffText segs={computeSegs(beforeText, fullText(node))} still />
      </div>
    ) : !editing && showDiff && node.lastEdit ? (
      <div className="float-panel nowheel nodrag">
        <div className="float-by">
          {node.lastEdit.by} · {new Date(node.lastEdit.at).toLocaleTimeString()}
          <span className="spacer" />
          <button
            onClick={() => {
              setShowDiff(false);
              client.send({ type: "node:revert", id: node.id });
            }}
          >
            撤销这次修改
          </button>
        </div>
        <DiffText segs={computeSegs(node.lastEdit.before, node.lastEdit.after)} still />
      </div>
    ) : null;

  return (
    <div
      className={[
        "mdnode",
        `d-${Math.min(depth, 2)}`,
        `k-${node.kind}`,
        selected && "selected",
        frame && frame.mode === "edit" && "animating",
        frame && `phase-${frame.phase}`,
        open && "open",
        dropTarget && "drop-target",
        node.draft && "draft",
        node.subboard && "subboard",
        dim && !frame && "dim",
        diff && `diff-${diff}`,
        related && "related",
        mirror && "mirror",
        pending && !frame && "pending",
      ]
        .filter(Boolean)
        .join(" ")}
      style={{ "--c": color, ...(wideWidth ? { "--ww": `${wideWidth}px` } : {}) } as React.CSSProperties}
    >
      <Handle id="tl" type="target" position={Position.Left} />
      <Handle id="tr" type="target" position={Position.Right} isConnectable={false} className="handle-aux" />
      {editing ? (
        <div
          ref={editRef}
          className="edit-box nodrag"
          onBlur={(e) => {
            if (!editRef.current?.contains(e.relatedTarget as globalThis.Node | null)) commit();
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
              e.preventDefault();
              commit();
            } else if (e.key === "Enter" && e.target === titleRef.current) {
              e.preventDefault();
              taRef.current?.focus();
            }
          }}
        >
          <input
            ref={titleRef}
            className="title-input"
            value={draftTitle}
            placeholder="标题"
            onChange={(e) => setDraftTitle(e.target.value)}
          />
          {body}
        </div>
      ) : (
        <>
          <div className="mdnode-head" onDoubleClick={toggleOpen}>
            {node.kind === "task" && <span className="kind">报告</span>}
            {node.subboard && <span className="kind sub">子白板</span>}
            {widget && <span className="kind widget">组件</span>}
            {node.draft && <span className="kind drafting">AI 正在写</span>}
            {pending && !frame && !node.draft && <span className="kind drafting">AI 准备修改</span>}
            {order !== undefined && (
              <span className="order-badge" style={{ background: color }} title="有序：第几个">
                {order}
              </span>
            )}
            <span className="title">{node.title || summary.slice(0, 16) || "未命名"}</span>
            {node.locked && (
              <button
                className="icon lock nodrag"
                title="已锁定：AI 不能修改它和它的子孙，点击解锁"
                onClick={() => client.patchNode(node.id, { locked: false })}
              >
                🔒
              </button>
            )}
            {node.pinned && (
              <button
                className="icon nodrag"
                title="已固定位置，点击恢复自动排版"
                onClick={() => client.patchNode(node.id, { pinned: false })}
              >
                ⌖
              </button>
            )}
            {external && (
              <button
                className="badge ext nodrag"
                title="和其他白板上的卡片有关系，点击跳过去"
                onClick={(e) => {
                  const ids = external.split(",");
                  if (ids.length === 1) return ui.focusNode(ids[0]);
                  ui.openMenu({
                    x: e.clientX,
                    y: e.clientY,
                    items: [
                      { title: "其他白板上的相关卡片" },
                      ...[...new Set(ids)].map((id) => {
                        const n = client.state.nodes.get(id);
                        return { label: n?.title || "未命名", onClick: () => ui.focusNode(id) };
                      }),
                    ],
                  });
                }}
              >
                ↗ {external.split(",").length}
              </button>
            )}
            {diff === "added" && <span className="kind diff-tag added">新增</span>}
            {diff === "modified" && (
              <button
                className={`kind diff-tag modified nodrag ${showCompare ? "on" : ""}`}
                title="查看相对对比版本的变化"
                onClick={() => setShowCompare(!showCompare)}
              >
                有改动
              </button>
            )}
            {!frame && !diff && node.lastEdit && (
              <button
                className={`badge nodrag ${showDiff ? "on" : ""}`}
                title="查看最近一次修改"
                onClick={() => setShowDiff(!showDiff)}
              >
                已改
              </button>
            )}
            {widget && open && !node.draft && (
              <button className="icon nodrag" title="重新运行" onClick={() => setRunKey((k) => k + 1)}>
                ↻
              </button>
            )}
            {hasMore && detail === "summary" && (
              <button
                className="icon nodrag"
                title={widget ? (node.open ? "收起组件" : "运行组件") : node.open ? "收起正文" : "展开正文"}
                onClick={() => client.patchNode(node.id, { open: !node.open })}
              >
                {node.open ? "▴" : "▾"}
              </button>
            )}
          </div>
          <div
            ref={bodyRef}
            className={`mdnode-body ${open && !widget ? "nowheel" : ""}`}
            onDoubleClick={toggleOpen}
          >
            {body}
          </div>
        </>
      )}
      {!editing && node.subboard && (
        <button className="sub-entry nodrag" title="进入子白板（也可以双击卡片）" onClick={() => client.setView(node.id)}>
          <span className="sub-count">{subCards ?? 0} 张卡片</span>
          {subTopics && <span className="sub-topics">{subTopics}</span>}
          <span className="sub-go">进入 →</span>
        </button>
      )}
      {!editing && (!!node.tags?.length || !!node.due) && (
        <div className="tag-chips nodrag">
          {node.due && (
            <button
              className={`due-chip ${dueState(node)}`}
              title={`日期 ${node.due} · ${dueText(node.due)}（点击修改）`}
              onClick={(e) => ui.openMenu({ x: e.clientX, y: e.clientY, items: [], form: <DueForm ids={[node.id]} /> })}
            >
              ◷ {node.due.slice(5).replace(/^0/, "").replace("-0", "-")}
            </button>
          )}
          {(node.tags ?? []).map((t) => (
            <button
              key={t}
              className={`tag-chip ${client.state.tagFilter === t ? "on" : ""}`}
              style={{ "--tc": tagColor(t) } as React.CSSProperties}
              title="按这个标签筛选"
              onClick={() => client.setTagFilter(client.state.tagFilter === t ? null : t)}
            >
              {t}
            </button>
          ))}
        </div>
      )}
      {floating}
      {childCount > 0 && node.fold ? (
        // 折叠后在旁边常驻一叠卡片：藏了多少、前几个是什么，点击展开
        <button className="fold-stack nodrag" title="展开分支" onClick={() => client.patchNode(node.id, { fold: false })}>
          <span className="count">{hidden ?? childCount} 张卡片</span>
          {hiddenTitles?.split("\n").map((t, i) => (
            <span key={i} className="item">
              {t}
            </span>
          ))}
          {childCount > 3 && <span className="more">还有 {childCount - 3} 个…</span>}
        </button>
      ) : (
        childCount > 0 && (
          <button className="fold-btn nodrag" title="折叠分支" onClick={() => client.patchNode(node.id, { fold: true })}>
            −
          </button>
        )
      )}
      <Handle id="r" type="source" position={Position.Right} />
      <Handle id="l" type="source" position={Position.Left} isConnectable={false} className="handle-aux" />
      <Handle id="b" type="source" position={Position.Bottom} isConnectable={false} className="handle-aux" style={{ left: 14 }} />
      <Handle
        id="bm"
        type="source"
        position={Position.Bottom}
        isConnectable={false}
        className="handle-aux"
        style={{ left: "auto", right: 14, transform: "translate(50%, 50%)" }}
      />
    </div>
  );
}

export const MdNode = memo(MdNodeInner);
