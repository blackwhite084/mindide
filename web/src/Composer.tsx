import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import ReactMarkdown from "react-markdown";
import type { ClientState } from "./client.ts";
import { client } from "./client.ts";
import { ui } from "./ui.ts";
import type { AiReach } from "../../server/types.ts";

const REACHES: { reach: AiReach; label: string; title: string }[] = [
  { reach: "chat", label: "只聊", title: "只讨论，AI 不改白板" },
  { reach: "subtree", label: "关注之下", title: "只在关注（选中）的节点下面改动，不新建主题；没有关注节点时按「本白板」" },
  { reach: "board", label: "本白板", title: "只改动当前这一层白板，不碰其他白板" },
  { reach: "all", label: "全部", title: "不限范围，可以跨白板整理" },
];

function load<T>(key: string, fallback: T, ok: (v: string) => boolean): T {
  try {
    const v = localStorage.getItem(key);
    return v !== null && ok(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, v: string) {
  try {
    localStorage.setItem(key, v);
  } catch {}
}

/** AI 能改动哪里：范围（默认跟随关注的节点）+ 保护已有内容 */
function BoundsBar({ reach, effective, protect, hasFocus, onReach, onProtect }: {
  reach: AiReach;
  effective: AiReach;
  protect: boolean;
  hasFocus: boolean;
  onReach: (r: AiReach) => void;
  onProtect: (p: boolean) => void;
}) {
  return (
    <div className="bounds-bar">
      <div className="segmented" role="radiogroup" aria-label="AI 改动范围">
        {REACHES.map((r) => {
          const disabled = r.reach === "subtree" && !hasFocus;
          return (
            <button
              key={r.reach}
              role="radio"
              aria-checked={effective === r.reach}
              className={effective === r.reach ? "on" : ""}
              disabled={disabled}
              title={disabled ? "先选中节点" : r.title}
              onClick={() => onReach(r.reach)}
            >
              {r.label}
            </button>
          );
        })}
      </div>
      {reach === "subtree" && !hasFocus && <span className="muted">选中节点后只改它下面</span>}
      <button
        className={`protect ${protect ? "on" : ""}`}
        disabled={effective === "chat"}
        aria-pressed={protect}
        title="开启后，已有的节点、关系、分组 AI 只能看不能改，只能在下面新增"
        onClick={() => onProtect(!protect)}
      >
        {protect ? "🛡 保护已有" : "保护已有"}
      </button>
    </div>
  );
}

/** 斜杠菜单里的一项：命令或技能 */
interface SlashItem {
  insert: string;
  label: string;
  kind: "命令" | "技能";
  description: string;
}

interface Props {
  state: ClientState;
  selected: string[];
  onClearSelection: () => void;
  chatVisible: boolean;
  onOpenChat: () => void;
}

/** 输入框上方的一行状态：AI 正在做什么 */
function StatusLine({ state, chatVisible, onOpenChat }: Pick<Props, "state" | "chatVisible" | "onOpenChat">) {
  const last = [...state.chat].reverse().find((c) => c.role === "ai");
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => setDismissed(null), [last?.id]);
  const running = state.busy ? last?.activity?.findLast((a) => a.status === "running") : undefined;
  const tasks = [...state.tasks.values()].filter((t) => t.status === "running").length;

  let status: React.ReactNode = null;
  if (state.busy) {
    status = running ? (
      <span className={running.nodeId ? "linkable" : ""} onClick={() => running.nodeId && ui.focusNode(running.nodeId)}>
        {running.label}
      </span>
    ) : last?.streaming && last.text ? (
      "回复中…"
    ) : (
      "思考中…"
    );
  }
  // 对话面板不可见时，在这里简短展示 AI 的回复
  const peek = !chatVisible && last?.text.trim() && dismissed !== last.id ? last : undefined;
  if (!status && !peek && !tasks) return null;
  return (
    <div className="status-line">
      {peek && (
        <div className="peek" onClick={onOpenChat} title="打开对话">
          <div className="md">
            <ReactMarkdown>{peek.text.length > 280 ? peek.text.slice(-280) : peek.text}</ReactMarkdown>
          </div>
          <button
            className="ghost"
            onClick={(e) => {
              e.stopPropagation();
              setDismissed(peek.id);
            }}
          >
            ×
          </button>
        </div>
      )}
      {(status || tasks > 0) && (
        <div className="status-row">
          {status && (
            <>
              <span className="pulse-dot" />
              {status}
            </>
          )}
          {tasks > 0 && <span className="muted">后台任务 {tasks} 个运行中</span>}
        </div>
      )}
    </div>
  );
}

export function Composer({ state, selected, onClearSelection, chatVisible, onOpenChat }: Props) {
  const [text, setText] = useState("");
  const [hint, setHint] = useState<string | undefined>();
  const ta = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    ui.focusComposer = (placeholder) => {
      setHint(placeholder);
      requestAnimationFrame(() => ta.current?.focus());
    };
  }, []);
  const [pick, setPick] = useState(0);
  const [reach, setReach] = useState<AiReach>(() => load("aiReach", "subtree", (v) => REACHES.some((r) => r.reach === v)));
  const [protect, setProtect] = useState(() => load<string>("aiProtect", "0", () => true) === "1");
  // 「关注之下」是默认档：没有关注节点时按本白板
  const effective: AiReach = reach === "subtree" && !selected.length ? "board" : reach;
  // 只在方向白板上能用的命令，在别的白板上不列出
  const currentKind = state.boards.find((b) => b.id === state.board)?.kind;
  // 输入 / 开头且还没输入空格时，列出可用的命令和技能；/skill: 开头只列技能
  const slash = /^\/(skill:)?([\w-]*)$/.exec(text);
  const matches: SlashItem[] = slash
    ? [
        ...(slash[1] ? [] : state.commands.filter((c) => c.name.includes(slash[2]) && (!c.boards || c.boards === currentKind)).map((c) => ({ insert: `/${c.name} `, label: `/${c.name}`, kind: "命令" as const, ...c }))),
        ...state.skills.filter((s) => s.name.includes(slash[2])).map((s) => ({ insert: `/skill:${s.name} `, label: `/skill:${s.name}`, kind: "技能" as const, ...s })),
      ]
    : [];
  // 选好命令后在输入框下面提示可以补充什么
  const typed = /^\/([\w-]+)\s/.exec(text);
  const argHint = typed && state.commands.find((c) => c.name === typed[1])?.argumentHint;
  const choose = (item: SlashItem) => {
    setText(item.insert);
    setPick(0);
    ta.current?.focus();
  };
  const { queue, busy } = state;
  const queued = [...queue.steering.map((t) => ({ t, steer: true })), ...queue.followUp.map((t) => ({ t, steer: false }))];

  const send = (mode: "queue" | "steer") => {
    const value = text.trim();
    if (!value) return;
    client.send({ type: "chat", text: value, mode, contextNodeIds: selected, view: client.state.view, bounds: { reach: effective, protect } });
    setText("");
    setHint(undefined);
    onClearSelection();
    ta.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // 输入法组字（含语音输入法）时的回车不发送
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (matches.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setPick((p) => (p + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
        e.preventDefault();
        choose(matches[Math.min(pick, matches.length - 1)]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setText("");
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send(e.metaKey || e.ctrlKey ? "steer" : "queue");
    } else if (e.key === "Escape" && busy) {
      e.preventDefault();
      client.send({ type: "abort" });
    }
  };

  return (
    <div className="composer">
      <StatusLine state={state} chatVisible={chatVisible} onOpenChat={onOpenChat} />
      {queued.length > 0 && (
        <div className="queue">
          <div className="queue-head">
            <span>排队中 {queued.length}</span>
            <button className="ghost" onClick={() => client.send({ type: "queue:clear" })}>
              清空
            </button>
          </div>
          {queued.map((q, i) => (
            <div key={i} className={`queue-item ${q.steer ? "steer" : ""}`}>
              <span className="tag">{q.steer ? "插话" : "稍后"}</span>
              <span className="queue-text">{q.t}</span>
            </div>
          ))}
        </div>
      )}
      {selected.length > 0 && (
        <div className="context-chips">
          <span className="muted">关注</span>
          {selected.map((id) => {
            const n = state.nodes.get(id);
            return (
              <span key={id} className="chip">
                {n?.title || n?.summary.slice(0, 16) || id}
              </span>
            );
          })}
          <button className="ghost" onClick={onClearSelection}>
            ×
          </button>
        </div>
      )}
      {matches.length > 0 && (
        <div className="skill-menu">
          {matches.map((s, i) => (
            <div
              key={s.label}
              className={`skill-item ${i === Math.min(pick, matches.length - 1) ? "active" : ""}`}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(s);
              }}
            >
              <span className="skill-kind">{s.kind}</span>
              <span className="skill-name">{s.label}</span>
              <span className="muted">{s.description}</span>
            </div>
          ))}
        </div>
      )}
      {argHint && !matches.length && <div className="arg-hint muted">{argHint}</div>}
      <BoundsBar
        reach={reach}
        effective={effective}
        protect={protect}
        hasFocus={selected.length > 0}
        onReach={(r) => {
          setReach(r);
          save("aiReach", r);
        }}
        onProtect={(p) => {
          setProtect(p);
          save("aiProtect", p ? "1" : "0");
        }}
      />
      <div className="composer-box">
        <textarea
          ref={ta}
          rows={1}
          value={text}
          placeholder={
            hint ?? (busy ? "AI 正在回答…继续输入会排队（⌘↵ 插话，Esc 打断）" : "想到什么说什么… (↵ 发送，⇧↵ 换行)")
          }
          onBlur={() => !text && setHint(undefined)}
          onChange={(e) => {
            setText(e.target.value);
            setPick(0);
            e.target.style.height = "auto";
            e.target.style.height = Math.min(e.target.scrollHeight, 200) + "px";
          }}
          onKeyDown={onKeyDown}
          autoFocus
        />
        <div className="composer-actions">
          {busy && (
            <button className="danger" title="Esc" onClick={() => client.send({ type: "abort" })}>
              打断
            </button>
          )}
          {busy && (
            <button title="⌘↵" onClick={() => send("steer")} disabled={!text.trim()}>
              插话
            </button>
          )}
          <button className="primary" onClick={() => send("queue")} disabled={!text.trim()}>
            {busy ? "排队" : "发送"}
          </button>
        </div>
      </div>
    </div>
  );
}
