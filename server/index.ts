import Fastify from "fastify";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import multipart from "@fastify/multipart";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { WEB_DIST } from "./paths.ts";
import { isSupported } from "./sources.ts";
import { listModels } from "./agents.ts";
import { allTemplates, findTemplate, listSkills, setSkillEnabled, skillDetails } from "./skills.ts";
import { BoardManager } from "./boards.ts";
import { OverviewScheduler } from "./overview.ts";
import { firstLine } from "./store.ts";
import { commandDetails, CUSTOM_COMMANDS, listCommands, setCommandEnabled } from "./commands.ts";
import { forgetDir, rememberDir, saveSettings, settings } from "./settings.ts";
import type { ClientMsg, ServerMsg, WidgetTemplateInfo } from "./types.ts";
import type { Workspace } from "./workspace.ts";

const PORT = Number(process.env.PORT ?? 5174);
const boards = new BoardManager();
await boards.get(boards.current);
const overview = new OverviewScheduler(boards);
boards.isOrganizing = (space) => overview.isRunning(space);
overview.start();
const models = await listModels();

type Send = (msg: ServerMsg) => void;
/** 每个连接各自在看哪块白板 */
const clients = new Map<Send, () => string>();
const broadcast = (msg: ServerMsg) => clients.forEach((_, send) => send(msg));
const boardsMsg = (current: string): ServerMsg => ({ type: "boards", boards: boards.list(), spaces: boards.spaces(), current });
const broadcastBoards = () => clients.forEach((current, send) => send(boardsMsg(current())));

async function modelsMsg(): Promise<ServerMsg> {
  const ws = await boards.get(boards.current);
  return { type: "models", models, current: settings.model ?? ws.main.modelKey, thinking: settings.thinking };
}

boards.onChange = broadcastBoards;

const app = Fastify({ bodyLimit: 1024 * 1024 });
await app.register(websocket);
// preservePath：上传文件夹时文件名带相对路径
await app.register(multipart, { preservePath: true, limits: { fileSize: 100 * 1024 * 1024, files: 5000 } });

/** 上传参考资料（可多选）。以后做成产品时，上传整个文件夹也走这里 */
app.post<{ Params: { board: string }; Querystring: { folder?: string } }>("/api/boards/:board/sources", async (req, reply) => {
  if (!boards.has(req.params.board)) return reply.code(404).send({ error: "白板不存在" });
  const ws = await boards.get(req.params.board);
  const added: string[] = [];
  const rejected: string[] = [];
  // 上传文件夹：文件名是相对路径，整体作为一个目录资料
  if (req.query.folder) {
    const files: { path: string; buf: Buffer }[] = [];
    for await (const part of req.files()) {
      if (!isSupported(part.filename)) {
        part.file.resume();
        continue;
      }
      files.push({ path: part.filename, buf: await part.toBuffer() });
    }
    ws.sources.addUploadedFolder(req.query.folder, files);
    return { added: [`${req.query.folder}/（${files.length} 个文件）`], rejected };
  }
  for await (const part of req.files()) {
    if (!isSupported(part.filename)) {
      rejected.push(part.filename);
      part.file.resume();
      continue;
    }
    const buf = await part.toBuffer();
    // 提取文字可能较慢，后台处理，状态通过 sources 消息推送
    ws.sources.addUpload(part.filename, buf);
    added.push(part.filename);
  }
  return { added, rejected };
});

/** 本地目录浏览（选择代码库等目录用，仅本机服务） */
app.get<{ Querystring: { path?: string } }>("/api/fs/dirs", async (req, reply) => {
  const raw = req.query.path?.trim() || homedir();
  const abs = resolve(raw.replace(/^~(?=$|\/)/, homedir()));
  try {
    const entries = await readdir(abs, { withFileTypes: true });
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
    const markers = entries.filter((e) => [".git", "package.json", "pyproject.toml", "go.mod", "Cargo.toml"].includes(e.name)).map((e) => e.name);
    return { path: abs, parent: dirname(abs) === abs ? null : dirname(abs), dirs, project: markers.length > 0, home: homedir() };
  } catch (err: any) {
    return reply.code(400).send({ error: `无法读取目录：${abs}` });
  }
});

