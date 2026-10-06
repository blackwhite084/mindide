// 前后端共享的数据结构

/** note：普通内容节点；task：后台任务产出的报告；widget：组件，md 里是在沙箱中运行的 HTML */
export type NodeKind = "note" | "task" | "widget";

/** 节点相对父节点的位置：左边 / 右边 / 下边；没设置时跟随父级的展开方向 */
export type NodeSide = "left" | "right" | "bottom";

export interface Activity {
  id: string;
  tool: string;
  label: string;
  status: "running" | "done" | "error";
  detail?: string;
  /** 该操作涉及的节点，点击可定位 */
  nodeId?: string;
  /** ask_user：向用户提的问题和用户的回答 */
  ask?: AskState;
}

export interface AskQuestion {
  question: string;
  /** 很短的标签 */
  header?: string;
  /** 候选项；没有时用户直接输入 */
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}

/** 一个问题的回答：选中的候选项 + 自己输入的内容 */
export interface AskAnswer {
  selected: string[];
  text?: string;
}

export interface AskState {
  questions: AskQuestion[];
  /** undefined：还没回答；null：跳过 / 取消 */
  answers?: AskAnswer[] | null;
}

export type EditField = "md" | "summary";

/** 修改者：谁做的这次改动 */
export interface Actor {
  kind: "user" | "ai" | "task" | "widget" | "system";
  /** 显示名：你 / AI / 任务「xx」 / 组件「xx」 */
  name: string;
  /** 经由什么操作：撤销、重做、回到版本、导入…… */
  via?: string;
  /** 属于哪一轮：对话里用户那条消息的 id，或后台任务 id */
  turn?: string;
}

/**
 * 变更日志里的一条：一个节点 / 关系线 / 分组的一次创建、修改或删除。
 * before / after 只含变化了的字段（创建时只有 after，删除时只有 before，都是全部字段）
 */
