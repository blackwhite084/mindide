// 工具的活动描述：对话里「AI 正在做什么」那一行由工具自己声明，新增工具时不用改 agents.ts
import { defineTool as definePiTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import type { Activity } from "./types.ts";

/** 描述一次工具调用；args 在流式生成时可能还不完整。name(id) 返回「标题」，节点不存在时为空 */
export type Describe<A = any> = (args: Partial<A>, name: (nodeId?: string) => string) => Pick<Activity, "label" | "nodeId" | "ask">;

const DESCRIBE = Symbol("describe");

/** pi 的 defineTool，多一个可选的 activity：对话里怎么描述这次调用；不写时显示工具名 */
export function defineTool<P extends TSchema, D = unknown>(def: ToolDefinition<P, D> & { activity?: Describe<Static<P>> }) {
  const { activity, ...tool } = def;
  return Object.assign(definePiTool(tool as ToolDefinition<P, D>), { [DESCRIBE]: activity });
}

/** 取出工具的活动描述 */
export function describerOf(tool: object): Describe | undefined {
  return (tool as { [DESCRIBE]?: Describe })[DESCRIBE];
}