/** 技能面板：所有技能（包括禁用的）的正文、模板和上下文占用 */
app.get("/api/skills", async () => skillDetails());

/** 命令面板：所有命令（包括禁用的）的正文和用到的组件 */
app.get("/api/commands", async () => ({ customDir: CUSTOM_COMMANDS, commands: commandDetails() }));

/** 所有组件模板（前端插入表单用，不含代码） */
app.get("/api/widgets", async () =>
  allTemplates().map(({ ref, title, description, props, permissions, width }): WidgetTemplateInfo => ({ ref, title, description, props, permissions, ...(width ? { width } : {}) })),
);

/** 组件模板的代码（前端运行模板组件时取） */
app.get<{ Params: { skill: string; name: string } }>("/api/widgets/:skill/:name", async (req, reply) => {
  const t = findTemplate(`${req.params.skill}/${req.params.name}`);
  if (!t) return reply.code(404).send("");
  return reply.type("text/plain; charset=utf-8").header("cache-control", "no-store").send(t.code);
});

/** 空间的方向时间轴数据（方向白板上的时间轴组件取） */
app.get<{ Params: { space: string } }>("/api/spaces/:space/timeline", async (req, reply) => {
  const t = boards.timeline(req.params.space);
  if (!t) return reply.code(404).send({ error: "空间不存在" });
  return reply.header("cache-control", "no-store").send(t);
});

if (existsSync(WEB_DIST)) await app.register(fastifyStatic, { root: WEB_DIST });

app.get("/ws", { websocket: true }, async (socket) => {
  const send: Send = (msg) => socket.readyState === 1 && socket.send(JSON.stringify(msg));
  let ws: Workspace | undefined;
  let off: (() => void) | undefined;

  /** 把这个连接挂到某块白板上 */
  const attach = async (id: string) => {
    off?.();
    ws = await boards.get(id);
    if (boards.isOverview(id)) overview.ensureTimeline(boards.spaceOf(id), ws);
    off = ws.store.onMessage(send);
    for (const m of ws.snapshot()) send(m);
  };

  clients.set(send, () => ws?.id ?? boards.current);
  socket.on("close", () => {
    clients.delete(send);
    off?.();
  });

  // 先注册消息处理，避免初始化期间丢消息
  const ready = (async () => {
    send(boardsMsg(boards.current));
    send(await modelsMsg());
    send({ type: "skills", skills: listSkills() });
    send({ type: "commands", commands: listCommands() });
    send({ type: "recentDirs", dirs: settings.recentDirs });
    await attach(boards.current);
  })();

  socket.on("message", async (raw: Buffer) => {
    try {
      await ready;
      // 所在白板被别的窗口删掉了：切到当前白板
      if (ws && !boards.has(ws.id)) await attach(boards.current);
      const msg = JSON.parse(String(raw)) as ClientMsg;
      await handle(msg, ws!, attach, send);
      if (msg.type.startsWith("boards:") || msg.type.startsWith("spaces:")) broadcastBoards();
    } catch (err: any) {
      send({ type: "error", message: err?.message ?? String(err) });
    }
  });
});

/** 组件相关请求：结果或错误只回给发起的连接 */
function reply(send: Send, req: string, fn: () => string | undefined) {
  try {
    send({ type: "widget:reply", req, ok: true, result: fn() });
  } catch (err: any) {
    send({ type: "widget:reply", req, ok: false, error: err?.message ?? String(err) });
  }
}

