import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { ReactFlowProvider, useReactFlow } from "@xyflow/react";
import { CardDetail } from "./CardDetail.tsx";
import { Canvas } from "./Canvas.tsx";
import { ChatPanel } from "./ChatPanel.tsx";
import { client } from "./client.ts";
import { Composer } from "./Composer.tsx";
import { CompareBanner } from "./CompareBanner.tsx";
import { ContextMenu } from "./ContextMenu.tsx";
import { FileMenu } from "./FileMenu.tsx";
import { SearchPalette } from "./SearchPalette.tsx";
import { SkillsPanel } from "./SkillsPanel.tsx";
import { SourcesPanel } from "./SourcesPanel.tsx";
import { BoardSwitcher, DirectionChips, ModelMenu, MoreMenu, NewBoardButton, OrganizeButton, SpaceSwitcher } from "./TopbarMenus.tsx";
import { OutlinePanel } from "./OutlinePanel.tsx";
import { OrganizeBanner } from "./OrganizeBanner.tsx";
import { VersionPanel } from "./VersionPanel.tsx";

function Shell() {
  const state = useSyncExternalStore(client.subscribe, client.getState);
  const currentBoard = state.boards.find((b) => b.id === state.board);
  /** 正在看方向白板时，它所属的空间 */
  const overviewSpace = currentBoard?.kind === "overview" ? state.spaces.find((s) => s.id === currentBoard.space) : undefined;
  const [selected, setSelected] = useState<string[]>([]);
  const [follow, setFollow] = useState(() => localStorage.getItem("follow") !== "0");
  const [panel, setPanel] = useState(true);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const closeSkills = useCallback(() => setSkillsOpen(false), []);
  const [tab, setTab] = useState<"chat" | "outline" | "sources" | "versions">("chat");
  const [detail, setDetail] = useState<"summary" | "full">(() =>
    localStorage.getItem("detail") === "full" ? "full" : "summary",
  );
  const running = [...state.tasks.values()].filter((t) => t.status === "running").length;
  const rf = useReactFlow();

  useEffect(() => {
    localStorage.setItem("follow", follow ? "1" : "0");
    localStorage.setItem("detail", detail);
  }, [follow, detail]);

  const onSelectionChange = useCallback((ids: string[]) => {
    setSelected((prev) => (prev.join() === ids.join() ? prev : ids));
  }, []);

  const clearSelection = useCallback(() => {
    rf.setNodes((nds) => nds.map((n) => (n.selected ? { ...n, selected: false } : n)));
    setSelected([]);
  }, [rf]);

  // ⌘Z 撤销，⇧⌘Z / ⌘Y 重做（输入框里交给浏览器自己处理）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if ((e.target as HTMLElement).closest("input, textarea, [contenteditable]")) return;
      const key = e.key.toLowerCase();
      if (key === "z" || key === "y") {
        e.preventDefault();
        client.send({ type: key === "z" && !e.shiftKey ? "undo" : "redo" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 切换白板：清掉选中，镜头看全局
  useEffect(() => {
    if (!state.board) return;
    setSelected([]);
    const t = setTimeout(() => rf.fitView({ duration: 300, maxZoom: 1 }), 250);
    return () => clearTimeout(t);
  }, [state.board, rf]);

  return (
    <div className={`app ${panel ? "with-panel" : ""}`}>
      <header className="topbar">
        <div className="brand">
          <span className={`status-dot ${state.connected ? (state.busy ? "busy" : "ok") : "off"}`} />
          MindIDE
          <span className="brand-sep">/</span>
          <SpaceSwitcher state={state} />
          <span className="brand-sep">/</span>
          <BoardSwitcher state={state} />
          <NewBoardButton />
          <DirectionChips state={state} />
        </div>
        <div className="topbar-actions">
          <button className="search-pill" title="搜索节点 ⌘K" onClick={() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }))}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <circle cx="7" cy="7" r="5" />
              <path d="M11 11l3.5 3.5" />
            </svg>
            <span className="search-pill-text">搜索节点…</span>
            <span className="kbd">⌘K</span>
          </button>
          <span className="topbar-sep" />
          <ModelMenu state={state} />
          <FileMenu selected={selected} />
          <MoreMenu onSkills={() => setSkillsOpen(true)} />
          <button className={`icon-btn ${panel ? "on" : ""}`} title={panel ? "隐藏侧栏" : "显示侧栏"} onClick={() => setPanel(!panel)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
              <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
              <path d="M10 2.5v11" />
              {panel && <path d="M10 2.5h2.5a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H10z" fill="currentColor" stroke="none" opacity="0.45" />}
            </svg>
          </button>
        </div>
      </header>
      <main className="stage">
        <Canvas state={state} follow={follow} detail={detail} onSelectionChange={onSelectionChange} />
        {/* 画布操作：贴在画布右上角，和应用级入口分开 */}
        <div className="canvas-toolbar">
          <OrganizeButton state={state} />
          <div className="tool-group">
            <button className="tool-btn icon" title="撤销 ⌘Z" disabled={!state.history.undo} onClick={() => client.send({ type: "undo" })}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5.5 3 2.5 6l3 3" />
                <path d="M2.5 6H10a3.5 3.5 0 0 1 0 7H7" />
              </svg>
            </button>
            <button className="tool-btn icon" title="重做 ⇧⌘Z" disabled={!state.history.redo} onClick={() => client.send({ type: "redo" })}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M10.5 3l3 3-3 3" />
                <path d="M13.5 6H6a3.5 3.5 0 0 0 0 7h3" />
              </svg>
            </button>
          </div>
          <div className="tool-group" title="节点默认显示摘要还是全文">
            <button className={`tool-btn ${detail === "summary" ? "on" : ""}`} onClick={() => setDetail("summary")}>
              摘要
            </button>
            <button className={`tool-btn ${detail === "full" ? "on" : ""}`} onClick={() => setDetail("full")}>
              全文
            </button>
          </div>
          <div className="tool-group">
            <button className={`tool-btn ${follow ? "on" : ""}`} title="AI 修改节点时镜头自动跟过去" onClick={() => setFollow(!follow)}>
              ◎ 跟随 AI
            </button>
            <button className="tool-btn icon" title="全览：镜头看全部节点" onClick={() => rf.fitView({ duration: 400, maxZoom: 1 })}>
              ⤢
            </button>
          </div>
        </div>
        <CompareBanner state={state} />
        <OrganizeBanner state={state} />
        {state.nodes.size === 0 && overviewSpace && (
          <div className="empty-board">
            <div className="empty-title">◆ 方向</div>
            <div className="muted">
              这里会从「{overviewSpace.name}」里所有白板整理出你整体的思考方向：哪些在升温、哪些在冷却、彼此有什么关系。
              <br />
              你在其他白板上停下来一会儿后，AI 会自动整理；也可以现在就开始。
            </div>
            {state.boards.some((b) => b.space === overviewSpace.id && !b.kind && b.nodeCount > 0) ? (
              <button className="primary" disabled={overviewSpace.organizing} onClick={() => client.send({ type: "overview:organize", space: overviewSpace.id })}>
                {overviewSpace.organizing ? "整理中…" : "↻ 现在整理"}
              </button>
            ) : (
              <div className="muted">空间里的白板还没有内容，先去写点东西吧。</div>
            )}
          </div>
        )}
        {state.nodes.size === 0 && !overviewSpace && (
          <div className="empty-board">
            <div className="empty-title">空白板</div>
            <div className="muted">在下方直接说出你的想法，AI 会把内容整理成节点</div>
            <button className="primary" onClick={() => client.createNode(null)}>
              ＋ 手动新建主题
            </button>
            <div className="empty-tips">
              双击空白处新建主题 · 选中节点按 Tab 加子节点 · 双击节点展开/收起 · 按 Space 弹窗看详情 · 右键更多操作
            </div>
          </div>
        )}
        <Composer
          state={state}
          selected={selected}
          onClearSelection={clearSelection}
          chatVisible={panel && tab === "chat"}
          onOpenChat={() => {
            setPanel(true);
            setTab("chat");
          }}
        />
        <div className="toasts">
          {state.errors.map((e) => (
            <div key={e.id} className="toast">
              {e.message}
            </div>
          ))}
        </div>
      </main>
      <ContextMenu />
      <SearchPalette state={state} />
      <CardDetail state={state} />
      {skillsOpen && <SkillsPanel selected={selected} onClose={closeSkills} />}
      {panel && (
        <aside className="panel">
          <div className="panel-tabs">
            <button className={tab === "chat" ? "on" : ""} onClick={() => setTab("chat")}>
              对话
            </button>
            <button className={tab === "outline" ? "on" : ""} onClick={() => setTab("outline")}>
              大纲{running > 0 && <span className="pill">{running}</span>}
            </button>
            <button className={tab === "sources" ? "on" : ""} onClick={() => setTab("sources")}>
              资料{state.sources.length > 0 && <span className="count">{state.sources.length}</span>}
            </button>
            <button className={tab === "versions" ? "on" : ""} onClick={() => setTab("versions")}>
              版本树<span className="count">{state.versions.length}</span>
            </button>
          </div>
          {tab === "chat" && <ChatPanel state={state} />}
          {tab === "outline" && <OutlinePanel state={state} />}
          {tab === "sources" && <SourcesPanel state={state} />}
          {tab === "versions" && <VersionPanel state={state} />}
        </aside>
      )}
    </div>
  );
}

export function App() {
  return (
    <ReactFlowProvider>
      <Shell />
    </ReactFlowProvider>
  );
}