export interface Change {
  seq: number;
  at: number;
  actor: Actor;
  entity: "node" | "edge" | "group";
  op: "create" | "update" | "delete";
  id: string;
  /** 当时的名字：节点 / 分组标题，关系线是「甲 → 乙」；删除之后也能看出是什么 */
  title: string;
  /** 涉及的节点：节点自己；关系线的两端 */
  refs: string[];
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface LastEdit {
  field: EditField;
  before: string;
  after: string;
  at: number;
  by: string;
}

export interface BoardNode {
  id: string;
  kind: NodeKind;
  title: string;
  /** 一两句话的要点摘要，折叠状态下展示 */
  summary: string;
  md: string;
  /** 思维树中的父节点；没有则为根（主题） */
  parentId: string | null;
  /** 手动拖动后固定位置，不参与自动排版 */
  pinned: boolean;
  x: number;
  y: number;
  /** 展开正文 */
  open: boolean;
  /** 折叠子树 */
  fold: boolean;
  /** 所在分组，只写在根节点（主题）上；子节点跟随所在主题 */
  groupId?: string;
  /** 子白板的入口卡片：点进去是一块独立的画布，里面的主题和分组的 scope 指向它 */
  subboard?: boolean;
  /** 主题所在的子白板（入口节点 id），只写在根节点上；没有则在主白板。在分组里时与分组的 scope 一致 */
  scope?: string;
  /** 模型仍在生成中的草稿节点 */
  draft?: boolean;
  /** 用户锁定：AI 不能修改它和它的子孙，也不能在下面新增（用户手动编辑不受影响） */
  locked?: boolean;
  /** 布局提示：放在父节点的哪一边（只对有父节点的节点有效） */
  side?: NodeSide;
  /** 子节点有序（步骤、排名、时间线……）：显示序号、按 seq 排列；默认无序，子节点按多列铺开 */
  ordered?: boolean;
  /** 在有序父节点的子节点里的次序（越小越靠前）；没有的排在最后，按创建时间 */
  seq?: number;
  /** 自定义标签：可以标记为任何东西（状态、类型、用户的偏好……），用于筛选和定位 */
  tags?: string[];
  /** 日期（YYYY-MM-DD）：计划在什么时候做、截止日期、预计的里程碑 */
  due?: string;
  /** 顶层分列时在第几列（只对根节点有效）；AI 一轮结束时定下来，之后手动编辑不再重排 */
  col?: number;
  lastEdit?: LastEdit;
  /** 组件节点的运行状态（只对 kind = "widget" 有效） */
  widget?: WidgetData;
  createdAt: number;
  updatedAt: number;
}

/** 模板组件可以声明的权限，范围都限于组件自己的子树（不含组件本身） */
export type WidgetPermission = "tags" | "edit" | "create" | "delete";

/** 模板组件对子树的写操作；需要模板清单里声明对应权限 */
export type WidgetWrite =
  /** 改标题 / 摘要 / 正文要 edit 权限，改标签要 tags 权限 */
  | { op: "update"; target: string; title?: string; summary?: string; md?: string; addTags?: string[]; removeTags?: string[] }
  /** parentId 省略时挂在组件下面；返回新节点 id */
  | { op: "create"; parentId?: string; title: string; summary?: string; md?: string; tags?: string[] }
  /** 连同子孙一起删除 */
  | { op: "delete"; target: string };

/** 给前端插入表单用的模板信息（不含代码） */
export interface WidgetTemplateInfo {
  ref: string;
  title: string;
  description: string;
  props?: Record<string, unknown>;
  permissions: WidgetPermission[];
  /** 技能面板里预览用的样例数据 */
  preview?: WidgetPreview;
  /** 展开时卡片的宽度（px） */
  width?: number;
}

/** 模板清单里的预览样例：组件的子节点和状态 */
export interface WidgetPreview {
  children?: { title: string; summary?: string; md?: string; tags?: string[] }[];
  state?: Record<string, unknown>;
}

/** 技能面板里的一个技能 */
export interface SkillDetail extends SkillInfo {
  body: string;
  source: "builtin" | "custom";
  overrides: boolean;
  enabled: boolean;
  dir: string;
  /** 常驻在每一轮 system prompt 里的字数 */
  resident: number;
  /** 被调用时注入的字数（正文 + 模板清单） */
  onUse: number;
  templates: WidgetTemplateInfo[];
}

/** 组件节点的附加数据。state / digest 主要由组件运行时写入，不算内容编辑（没有「已改」标记） */
export interface WidgetData {
  /** 模板组件：技能名/模板名（如 kanban/board），代码取自模板，节点的 md 为空；没有则是自己写代码的组件 */
  ref?: string;
  /** 模板组件的参数（已按模板的 schema 校验并补上默认值）；转为自定义组件后保留，代码里仍然可以读 */
  props?: Record<string, unknown>;
  /** 任意 JSON 对象，组件用 minder.setState 写入 */
  state?: Record<string, unknown>;
  /** 组件对当前状态的一句话描述，给模型看（canvas_list 里只显示它，不显示 state） */
  digest?: string;
}

/** 节点之间的关系线（树的父子关系不在这里） */
export interface BoardEdge {
  id: string;
  source: string;
  target: string;
  /** forward：source → target；both：双向；none：无箭头 */
  dir: "forward" | "both" | "none";
  /** source → target 方向的关系文字 */
  label?: string;
  /** target → source 方向的关系文字（仅双向时） */
  reverseLabel?: string;
}

export type EdgePatch = Partial<Pick<BoardEdge, "dir" | "label" | "reverseLabel">>;

/**
 * 分组：画布上的一块区域，装若干个完整的主题（不属于思维树）。
 * 组内卡片的 x/y 是相对分组原点的坐标，移动分组不需要改动里面的卡片。
 */
export interface BoardGroup {
  id: string;
  title: string;
  /** 分组原点（组内自动排版从这里开始）；pinned 时有效 */
  x: number;
  y: number;
  /** 拖动过就固定位置，否则和未分组的主题一起自动排列 */
  pinned: boolean;
  /** 折叠成一张小卡片 */
  fold: boolean;
  /** 自动排列时的顺序键（和主题的 createdAt 比较） */
  order: number;
  /** 顶层分列时在第几列，同 BoardNode.col */
  col?: number;
  /** 所在的子白板（入口节点 id）；没有则在主白板 */
  scope?: string;
  createdAt: number;
}

export type GroupPatch = Partial<Pick<BoardGroup, "title" | "x" | "y" | "pinned" | "fold" | "col">>;

export interface ChatEntry {
  id: string;
  role: "user" | "ai";
  text: string;
  /** 推理模型的思考过程 */
  thinking?: string;
  contextNodeIds?: string[];
  /** 用户消息：这条消息允许 AI 改动的范围 */
  bounds?: AiBounds;
  activity?: Activity[];
  streaming?: boolean;
  at: number;
}

/**
 * AI 能改动白板的哪里：chat 不改白板；subtree 只在关注节点的子树里；
 * board 只在用户所在的这一层白板；all 不限
 */
export type AiReach = "chat" | "subtree" | "board" | "all";

export interface AiBounds {
  reach: AiReach;
  /** 保护已有内容：这一轮之前就有的节点、关系、分组只读，只能在下面新增 */
  protect: boolean;
}

export interface Board {
  nodes: BoardNode[];
  edges: BoardEdge[];
  groups: BoardGroup[];
  chat: ChatEntry[];
}

export interface Task {
  id: string;
  title: string;
  instructions: string;
  contextNodeIds: string[];
  status: "running" | "done" | "error" | "aborted";
  log: string;
  activity: Activity[];
  resultNodeId?: string;
  /** 完成时的最终回答 */
  summary?: string;
  createdAt: number;
}

export interface QueueState {
  steering: string[];
  followUp: string[];
}

export interface BoardMeta {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  nodeCount: number;
  /** 所在空间 */
  space: string;
  /** overview：空间的方向白板，AI 定期从空间里所有白板整理出整体的思考方向 */
  kind?: "overview";
  /** 方向白板里链接到这块白板的方向（根节点），status 是它的状态标签 */
  directions?: { id: string; title: string; status?: string }[];
}

/** 空间：一组白板（例如某项工作），各自有一块方向白板 */
export interface SpaceMeta {
  id: string;
  name: string;
  /** 这个空间是做什么的：给整理方向的 AI 一个参照，判断什么是主线 */
  description?: string;
  createdAt: number;
  /** 方向白板的 id */
  overview: string;
  /** 上次整理完成的时间 */
  organizedAt?: number;
  /** 上次整理的总结：方向上有什么变化 */
  organizedNote?: string;
  /** 上次整理前方向白板的版本，用来对比这次改了什么 */
  organizedFrom?: string;
  /** 正在整理 */
  organizing?: boolean;
}

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high";

export interface ModelInfo {
  /** provider/id */
  key: string;
  provider: string;
  name: string;
  reasoning: boolean;
}

/** 参考资料：上传的文件，或本地目录（例如代码库） */
export interface Source {
  id: string;
  kind: "file" | "dir";
  name: string;
  /** 文件：存储路径；目录：绝对路径 */
  path: string;
  size: number;
  /** PDF 页数 / 目录文件数 */
  pages?: number;
  files?: number;
  status: "processing" | "ready" | "error";
  error?: string;
  /** 目录是上传的（存在白板目录里），而不是引用的本地目录 */
  uploaded?: boolean;
  /** 允许 AI 在这个目录里执行 shell 命令（查看用途） */
  allowBash?: boolean;
  addedAt: number;
}

/** 白板上的一个对话（可以新开对话、回到历史对话） */
export interface ConversationMeta {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  /** 用户消息条数 */
  count: number;
}

/** 技能：一套固定的工作流程，用 /skill:name 指定或由 AI 通过 use_skill 读取 */
export interface SkillInfo {
  name: string;
  description: string;
}

/** 命令：用户输入 /name 触发的一段提示词，只在执行时进上下文 */
export interface CommandInfo {
  name: string;
  description: string;
  /** 命令后面可以写什么（输入框里的提示） */
  argumentHint?: string;
  /** overview：只能在方向白板上用 */
  boards?: "overview";
}

/** 命令面板里的一个命令 */
export interface CommandDetail extends CommandInfo {
  body: string;
  /** 用到的组件模板 */
  widgets: string[];
  source: "builtin" | "custom";
  overrides: boolean;
  enabled: boolean;
  file: string;
  /** 执行时注入的字数 */
  onUse: number;
}

export interface VersionMeta {
  id: string;
  parentId: string | null;
  label: string;
  at: number;
  nodeCount: number;
}

export type NodePatch = Partial<
  Pick<BoardNode, "title" | "summary" | "md" | "x" | "y" | "pinned" | "open" | "fold" | "parentId" | "tags" | "col" | "ordered" | "seq" | "locked" | "due">
> & {
  /** auto：清除设置，跟随父级 */
  side?: NodeSide | "auto";
};

// ---------- 服务端 → 客户端 ----------
export type ServerMsg =
  | { type: "snapshot"; board: Board; tasks: Task[]; queue: QueueState; busy: boolean }
  | { type: "board:replace"; board: Board }
  | { type: "versions"; versions: VersionMeta[]; head: string | null }
  | { type: "conversations"; conversations: ConversationMeta[]; current: string | null }
  | { type: "node:upsert"; node: BoardNode; animate?: "create" }
  | { type: "node:edit"; id: string; field: EditField; before: string; after: string; by: string }
  | { type: "node:delete"; id: string }
  | { type: "edge:add"; edge: BoardEdge }
  | { type: "edge:delete"; id: string }
  | { type: "group:upsert"; group: BoardGroup }
  | { type: "group:delete"; id: string }
  | { type: "chat:upsert"; entry: ChatEntry }
  | { type: "chat:delta"; id: string; delta: string; field?: "text" | "thinking" }
  /** 切换对话：整体替换对话记录 */
  | { type: "chat:replace"; chat: ChatEntry[] }
  | { type: "boards"; boards: BoardMeta[]; spaces: SpaceMeta[]; current: string }
  | { type: "sources"; sources: Source[] }
  | { type: "version:board"; id: string; board: Board }
  /** 一个节点的修改记录（只发给请求的连接），新的在前 */
  | { type: "changes"; id: string; changes: Change[] }
  /** widget:write 的结果（只发给发起的连接）；创建节点时 result 是新节点 id */
  | { type: "widget:reply"; req: string; ok: boolean; result?: string; error?: string }
  | { type: "recentDirs"; dirs: { path: string; name: string; lastUsed: number }[] }
  | { type: "skills"; skills: SkillInfo[] }
  | { type: "commands"; commands: CommandInfo[] }
  | { type: "models"; models: ModelInfo[]; current: string | null; thinking: ThinkingLevel }
  | { type: "queue"; queue: QueueState }
  | { type: "busy"; busy: boolean }
  /** 可撤销 / 可重做的步数 */
  | { type: "history"; undo: number; redo: number }
  | { type: "task:upsert"; task: Task }
  | { type: "task:delta"; id: string; delta: string }
  | { type: "error"; message: string };

// ---------- 客户端 → 服务端 ----------
export type ClientMsg =
  /** view：用户当前所在的子白板（null 为主白板） */
  /** bounds：这条消息允许 AI 改动的范围，省略为不限 */
  | { type: "chat"; text: string; mode: "queue" | "steer"; contextNodeIds: string[]; view?: string | null; bounds?: AiBounds }
  | { type: "abort" }
  | { type: "queue:clear" }
  /** 回答 ask_user 的提问（id 是工具调用 id）；answers 为 null 表示跳过 */
  | { type: "ask:answer"; id: string; answers: AskAnswer[] | null }
  /** 新开一个对话（白板内容不变，AI 从空上下文开始） */
  | { type: "chat:new" }
  | { type: "chat:open"; id: string }
  | { type: "chat:delete"; id: string }
  | { type: "node:update"; id: string; patch: NodePatch }
  /** scope：新主题所在的子白板（有 groupId 时跟随分组） */
  | { type: "node:create"; id: string; parentId: string | null; x?: number; y?: number; groupId?: string; scope?: string | null }
  | { type: "node:delete"; id: string }
  /** 按给定顺序重排有序节点的子节点 */
  | { type: "children:reorder"; id: string; ids: string[] }
  | { type: "node:revert"; id: string }
  | { type: "edge:add"; source: string; target: string }
  | { type: "edge:update"; id: string; patch: EdgePatch }
  | { type: "edge:reverse"; id: string }
  | { type: "edge:delete"; id: string }
  /** 把节点打包成新分组；x/y 给出时分组固定在那里 */
  | { type: "group:create"; id: string; title: string; nodeIds: string[]; x?: number; y?: number; scope?: string | null }
  | { type: "group:update"; id: string; patch: GroupPatch }
  /** withContent：连里面的卡片一起删除；否则解散（卡片变成未分组的主题） */
  | { type: "group:delete"; id: string; withContent: boolean }
  /** 把节点（连同子树）移到某个分组（null 为不分组）；非主题会从原树上断开 */
  | { type: "node:toGroup"; id: string; groupId: string | null; x?: number; y?: number }
  /** 新建子白板：入口卡片放在这些节点原来的位置，节点（连同子树）成为里面的主题 */
  | { type: "subboard:create"; id: string; title: string; nodeIds: string[] }
  /** 把节点转为子白板：它的子节点成为里面的主题 */
  | { type: "subboard:convert"; id: string }
  /** 解散子白板：里面未分组的主题挂回入口卡片下，分组移到上一层 */
  | { type: "subboard:dissolve"; id: string }
  /** 把节点（连同子树）作为主题移到某个子白板（null 为主白板）；非主题会从原树上断开 */
  | { type: "node:toScope"; id: string; scope: string | null }
  | { type: "task:create"; instructions: string; contextNodeIds: string[] }
  | { type: "task:steer"; id: string; text: string }
  | { type: "task:abort"; id: string }
  | {
      type: "board:import";
      /** replace：替换整个白板；merge：合并进来（挂到 parentId 下或作为新主题） */
      mode: "replace" | "merge";
      name: string;
      parentId?: string | null;
      nodes: (Pick<BoardNode, "id" | "title" | "summary" | "md" | "parentId" | "kind" | "tags" | "side"> &
        Partial<Pick<BoardNode, "subboard" | "scope" | "widget" | "due">>)[];
      edges: Pick<BoardEdge, "source" | "target" | "dir" | "label" | "reverseLabel">[];
    }
  | { type: "version:checkout"; id: string }
  | { type: "version:save"; label?: string }
  /** 取某个版本的白板快照（用于对比），只回给请求方 */
  | { type: "version:get"; id: string }
  /** 查看一个节点的修改记录 */
  | { type: "changes:get"; id: string }
  /** 把对比中发现被删除的节点恢复回来 */
  | { type: "node:restore"; node: BoardNode }
  | { type: "undo" }
  | { type: "redo" }
  | { type: "boards:switch"; id: string }
  | { type: "boards:create"; name: string }
  | { type: "boards:rename"; id: string; name: string }
  | { type: "boards:delete"; id: string }
  | { type: "boards:move"; id: string; space: string }
  | { type: "spaces:switch"; id: string }
  | { type: "spaces:create"; name: string }
  | { type: "spaces:rename"; id: string; name: string }
  | { type: "spaces:describe"; id: string; description: string }
  /** 只能删除没有白板的空间（方向白板随空间一起删除） */
  | { type: "spaces:delete"; id: string }
  /** 立即整理空间的方向白板 */
  | { type: "overview:organize"; space: string }
  /** 把当前白板上的一个节点加到方向白板，作为萌芽 */
  | { type: "overview:seed"; id: string }
  | { type: "sources:addDir"; path: string }
  | { type: "sources:remove"; id: string }
  | { type: "sources:bash"; id: string; allow: boolean }
  | { type: "recentDirs:forget"; path: string }
  /** 组件节点在前端运行后的结果（hash 对应运行的那版代码） */
  | { type: "widget:status"; id: string; hash: string; error: string | null }
  /** 用户手动插入模板组件；结果（新节点 id）只回给发起的连接（widget:reply） */
  | {
      type: "widget:insert";
      req: string;
      template: string;
      props?: Record<string, unknown>;
      parentId: string | null;
      x?: number;
      y?: number;
      scope?: string | null;
    }
  /** 模板组件转为自定义组件：代码复制进 md，之后可以修改，但不再有模板的权限 */
  | { type: "widget:eject"; id: string }
  /** 模板组件修改自己的子树；结果只回给发起的连接（widget:reply） */
  | { type: "widget:write"; id: string; req: string; write: WidgetWrite }
  /** 组件运行时写入的状态 / 描述（只传变了的那项） */
  | { type: "widget:state"; id: string; state?: Record<string, unknown>; digest?: string }
  /** 启用 / 禁用技能（全局） */
  | { type: "skills:toggle"; name: string; enabled: boolean }
  | { type: "commands:toggle"; name: string; enabled: boolean }
  | { type: "model:set"; key: string }
  | { type: "thinking:set"; level: ThinkingLevel };
