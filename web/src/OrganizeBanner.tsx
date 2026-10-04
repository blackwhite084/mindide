import { useState } from "react";
import { client, type ClientState } from "./client.ts";
import { markOrganizeSeen, organizeUnseen } from "./organize.ts";
import { ago } from "./TopbarMenus.tsx";
import { Markdown } from "./MdNode.tsx";

/** 方向白板顶部：上次整理在方向上改了什么，可以和整理前对比；看过关掉后，下次整理再出现 */
export function OrganizeBanner({ state }: { state: ClientState }) {
  const board = state.boards.find((b) => b.id === state.board);
  const space = board?.kind === "overview" ? state.spaces.find((s) => s.id === board.space) : undefined;
  const [, rerender] = useState(0);
  if (!space || state.compare || !state.nodes.size) return null;
  if (space.organizing) {
    return (
      <div className="organize-banner">
        <span className="organize-title">◆ 正在整理方向…</span>
        <span className="muted">AI 在读空间里的白板，进度在侧栏「调度板」</span>
      </div>
    );
  }
  const at = space.organizedAt;
  if (!at || !organizeUnseen(space)) return null;
  const dismiss = () => {
    markOrganizeSeen(space);
    rerender((n) => n + 1);
  };
  return (
    <div className="organize-banner">
      <span className="organize-title">◆ 上次整理 · {ago(at)}</span>
      <div className="organize-note">
        <Markdown md={space.organizedNote ?? ""} />
      </div>
      <span className="organize-actions">
        {space.organizedFrom && (
          <button className="ghost" title="和整理前的方向白板对比" onClick={() => client.startCompare(space.organizedFrom!)}>
            看对比
          </button>
        )}
        <button className="ghost" title="知道了" onClick={dismiss}>
          ✕
        </button>
      </span>
    </div>
  );
}
