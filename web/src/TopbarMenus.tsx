import { useState } from "react";
import { client, type ClientState } from "./client.ts";
import { ui, type MenuItem } from "./ui.ts";
import { tagColor } from "./Tags.tsx";
import { organizeUnseen } from "./organize.ts";
import type { BoardMeta, SpaceMeta } from "../../server/types.ts";

/** 菜单里的单行输入表单（新建、重命名等） */
export function TextForm({
  title,
  initial = "",
  placeholder,
  confirm,
  danger,
  onSubmit,
  withInput = true,
  allowEmpty = false,
}: {
  title: string;
  initial?: string;
  placeholder?: string;
  confirm: string;
  danger?: boolean;
  withInput?: boolean;
  allowEmpty?: boolean;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const submit = () => {
    if (withInput && !allowEmpty && !value.trim()) return;
    ui.closeMenu();
    onSubmit(value.trim());
  };
  return (
    <div className="rel-form">
      <div className="ctx-title">{title}</div>
      {withInput && (
        <input
          autoFocus
          value={value}
          placeholder={placeholder}
          onChange={(e) => setValue(e.target.value)}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") submit();
          }}
        />
      )}
      <div className="rel-actions">
        <button className="ghost" onClick={() => ui.closeMenu()}>
          取消
        </button>
        <button className={danger ? "danger" : "primary"} onClick={submit} autoFocus={!withInput}>
          {confirm}
        </button>
      </div>
    </div>
  );
}

