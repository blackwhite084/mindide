import { useEffect, useMemo, useState } from "react";
import type { BoardNode, CommandDetail, SkillDetail, WidgetPermission, WidgetTemplateInfo } from "../../server/types.ts";
import { client } from "./client.ts";
import { Markdown } from "./MdNode.tsx";
import { WidgetFrame } from "./WidgetFrame.tsx";
import { WidgetInsertForm } from "./WidgetInsertForm.tsx";

const PERMISSION_TEXT: Record<WidgetPermission, string> = { tags: "改标签", edit: "改内容", create: "新建", delete: "删除" };

/** 字数显示：1234 → 1.2k */
const size = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

/** 技能 / 命令面板：分两页，查看正文、启用 / 禁用 */
export function SkillsPanel({ selected, onClose }: { selected: string[]; onClose: () => void }) {
  const [tab, setTab] = useState<"skills" | "commands">("skills");

  // 打开时别让画布的快捷键（Tab 新建、退格删除、空格看详情）生效；Esc 关闭
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, textarea, select, [contenteditable]")) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") onClose();
      else if (![" ", "Tab", "Backspace", "Delete"].includes(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const tabs = (
    <div className="segmented" role="tablist">
      <button role="tab" aria-selected={tab === "skills"} className={tab === "skills" ? "on" : ""} onClick={() => setTab("skills")}>
        技能
      </button>
      <button role="tab" aria-selected={tab === "commands"} className={tab === "commands" ? "on" : ""} onClick={() => setTab("commands")}>
        命令
      </button>
    </div>
  );

  return (
    <div className="detail-backdrop" onPointerDown={onClose}>
      <div className="skills-panel" onPointerDown={(e) => e.stopPropagation()}>
        {tab === "skills" ? <SkillsTab tabs={tabs} selected={selected} onClose={onClose} /> : <CommandsTab tabs={tabs} onClose={onClose} />}
      </div>
    </div>
  );
}

/** 技能：查看技能正文和自带的组件，启用 / 禁用；禁用的技能不进上下文，白板上已有的组件照常运行 */
function SkillsTab({ tabs, selected, onClose }: { tabs: React.ReactNode; selected: string[]; onClose: () => void }) {
  const [skills, setSkills] = useState<SkillDetail[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [error, setError] = useState("");

  const load = () =>
    fetch("/api/skills")
      .then((r) => r.json())
      .then((list: SkillDetail[]) => {
        setSkills(list);
        setCurrent((c) => (c && list.some((s) => s.name === c) ? c : (list[0]?.name ?? null)));
        setError("");
      })
      .catch(() => setError("读取技能失败"));

  useEffect(() => {
    load();
  }, []);

  const toggle = (s: SkillDetail) => {
    client.send({ type: "skills:toggle", name: s.name, enabled: !s.enabled });
    // 先在本地翻转，服务端写完后再重新读一次（字数统计不变，主要是确认）
    setSkills((list) => list && list.map((x) => (x.name === s.name ? { ...x, enabled: !x.enabled } : x)));
    setTimeout(load, 300);
  };

  const enabled = skills?.filter((s) => s.enabled) ?? [];
  const resident = enabled.reduce((n, s) => n + s.resident, 0);
  const skill = skills?.find((s) => s.name === current);

  return (
    <>
      <div className="skills-head">
        {tabs}
        {skills && (
          <span className="muted">
            启用 {enabled.length} / {skills.length} 个 · 技能清单每轮常驻约 {size(resident)} 字
          </span>
        )}
        <span className="spacer" />
        <button className="ghost" title="重新读取技能目录" onClick={load}>
          刷新
        </button>
        <button className="ghost" title="关闭 Esc" onClick={onClose}>
          ✕
        </button>
      </div>
      <div className="skills-body">
        <div className="skills-list">
          {error && <div className="form-error">{error}</div>}
          {skills?.length === 0 && <div className="muted">还没有技能</div>}
          {skills?.map((s) => (
            <div key={s.name} className={`skills-entry ${s.name === current ? "on" : ""} ${s.enabled ? "" : "off"}`} onClick={() => setCurrent(s.name)}>
              <div className="skills-entry-head">
                <span className="name">{s.name}</span>
                <SourceBadge skill={s} />
                <span className="spacer" />
                <Switch on={s.enabled} onChange={() => toggle(s)} />
              </div>
              <div className="desc">{s.description}</div>
              <div className="meta">
                {s.templates.length > 0 && <span>{s.templates.length} 个组件 · </span>}
                常驻 {size(s.resident)} 字
              </div>
            </div>
          ))}
        </div>
        <div className="skills-detail">
          {skill ? <SkillView key={skill.name} skill={skill} selected={selected} onToggle={() => toggle(skill)} onClose={onClose} /> : null}
        </div>
      </div>
    </>
  );
}

/** 命令：用户输入 /名字 执行的提示词，只在执行时进上下文；自定义命令放在数据目录下，手写 Markdown */
function CommandsTab({ tabs, onClose }: { tabs: React.ReactNode; onClose: () => void }) {
  const [data, setData] = useState<{ customDir: string; commands: CommandDetail[] } | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [error, setError] = useState("");

  const load = () =>
    fetch("/api/commands")
      .then((r) => r.json())
      .then((d: { customDir: string; commands: CommandDetail[] }) => {
        setData(d);
        setCurrent((c) => (c && d.commands.some((x) => x.name === c) ? c : (d.commands[0]?.name ?? null)));
        setError("");
      })
      .catch(() => setError("读取命令失败"));

  useEffect(() => {
    load();
  }, []);

  const toggle = (c: CommandDetail) => {
    client.send({ type: "commands:toggle", name: c.name, enabled: !c.enabled });
    setData((d) => d && { ...d, commands: d.commands.map((x) => (x.name === c.name ? { ...x, enabled: !x.enabled } : x)) });
    setTimeout(load, 300);
  };

  const commands = data?.commands;
  const command = commands?.find((c) => c.name === current);

  return (
    <>
      <div className="skills-head">
        {tabs}
        {commands && (
          <span className="muted">
            启用 {commands.filter((c) => c.enabled).length} / {commands.length} 个 · 只在执行时进上下文，平时不占位置
          </span>
        )}
        <span className="spacer" />
        <button className="ghost" title="重新读取命令目录" onClick={load}>
          刷新
        </button>
        <button className="ghost" title="关闭 Esc" onClick={onClose}>
          ✕
        </button>
      </div>
      <div className="skills-body">
        <div className="skills-list">
          {error && <div className="form-error">{error}</div>}
          {commands?.length === 0 && <div className="muted">还没有命令</div>}
          {commands?.map((c) => (
            <div key={c.name} className={`skills-entry ${c.name === current ? "on" : ""} ${c.enabled ? "" : "off"}`} onClick={() => setCurrent(c.name)}>
              <div className="skills-entry-head">
                <span className="name">/{c.name}</span>
                <SourceBadge skill={c} />
                <span className="spacer" />
                <Switch on={c.enabled} onChange={() => toggle(c)} />
              </div>
              <div className="desc">{c.description}</div>
            </div>
          ))}
          {data && (
            <div className="cmd-howto muted">
              自定义命令：在 <code>{data.customDir}</code> 下新建 <code>名字.md</code>，写好后点「刷新」。同名的会覆盖内置命令。格式见右侧任一命令的源文件。
            </div>
          )}
        </div>
        <div className="skills-detail">{command ? <CommandView key={command.name} command={command} onToggle={() => toggle(command)} /> : null}</div>
      </div>
    </>
  );
}

function CommandView({ command: c, onToggle }: { command: CommandDetail; onToggle: () => void }) {
  return (
    <>
      <div className="skill-title">
        <h3>/{c.name}</h3>
        <SourceBadge skill={c} />
        <span className="spacer" />
        <label className="skill-enable">
          <Switch on={c.enabled} onChange={onToggle} />
          {c.enabled ? "已启用" : "已禁用"}
        </label>
      </div>
      <div className="skill-desc">{c.description}</div>
      <div className="skill-cost">
        <span>
          用法：<code>/{c.name}</code>
          {c.argumentHint ? ` + ${c.argumentHint}` : ""}
        </span>
        <span title="执行命令时注入的正文和组件说明">执行时注入 ≈ {size(c.onUse)} 字</span>
        <span className="path" title={c.file}>
          {c.file}
        </span>
      </div>
      {!c.enabled && <div className="skill-note">禁用中：输入框里不再列出，输入 /{c.name} 也不会执行。</div>}
      {c.widgets.length > 0 && (
        <>
          <div className="detail-label">用到的组件</div>
          <div className="cmd-widgets">
            {c.widgets.map((w) => (
              <code key={w}>{w}</code>
            ))}
          </div>
        </>
      )}
      <div className="detail-label">提示词</div>
      <div className="skill-md">
        <Markdown md={c.body} />
      </div>
    </>
  );
}

function SourceBadge({ skill }: { skill: Pick<SkillDetail, "source" | "overrides"> }) {
  if (skill.source === "builtin") return <span className="badge">内置</span>;
  return <span className="badge custom">{skill.overrides ? "自定义 · 覆盖内置" : "自定义"}</span>;
}

function Switch({ on, onChange }: { on: boolean; onChange: () => void }) {
  return (
    <button
      className={`switch ${on ? "on" : ""}`}
      role="switch"
      aria-checked={on}
      title={on ? "已启用，点击禁用" : "已禁用，点击启用"}
      onClick={(e) => {
        e.stopPropagation();
        onChange();
      }}
    >
      <span />
    </button>
  );
}

function SkillView({ skill, selected, onToggle, onClose }: { skill: SkillDetail; selected: string[]; onToggle: () => void; onClose: () => void }) {
  return (
    <>
      <div className="skill-title">
        <h3>{skill.name}</h3>
        <SourceBadge skill={skill} />
        <span className="spacer" />
        <label className="skill-enable">
          <Switch on={skill.enabled} onChange={onToggle} />
          {skill.enabled ? "已启用" : "已禁用"}
        </label>
      </div>
      <div className="skill-desc">{skill.description}</div>
      <div className="skill-cost">
        <span title="技能清单里的这一行，每轮对话都会带上">每轮常驻 ≈ {size(skill.resident)} 字</span>
        <span title="用 /skill 指定或 AI 调用 use_skill 时注入的正文和组件说明">调用时注入 ≈ {size(skill.onUse)} 字</span>
        <span className="path" title={skill.dir}>
          {skill.dir}
        </span>
      </div>
      {!skill.enabled && <div className="skill-note">禁用中：不进 AI 的上下文，不能用 /skill 调用，也不能插入新的组件；白板上已有的组件照常运行。</div>}

      {skill.templates.length > 0 && (
        <>
          <div className="detail-label">组件</div>
          {skill.templates.map((t) => (
            <TemplateCard key={t.ref} template={t} enabled={skill.enabled} selected={selected} onInserted={onClose} />
          ))}
        </>
      )}

      <div className="detail-label">SKILL.md</div>
      <div className="skill-md">
        <Markdown md={skill.body} />
      </div>
    </>
  );
}

/** 参数的默认值（预览和展示用） */
function defaults(t: WidgetTemplateInfo) {
  const props = t.props as { properties?: Record<string, { default?: unknown }> } | undefined;
  return Object.fromEntries(Object.entries(props?.properties ?? {}).flatMap(([k, p]) => (p.default === undefined ? [] : [[k, p.default]])));
}

function TemplateCard({
  template: t,
  enabled,
  selected,
  onInserted,
}: {
  template: WidgetTemplateInfo;
  enabled: boolean;
  selected: string[];
  onInserted: () => void;
}) {
  const [inserting, setInserting] = useState(false);
  const [runKey, setRunKey] = useState(0);
  // 预览用的假节点：只在 iframe 里运行，不进白板
  const node = useMemo<BoardNode>(
    () => ({
      id: `preview-${t.ref}`,
      kind: "widget",
      title: t.title,
      summary: "",
      md: "",
      parentId: null,
      pinned: false,
      x: 0,
      y: 0,
      open: true,
      fold: false,
      widget: { ref: t.ref, props: defaults(t) },
      createdAt: 0,
      updatedAt: 0,
    }),
    [t],
  );
  const props = t.props as { properties?: Record<string, { type?: string; description?: string; default?: unknown }>; required?: string[] } | undefined;
  const params = Object.entries(props?.properties ?? {});
  const parent = selected.length === 1 ? client.state.nodes.get(selected[0]) : undefined;

  return (
    <div className="tpl-card">
      <div className="tpl-head">
        <span className="name">{t.title}</span>
        <code>{t.ref}</code>
        <span className="spacer" />
        <button className="ghost small" title="重新运行预览" onClick={() => setRunKey((k) => k + 1)}>
          ↻
        </button>
        <button className="primary small" disabled={!enabled} title={enabled ? undefined : "启用技能后才能插入"} onClick={() => setInserting(true)}>
          插入到白板
        </button>
      </div>
      {t.description && <div className="tpl-desc">{t.description}</div>}
      <div className="tpl-perms">
        {t.permissions.length ? (
          <>
            <span className="muted">可以修改自己的子节点：</span>
            {t.permissions.map((p) => (
              <span key={p} className="perm">
                {PERMISSION_TEXT[p]}
              </span>
            ))}
          </>
        ) : (
          <span className="muted">只读：不会修改白板上的其他节点</span>
        )}
      </div>
      {params.length > 0 && (
        <table className="tpl-params">
          <tbody>
            {params.map(([k, p]) => (
              <tr key={k}>
                <td>
                  <code>{k}</code>
                  {props?.required?.includes(k) ? " *" : ""}
                </td>
                <td className="muted">{p.type ?? ""}</td>
                <td>{p.description ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {inserting && (
        <div className="tpl-insert">
          <div className="muted">{parent ? `插入到选中的「${parent.title || "未命名"}」下面` : "作为新主题插入到当前白板"}</div>
          <WidgetInsertForm template={t} parentId={parent?.id ?? null} onDone={onInserted} onCancel={() => setInserting(false)} />
        </div>
      )}
      <div className="tpl-preview">
        <div className="tpl-preview-label">预览{t.preview ? "（样例数据，操作不会影响白板）" : ""}</div>
        <WidgetFrame node={node} active runKey={runKey} preview={t.preview ?? {}} />
      </div>
    </div>
  );
}