async function handle(msg: ClientMsg, ws: Workspace, attach: (id: string) => Promise<void>, send: Send) {
  switch (msg.type) {
    case "widget:insert":
      return reply(send, msg.req, () => ws.widgetInsert(msg));
    case "widget:write":
      return reply(send, msg.req, () => ws.widgetWrite(msg.id, msg.write));
    case "version:get": {
      const v = ws.versions.get(msg.id);
      if (v) send({ type: "version:board", id: v.id, board: v.board });
      return;
    }
    case "changes:get":
      send({ type: "changes", id: msg.id, changes: ws.changes.forNode(msg.id) });
      return;
    case "boards:switch":
      if (!boards.has(msg.id)) return;
      boards.switchTo(msg.id);
      await attach(msg.id);
      return;
    case "boards:create": {
      // 新白板放在当前所在的空间
      const meta = boards.create(msg.name, boards.spaceOf(ws.id));
      boards.switchTo(meta.id);
      await attach(meta.id);
      return;
    }
    case "boards:move":
      boards.move(msg.id, msg.space);
      return;
    case "spaces:switch": {
      if (!boards.spaceRecord(msg.id)) return;
      const id = boards.entryOf(msg.id);
      boards.switchTo(id);
      await attach(id);
      return;
    }
    case "spaces:create": {
      // 新空间带一块空白板，直接开始
      const space = boards.createSpace(msg.name);
      const meta = boards.create("", space.id);
      boards.switchTo(meta.id);
      await attach(meta.id);
      return;
    }
    case "spaces:rename":
    case "spaces:describe": {
      if (msg.type === "spaces:rename") boards.renameSpace(msg.id, msg.name);
      else boards.describeSpace(msg.id, msg.description);
      // 空间名和说明写在方向白板的 system prompt 里
      const overview = boards.loadedOverview(msg.id);
      overview?.main.refreshSystemPrompt();
      return;
    }
    case "spaces:delete": {
      const next = await boards.removeSpace(msg.id);
      if (!boards.has(ws.id)) await attach(next);
      return;
    }
    case "overview:seed": {
      const n = ws.store.get(msg.id);
      const space = boards.spaceRecord(boards.spaceOf(ws.id));
      if (!n || !space || boards.isOverview(ws.id)) return;
      const title = n.title || firstLine(n.md, 16) || "未命名";
      const md = `来自 [${boards.boardName(ws.id)}](#board=${ws.id}/${n.id}) 的「${title}」${n.summary ? `\n\n> ${n.summary}` : ""}`;
      (await boards.get(space.overview)).seed(title, n.summary, md);
      return;
    }
    case "overview:organize":
      overview.organize(msg.space, true).catch((err) => send({ type: "error", message: `整理方向失败：${err?.message ?? err}` }));
      return;
    case "boards:rename":
      boards.rename(msg.id, msg.name);
      return;
    case "boards:delete": {
      const next = await boards.remove(msg.id);
      // 正在看被删白板的连接会在下一条消息时发现；当前连接直接切走
      if (ws.id === msg.id) await attach(next);
      return;
    }
    case "sources:addDir": {
      const src = await ws.sources.addDir(msg.path);
      rememberDir(src.path, src.name);
      broadcast({ type: "recentDirs", dirs: settings.recentDirs });
      return;
    }
    case "recentDirs:forget":
      forgetDir(msg.path);
      broadcast({ type: "recentDirs", dirs: settings.recentDirs });
      return;
    case "skills:toggle":
      setSkillEnabled(msg.name, msg.enabled);
      for (const w of boards.workspaces()) w.main.refreshSystemPrompt();
      broadcast({ type: "skills", skills: listSkills() });
      return;
    case "commands:toggle":
      // 命令不进 system prompt，切换后不用重建
      setCommandEnabled(msg.name, msg.enabled);
      broadcast({ type: "commands", commands: listCommands() });
      return;
    case "model:set":
      if (!models.some((m) => m.key === msg.key)) return;
      saveSettings({ model: msg.key });
      await Promise.all(boards.workspaces().map((w) => w.main.applyModel()));
      broadcast(await modelsMsg());
      return;
    case "thinking:set":
      saveSettings({ thinking: msg.level });
      await Promise.all(boards.workspaces().map((w) => w.main.applyModel()));
      broadcast(await modelsMsg());
      return;
    default:
      await ws.handle(msg);
  }
}

// 退出（包括开发模式下的自动重启）前把内存里的状态落盘
let exiting = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (exiting) return;
    exiting = true;
    overview.stop();
    for (const ws of boards.workspaces()) {
      try {
        ws.shutdown();
      } catch (err) {
        console.error(`[shutdown] ${ws.id}`, err);
      }
    }
    process.exit(0);
  });
}

await app.listen({ port: PORT, host: process.env.HOST ?? "127.0.0.1" });
console.log(`[server] http://127.0.0.1:${PORT}`);