export const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  if (m < 60 * 24) return `${Math.round(m / 60)} 小时前`;
  const days = Math.round(m / 60 / 24);
  if (days < 7) return `${days} 天前`;
  const d = new Date(t);
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}年${md}`;
};

/** 在按钮下方打开菜单；form 替换菜单内容 */
function menuAt(e: React.MouseEvent) {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const at = { x: r.left, y: r.bottom + 6 };
  return {
    items: (items: MenuItem[]) => ui.openMenu({ ...at, items }),
    form: (node: React.ReactNode) => ui.openMenu({ ...at, items: [], form: node }),
  };
}

const currentSpace = (state: ClientState) => {
  const board = state.boards.find((b) => b.id === state.board);
  return state.spaces.find((s) => s.id === board?.space);
};

const organizedHint = (space: SpaceMeta | undefined) =>
  space?.organizing
    ? "整理中…"
    : space?.organizedAt
      ? `${organizeUnseen(space) ? "有新整理 · " : "整理于 "}${ago(space.organizedAt)}`
      : "还没整理";

/**
 * 白板按所属方向（第一个）分组，组按最近更新排；没有方向的放最后。
 * 还没有任何白板归入方向时不分组（标题为 null）
 */
function byDirection(boards: BoardMeta[]): [string | null, BoardMeta[]][] {
  if (!boards.some((b) => b.directions?.length)) return [[null, boards]];
  const groups = new Map<string, BoardMeta[]>();
  for (const b of boards) {
    const title = b.directions?.[0]?.title ?? "";
    groups.set(title, [...(groups.get(title) ?? []), b]);
  }
  // boards 已按最近更新排好，组的先后跟着组里最新的白板走；未归入方向的放最后
  return [...groups].sort(([a], [b]) => (a === "" ? 1 : 0) - (b === "" ? 1 : 0));
}

export function SpaceSwitcher({ state }: { state: ClientState }) {
  const space = currentSpace(state);
  const boardsIn = (id: string) => state.boards.filter((b) => b.space === id && !b.kind).length;

  const open = (e: React.MouseEvent) => {
    const menu = menuAt(e);
    const empty = space && !boardsIn(space.id) && state.spaces.length > 1;
    menu.items([
      { title: "空间" },
      ...state.spaces.map((s) => ({
        label: s.name,
        active: s.id === space?.id,
        hint: `${boardsIn(s.id)} 块白板`,
        onClick: () => s.id !== space?.id && client.send({ type: "spaces:switch", id: s.id }),
      })),
      { sep: true },
      {
        label: "新建空间",
        onClick: () =>
          menu.form(
            <TextForm
              title="新建空间"
              placeholder="空间名称，例如某项工作"
              confirm="创建"
              onSubmit={(name) => client.send({ type: "spaces:create", name })}
            />,
          ),
      },
      ...(space
        ? [
            {
              label: "重命名当前空间",
              onClick: () =>
                menu.form(
                  <TextForm
                    title="重命名空间"
                    initial={space.name}
                    confirm="保存"
                    onSubmit={(name) => client.send({ type: "spaces:rename", id: space.id, name })}
                  />,
                ),
            },
            {
              label: "空间说明…",
              hint: space.description ? "已写" : "帮 AI 判断主线",
              onClick: () =>
                menu.form(
                  <TextForm
                    title="这个空间是做什么的？整理方向时 AI 会按它判断什么是主线"
                    initial={space.description ?? ""}
                    placeholder="例如：数字员工产品的研发与商业化"
                    confirm="保存"
                    allowEmpty
                    onSubmit={(description) => client.send({ type: "spaces:describe", id: space.id, description })}
                  />,
                ),
            },
          ]
        : []),
      // 只有空的空间可以删除，方向白板随之删除
      ...(empty
        ? [
            {
              label: "删除当前空间",
              danger: true,
              onClick: () =>
                menu.form(
                  <TextForm
                    title={`删除空间「${space.name}」？它的方向白板也会一起删除。`}
                    confirm="删除"
                    danger
                    withInput={false}
                    onSubmit={() => client.send({ type: "spaces:delete", id: space.id })}
                  />,
                ),
            },
          ]
        : []),
    ]);
  };

  return (
    <button className="board-switch ghost" onClick={open} title="切换空间">
      {space?.name ?? "空间"} <span className="caret-down">▾</span>
    </button>
  );
}

export function BoardSwitcher({ state }: { state: ClientState }) {
  const current = state.boards.find((b) => b.id === state.board);
  const space = currentSpace(state);
  const inSpace = state.boards.filter((b) => b.space === current?.space);
  const overview = inSpace.find((b) => b.kind === "overview");

  const open = (e: React.MouseEvent) => {
    const menu = menuAt(e);
    const others = state.spaces.filter((s) => s.id !== current?.space);
    const item = (b: BoardMeta, label: string, hint: string, indent = false) => ({
      label,
      hint,
      active: b.id === state.board,
      indent,
      onClick: () => b.id !== state.board && client.send({ type: "boards:switch", id: b.id }),
    });
    const boards = inSpace.filter((b) => !b.kind);
    const groups = byDirection(boards);
    menu.items([
      { title: space ? `「${space.name}」的白板` : "白板" },
      ...(overview ? [item(overview, `◆ ${overview.name}`, organizedHint(space)), { sep: true as const }] : []),
      ...groups.flatMap(([title, list]) => [
        ...(title !== null ? [{ title: title || "未归入方向", group: true, muted: !title }] : []),
        ...list.map((b) => item(b, b.name, `${b.nodeCount} 节点 · ${ago(b.updatedAt)}`, title !== null)),
      ]),
      { sep: true },
      {
        label: "新建白板",
        onClick: () =>
          menu.form(
            <TextForm
              title="新建白板"
              placeholder="白板名称（可留空，稍后按主题自动命名）"
              confirm="创建"
              allowEmpty
              onSubmit={(name) => client.send({ type: "boards:create", name })}
            />,
          ),
      },
      ...(current
        ? [
            {
              label: "重命名当前白板",
              onClick: () =>
                menu.form(
                  <TextForm
                    title="重命名"
                    initial={current.name}
                    confirm="保存"
                    onSubmit={(name) => client.send({ type: "boards:rename", id: current.id, name })}
                  />,
                ),
            },
          ]
        : []),
      // 方向白板属于空间本身，不能移走或单独删除
      ...(current && !current.kind
        ? [
            ...(others.length
              ? [
                  {
                    label: "移到其他空间…",
                    onClick: () =>
                      menu.items([
                        { title: `把「${current.name}」移到` },
                        ...others.map((s) => ({ label: s.name, onClick: () => client.send({ type: "boards:move", id: current.id, space: s.id }) })),
                      ]),
                  },
                ]
              : []),
          ]
        : []),
      // 在方向白板上也能删，不用先切过去；方向白板本身不在列表里
      ...(boards.length
        ? [
            {
              label: "删除白板…",
              danger: true,
              onClick: () =>
                menu.items([
                  { title: "删除哪块白板？" },
                  ...boards.map((b) => ({
                    label: b.name,
                    hint: `${b.nodeCount} 节点 · ${ago(b.updatedAt)}`,
                    active: b.id === state.board,
                    onClick: () =>
                      menu.form(
                        <TextForm
                          title={`删除「${b.name}」？内容和版本历史都会删除，无法恢复（可先在「文件」里导出）。`}
                          confirm="删除"
                          danger
                          withInput={false}
                          onSubmit={() => client.send({ type: "boards:delete", id: b.id })}
                        />,
                      ),
                  })),
                ]),
            },
          ]
        : []),
    ]);
  };

  return (
    <button className="board-switch ghost" onClick={open} title="切换白板">
      {current?.kind === "overview" && "◆ "}
      {current?.name ?? "白板"}
      {current?.kind !== "overview" && organizeUnseen(space) && <span className="new-dot" title="方向白板有新的整理结果" />}{" "}
      <span className="caret-down">▾</span>
    </button>
  );
}

/** 普通白板上：它属于方向白板里的哪些方向，点击跳过去 */
export function DirectionChips({ state }: { state: ClientState }) {
  const current = state.boards.find((b) => b.id === state.board);
  const space = currentSpace(state);
  const dirs = current?.directions ?? [];
  if (current?.kind || !space || !dirs.length) return null;
  const shown = dirs.slice(0, 2);
  return (
    <span className="direction-chips">
      {shown.map((d) => (
        <button
          key={d.id}
          className="direction-chip"
          title={`方向白板里的方向${d.status ? `（${d.status}）` : ""}，点击查看`}
          style={d.status ? { borderColor: tagColor(d.status) } : undefined}
          onClick={() => client.openBoard(space.overview, d.id)}
        >
          ◆ {d.title}
        </button>
      ))}
      {dirs.length > shown.length && (
        <span className="muted" title={dirs.slice(2).map((d) => d.title).join("、")}>
          +{dirs.length - shown.length}
        </span>
      )}
    </span>
  );
}

/** 方向白板上：立即整理（平时后台会定期自动整理） */
export function OrganizeButton({ state }: { state: ClientState }) {
  const current = state.boards.find((b) => b.id === state.board);
  const space = currentSpace(state);
  if (current?.kind !== "overview" || !space) return null;
  return (
    <button
      className="tool-btn accent"
      disabled={space.organizing}
      title={`从空间里所有白板整理整体的思考方向；平时会在你停下来后定期自动整理。${organizedHint(space)}`}
      onClick={() => client.send({ type: "overview:organize", space: space.id })}
    >
      {space.organizing ? "整理中…" : "↻ 整理方向"}
    </button>
  );
}

/** 顶栏上紧挨白板名的「新白板」按钮 */
export function NewBoardButton() {
  return (
    <button
      className="icon-btn new-board"
      title="新建白板"
      onClick={(e) => {
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
        ui.openMenu({
          x: r.left,
          y: r.bottom + 6,
          items: [],
          form: (
            <TextForm
              title="新建白板"
              placeholder="白板名称（可留空，稍后按主题自动命名）"
              confirm="创建"
              allowEmpty
              onSubmit={(name) => client.send({ type: "boards:create", name })}
            />
          ),
        });
      }}
    >
      ＋
    </button>
  );
}

/** 顶栏「⋯」：不常用的入口 */
export function MoreMenu({ onSkills }: { onSkills: () => void }) {
  return (
    <button
      className="icon-btn"
      title="更多"
      onClick={(e) => menuAt(e).items([{ label: "技能 · 命令…", hint: "启用或禁用技能与命令", onClick: onSkills }])}
    >
      ⋯
    </button>
  );
}

const THINKING: { level: ClientState["thinking"]; label: string }[] = [
  { level: "off", label: "不思考" },
  { level: "low", label: "少量思考" },
  { level: "medium", label: "中等思考" },
  { level: "high", label: "深度思考" },
];

const shortName = (name: string) => name.replace(/\s*\(latest\)/, "").replace(/^Claude\s+/, "");

export function ModelMenu({ state }: { state: ClientState }) {
  const current = state.models.find((m) => m.key === state.model);
  const open = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const byProvider = new Map<string, typeof state.models>();
    for (const m of state.models) byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
    ui.openMenu({
      x: r.left,
      y: r.bottom + 6,
      items: [
        ...[...byProvider].flatMap(([provider, list]) => [
          { title: provider },
          ...list.map((m) => ({
            label: shortName(m.name),
            active: m.key === state.model,
            hint: m.reasoning ? "推理" : "",
            onClick: () => client.send({ type: "model:set", key: m.key }),
          })),
        ]),
        ...(current?.reasoning
          ? [
              { sep: true } as const,
              { title: "思考强度（越高越慢）" },
              ...THINKING.map((t) => ({
                label: t.label,
                active: t.level === state.thinking,
                onClick: () => client.send({ type: "thinking:set", level: t.level }),
              })),
            ]
          : []),
      ],
    });
  };
  if (!state.models.length) return null;
  return (
    <button className="ghost model-btn" onClick={open} title="切换模型">
      {current ? shortName(current.name) : "默认模型"}
      {current?.reasoning && state.thinking !== "off" && <span className="muted"> · {THINKING.find((t) => t.level === state.thinking)?.label}</span>}
      <span className="caret-down"> ▾</span>
    </button>
  );
}
