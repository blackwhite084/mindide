import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BoardNode, WidgetPreview, WidgetWrite } from "../../server/types.ts";
import type { SpaceTimeline } from "../../server/timeline.ts";
import { cleanDigest, cleanState, runHash, STATE_MAX } from "../../server/widget.ts";
import { client } from "./client.ts";
import { ui } from "./ui.ts";

/**
 * 组件节点的运行环境：sandbox 只给 allow-scripts（没有 allow-same-origin），代码碰不到主页面、cookie 和 WebSocket；
 * 内层 CSP 禁止一切网络请求，外层 index.html 的 frame-src 'none' 禁止 iframe 跳转到别的地址，
 * 这样即使代码拿到了白板数据也带不出去。与外面的通信只有 postMessage。
 */
const CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";

const BOOTSTRAP = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<style>
:root { color-scheme: dark; }
html, body { margin: 0; background: transparent; color: #e6e8eb; font: 13px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
body { padding: 2px; overflow-x: hidden; }
</style>
<script>
(() => {
  const post = (m) => parent.postMessage(Object.assign({ __minder: 1 }, m), "*");
  const report = (e) => post({ type: "error", message: String((e && (e.stack || e.message)) || e).slice(0, 2000) });
  let data = null;
  let state = {};
  const cbs = [];
  const list = (v) => (v == null ? [] : (Array.isArray(v) ? v : [v]).map(String));
  const calls = new Map();
  let seq = 0;
  // 修改子树：返回 Promise，没有权限或参数不对时 reject
  const call = (write) => new Promise((resolve, reject) => {
    const req = ++seq;
    calls.set(req, { resolve, reject });
    post({ type: "write", req, write });
  });
  window.minder = {
    get data() { return data; },
    get state() { return state; },
    get props() { return (data && data.props) || {}; },
    onData(cb) { cbs.push(cb); if (data) try { cb(data); } catch (e) { report(e); } },
    node: (id) => data && data.nodes.find((n) => n.id === id),
    children: (id) => (data ? data.nodes.filter((n) => n.parentId === (id === undefined ? data.self.id : id)) : []),
    // 浅合并，值为 null 删除该键；不会触发 onData（组件自己知道改了什么）
    setState(patch) {
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("minder.setState 需要一个对象");
      const next = Object.assign({}, state);
      for (const k of Object.keys(patch)) if (patch[k] === null) delete next[k]; else next[k] = patch[k];
      const json = JSON.stringify(next);
      if (json.length > ${STATE_MAX}) throw new Error("minder.setState：状态太大（" + json.length + " 字符，上限 ${STATE_MAX}）");
      state = JSON.parse(json);
      if (data) data = Object.assign({}, data, { state });
      post({ type: "state", state });
    },
    setDigest(text) { post({ type: "digest", text: String(text == null ? "" : text) }); },
    setTags(add, remove) { post({ type: "tags", add: list(add), remove: list(remove) }); },
    updateNode: (id, patch) => call(Object.assign({}, patch, { op: "update", target: id })),
    createNode: (init) => call(Object.assign({}, init, { op: "create" })),
    deleteNode: (id) => call({ op: "delete", target: id }),
    // 在白板上定位并选中一个节点（只是跳转，不改任何东西）
    focusNode(id) { post({ type: "focus", id: String(id) }); },
  };
  addEventListener("message", (e) => {
    if (e.source !== parent || !e.data || !e.data.__minder) return;
    if (e.data.type === "reply") {
      const c = calls.get(e.data.req);
      calls.delete(e.data.req);
      if (c) e.data.ok ? c.resolve(e.data.result) : c.reject(new Error(e.data.error));
      return;
    }
    if (e.data.type !== "data") return;
    // 带 state 说明状态来自外部（首次运行、模型修改、另一个窗口），否则保留本地的
    if ("state" in e.data) state = e.data.state || {};
    data = Object.assign({}, e.data.data, { state });
    for (const cb of cbs) try { cb(data); } catch (err) { report(err); }
  });
  addEventListener("error", (e) => report(e.error || e.message));
  addEventListener("unhandledrejection", (e) => report(e.reason));
  let last = 0;
  const size = () => {
    const h = Math.ceil(document.body ? document.body.getBoundingClientRect().bottom + scrollY : 0);
    if (h !== last) { last = h; post({ type: "resize", h }); }
  };
  addEventListener("DOMContentLoaded", () => new ResizeObserver(size).observe(document.body));
  addEventListener("load", () => { size(); post({ type: "ready" }); });
})();
</script>`;

function buildDoc(code: string) {
  // 写了完整文档就插进它的 <head>，否则包一层；注入的内容必须排在用户代码前面
  if (/<head[\s>]/i.test(code)) {
    const doc = code.replace(/<head[^>]*>/i, (m) => m + BOOTSTRAP);
    return /^\s*<!doctype/i.test(doc) ? doc : `<!doctype html>${doc}`;
  }
  return `<!doctype html><html><head>${BOOTSTRAP}</head><body>${code}</body></html>`;
}

/**
 * 在主页面上按下鼠标后，到松开之前所有组件的 iframe 都不接收鼠标：
 * 否则拖动节点时鼠标划进 iframe，松开的事件进了组件，画布以为还在拖，节点会一直跟着鼠标走。
 * 组件里自己的拖动（事件在 iframe 里面）不受影响
 */
if (typeof window !== "undefined") {
  const hold = () => document.body.classList.add("pointer-held");
  const release = () => document.body.classList.remove("pointer-held");
  window.addEventListener("pointerdown", hold, true);
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", release, true);
  window.addEventListener("blur", release);
}

const MIN_H = 40;
const MAX_H = 900;

/** 方向白板上的组件额外拿到空间的时间轴数据；同一空间的组件共用一次请求 */
const timelines = new Map<string, { key: string; data: Promise<SpaceTimeline | null> }>();
const TIMELINE_DEBOUNCE = 800;

function useSpaceTimeline() {
  const state = useSyncExternalStore(client.subscribe, client.getState);
  const board = state.boards.find((b) => b.id === state.board);
  const space = board?.kind === "overview" ? state.spaces.find((s) => s.id === board.space) : undefined;
  // 整理完成、空间里的白板（含方向白板本身：状态、日期）有改动时重新取
  const key = space
    ? [space.id, space.organizedAt, ...state.boards.filter((b) => b.space === space.id).map((b) => b.updatedAt)].join(":")
    : "";
  const [got, setGot] = useState<{ space: string; data: SpaceTimeline | null }>();
  useEffect(() => {
    if (!space) return;
    let live = true;
    const t = setTimeout(() => {
      const hit = timelines.get(space.id);
      if (!hit || hit.key !== key) {
        timelines.set(space.id, {
          key,
          data: fetch(`/api/spaces/${space.id}/timeline`)
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
        });
      }
      timelines.get(space.id)!.data.then((data) => live && setGot({ space: space.id, data }));
    }, got ? TIMELINE_DEBOUNCE : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [key, space?.id]);
  return space && got?.space === space.id ? got.data : null;
}

/** 给组件看的白板数据（只读）；组件自己的代码不给 */
function useBoardData(self: BoardNode) {
  const nodes = useSyncExternalStore(client.subscribe, () => client.state.nodes);
  const edges = useSyncExternalStore(client.subscribe, () => client.state.edges);
  const space = useSpaceTimeline();
  return useMemo(
    () => ({
      self: { id: self.id, title: self.title, summary: self.summary, parentId: self.parentId, tags: self.tags ?? [] },
      props: self.widget?.props ?? {},
      nodes: [...nodes.values()]
        .filter((n) => !n.draft)
        .map(({ id, title, summary, md, parentId, kind, tags, seq, createdAt, due }) => ({
          id,
          title,
          summary,
          md: kind === "widget" ? "" : md,
          parentId,
          kind,
          tags: tags ?? [],
          seq,
          createdAt,
          ...(due ? { due } : {}),
        })),
      edges: [...edges.values()].map(({ source, target, dir, label, reverseLabel }) => ({ source, target, dir, label, reverseLabel })),
      space,
    }),
    [nodes, edges, space, self.id, self.title, self.summary, self.parentId, self.tags, self.widget?.props],
  );
}

type FrameNode = { id: string; title: string; summary: string; md: string; parentId: string | null; kind: string; tags: string[]; seq?: number; createdAt?: number };

/** 预览（技能面板里）：用清单里的样例子节点代替白板，组件的写操作只改这份本地数据 */
function usePreviewData(self: BoardNode, preview: WidgetPreview | undefined) {
  const [kids, setKids] = useState<FrameNode[]>(() =>
    (preview?.children ?? []).map((c, i) => ({ id: `sample-${i}`, title: c.title, summary: c.summary ?? "", md: c.md ?? "", parentId: self.id, kind: "note", tags: c.tags ?? [], createdAt: i })),
  );
  const seq = useRef(0);
  const data = useMemo(
    () => ({
      self: { id: self.id, title: self.title, summary: self.summary, parentId: null, tags: [] },
      props: self.widget?.props ?? {},
      nodes: [{ id: self.id, title: self.title, summary: self.summary, md: "", parentId: null, kind: "widget", tags: [] }, ...kids],
      edges: [],
    }),
    [kids, self.id, self.title, self.summary, self.widget?.props],
  );
  const write = async (w: WidgetWrite): Promise<string | undefined> => {
    if (w.op === "create") {
      const id = `new-${++seq.current}`;
      setKids((k) => [...k, { id, title: w.title, summary: w.summary ?? "", md: w.md ?? "", parentId: w.parentId ?? self.id, kind: "note", tags: w.tags ?? [], createdAt: Date.now() }]);
      return id;
    }
    if (w.op === "delete") {
      setKids((k) => {
        const gone = new Set([w.target]);
        for (let more = true; more; ) {
          more = false;
          for (const n of k) if (n.parentId && gone.has(n.parentId) && !gone.has(n.id)) (gone.add(n.id), (more = true));
        }
        return k.filter((n) => !gone.has(n.id));
      });
      return;
    }
    setKids((k) =>
      k.map((n) => {
        if (n.id !== w.target) return n;
        const drop = new Set(w.removeTags ?? []);
        const tags = [...new Set([...n.tags, ...(w.addTags ?? [])])].filter((t) => !drop.has(t));
        return { ...n, ...(w.title !== undefined ? { title: w.title } : {}), ...(w.summary !== undefined ? { summary: w.summary } : {}), tags };
      }),
    );
  };
  return { data, write };
}

const templates = new Map<string, Promise<string | null>>();

/** 模板组件的代码：undefined 表示还在加载，null 表示找不到。点「重新运行」时重新取，改了模板不用刷新页面 */
function useTemplateCode(tplRef: string | undefined, runKey: number) {
  const [got, setGot] = useState<{ ref: string; code: string | null }>();
  useEffect(() => {
    if (!tplRef) return;
    let live = true;
    if (runKey || !templates.has(tplRef)) {
      templates.set(
        tplRef,
        fetch(`/api/widgets/${tplRef}`)
          .then((r) => (r.ok ? r.text() : null))
          .catch(() => null),
      );
    }
    templates.get(tplRef)!.then((code) => live && setGot({ ref: tplRef, code }));
    return () => {
      live = false;
    };
  }, [tplRef, runKey]);
  return tplRef && got?.ref === tplRef ? got.code : undefined;
}

const STATE_DEBOUNCE = 300;

/**
 * 组件状态的双向同步。组件写入的状态先留在 iframe 里，防抖后发给服务端；
 * 服务端回来的状态如果是自己发出去的（回声）就不再推回组件，免得覆盖组件里更新的本地状态；
 * 其余变化（模型修改、撤销、另一个窗口）才推给组件。
 */
function useWidgetState(node: BoardNode, preview: WidgetPreview | undefined) {
  const nodeRef = useRef(node);
  nodeRef.current = node;
  /** 组件里现在的状态（JSON） */
  const known = useRef<string | null>(null);
  /** 发出去还没回来的状态 */
  const inflight = useRef(new Set<string>());
  const pending = useRef<{ state?: Record<string, unknown>; digest?: string }>({});
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const flush = (id = nodeRef.current.id) => {
    clearTimeout(timer.current);
    const p = pending.current;
    pending.current = {};
    // 预览：状态只留在 iframe 里
    if (preview || (p.state === undefined && p.digest === undefined)) return;
    client.send({ type: "widget:state", id, ...p });
  };
  const schedule = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => flush(), STATE_DEBOUNCE);
  };
  // 卡片收起、切换白板时把没发出去的写入发掉
  useEffect(() => {
    const id = node.id;
    return () => flush(id);
  }, [node.id]);

  /** 组件发来的消息；返回 true 表示已处理 */
  const onMessage = (m: any): boolean => {
    if (m.type === "state") {
      const r = cleanState(m.state);
      if ("error" in r) return true;
      const json = JSON.stringify(r.state);
      known.current = json;
      inflight.current.add(json);
      pending.current.state = r.state;
      schedule();
    } else if (m.type === "digest" && typeof m.text === "string") {
      pending.current.digest = cleanDigest(m.text);
      schedule();
    } else if (m.type === "tags" && Array.isArray(m.add) && Array.isArray(m.remove)) {
      const n = nodeRef.current;
      const drop = new Set(m.remove.map(String));
      const tags = [...new Set([...(n.tags ?? []), ...m.add.map(String)])].filter((t) => !drop.has(t));
      if (!preview && tags.join("\n") !== (n.tags ?? []).join("\n")) client.send({ type: "node:update", id: n.id, patch: { tags } });
    } else return false;
    return true;
  };

  /** 服务端的状态有变化时调用：需要推给组件就返回它 */
  const external = (): { state: Record<string, unknown> } | undefined => {
    if (preview) return;
    const state = nodeRef.current.widget?.state ?? {};
    const json = JSON.stringify(state);
    if (json === known.current) {
      // 最新的写入已经回来，之前的都不会再来了
      inflight.current.clear();
      return;
    }
    if (inflight.current.has(json)) return;
    known.current = json;
    // 外部的修改优先：丢掉还没发出去的本地状态
    delete pending.current.state;
    return { state };
  };

  /** 组件（重新）开始运行：把当前状态交给它 */
  const initial = () => {
    const state = preview ? (preview.state ?? {}) : (nodeRef.current.widget?.state ?? {});
    known.current = JSON.stringify(state);
    inflight.current.clear();
    return { state };
  };

  return { onMessage, external, initial };
}

/** preview 给出时是预览：数据来自样例，不读写白板，也不上报运行结果 */
export function WidgetFrame({ node, active, runKey, preview }: { node: BoardNode; active: boolean; runKey: number; preview?: WidgetPreview }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(120);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const tplRef = node.widget?.ref;
  const tplCode = useTemplateCode(tplRef, runKey);
  const code = tplRef ? tplCode : node.md;
  const hash = useMemo(() => runHash(code ?? "", node.widget), [code, tplRef, node.widget?.props]);
  const doc = useMemo(() => (code ? buildDoc(code) : ""), [code]);
  const boardData = useBoardData(node);
  const sample = usePreviewData(node, preview);
  const data = preview ? sample.data : boardData;
  const dataRef = useRef<unknown>(data);
  dataRef.current = data;
  const sampleRef = useRef(sample);
  sampleRef.current = sample;
  const sync = useWidgetState(node, preview);
  const syncRef = useRef(sync);
  syncRef.current = sync;

  const frameKey = `${hash}-${runKey}`;
  // 同一个 iframe 第二次 load 说明代码试图跳转（已被 frame-src 拦下）
  const loads = useRef({ key: "", n: 0 });
  const onNavigate = useRef<() => void>(undefined);
  const onLoad = () => {
    if (loads.current.key !== frameKey) loads.current = { key: frameKey, n: 0 };
    if (++loads.current.n >= 2) onNavigate.current?.();
  };

  /** extra 带 state 时组件会用它替换本地状态 */
  const sendData = (extra?: { state: Record<string, unknown> }) =>
    ref.current?.contentWindow?.postMessage({ __minder: 1, type: "data", data: dataRef.current, ...extra }, "*");

  const missing = tplRef !== undefined && code === null;
  const loading = code === undefined;

  // 每次（重新）运行：清空状态，收集 ready 之后一小段时间内的报错，再上报给服务端
  useEffect(() => {
    setError(null);
    setReady(false);
    let err: string | null = null;
    let reported = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const report = () => {
      reported = true;
      if (!preview) client.send({ type: "widget:status", id: node.id, hash, error: err });
    };
    if (loading) return;
    if (missing) {
      err = `找不到组件模板 ${tplRef}`;
      setError(err);
      report();
      return;
    }
    const onMessage = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow || !e.data?.__minder) return;
      const m = e.data;
      if (syncRef.current.onMessage(m)) return;
      if (m.type === "write" && m.write && typeof m.write === "object") {
        const win = e.source as Window;
        const reply = (r: { ok: boolean; result?: string; error?: string }) => win.postMessage({ __minder: 1, type: "reply", req: m.req, ...r }, "*");
        (preview ? sampleRef.current.write(m.write) : client.widgetWrite(node.id, m.write)).then(
          (result) => reply({ ok: true, result }),
          (err: Error) => reply({ ok: false, error: err.message }),
        );
        return;
      }
      if (m.type === "focus" && typeof m.id === "string") {
        // 预览里的样例节点不在白板上
        if (!preview && client.state.nodes.has(m.id)) ui.focusNode(m.id);
        return;
      }
      if (m.type === "resize" && typeof m.h === "number") {
        setHeight(Math.max(MIN_H, Math.min(MAX_H, m.h)));
      } else if (m.type === "error" && typeof m.message === "string") {
        err ??= m.message.slice(0, 2000);
        setError(err);
        if (reported) report();
      } else if (m.type === "ready") {
        setReady(true);
        sendData(syncRef.current.initial());
        // 给异步代码（定时器、第一次拿到数据后的渲染）一点时间暴露错误
        timer = setTimeout(report, 500);
      }
    };
    onNavigate.current = () => {
      err ??= "组件试图跳转页面，已被阻止";
      setError(err);
      report();
    };
    window.addEventListener("message", onMessage);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
  }, [node.id, hash, runKey, loading, missing]);

  // 白板变化时推给组件（节流，AI 流式写节点时不至于每个 token 都推）
  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => sendData(), 200);
    return () => clearTimeout(t);
  }, [data, ready]);

  // 状态被外部改了（模型、撤销、另一个窗口）：马上推给组件
  const widgetState = node.widget?.state;
  useEffect(() => {
    if (!ready) return;
    const ext = sync.external();
    if (ext) sendData(ext);
  }, [widgetState, ready]);

  return (
    <div className={`widget ${active ? "active nodrag nowheel" : ""}`}>
      {doc ? (
        <iframe
          key={frameKey}
          ref={ref}
          onLoad={onLoad}
          title={node.title || "组件"}
          sandbox="allow-scripts"
          srcDoc={doc}
          style={{ height }}
        />
      ) : (
        loading && <div className="muted widget-loading">加载组件…</div>
      )}
      {/* 没选中时盖一层，让拖动、缩放白板不被 iframe 吃掉；选中后才能和组件交互 */}
      {!active && <div className="widget-shield" title="选中后可交互" />}
      {error && (
        <div className="widget-error nodrag">
          <span className="msg">
            {tplRef ? `模板 ${tplRef} ` : ""}运行出错：{error.split("\n")[0]}
          </span>
          {/* 模板的代码不归 AI 改 */}
          {!tplRef && (
            <button
              onClick={() =>
                client.send({
                  type: "chat",
                  text: `组件「${node.title}」运行报错，请修复：\n${error}`,
                  mode: "queue",
                  contextNodeIds: [node.id],
                  // 只修这个组件
                  bounds: { reach: "subtree", protect: false },
                })
              }
            >
              让 AI 修复
            </button>
          )}
        </div>
      )}
    </div>
  );
}
