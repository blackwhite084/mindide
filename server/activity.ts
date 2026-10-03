// 工具的活动描述：对话里「AI 正在做什么」那一行由工具自己声明，新增工具时不用改 agents.ts
import { defineTool as definePiTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import type { Activity } from "./types.ts";

/** 描述一次工具调用；args 在流式生成时可能还不完整。name(id) 返回「标题」，节点不存在时为空 */
export type Describe<A = any> = (args: Partial<A>, name: (nodeId?: string) => string) => Pick<Activity, "label" | "nodeId" | "ask">;

const DESCRIBE = Symbol("describe");

/** 工具参数的类型：取 pi 自己的推导（pi 带着一份自己的 typebox，直接用 Static 会对不上） */
export type ToolArgs<P extends TSchema> = Parameters<ToolDefinition<P>["execute"]>[1];

export type ToolDef<P extends TSchema, D = unknown> = ToolDefinition<P, D> & { activity?: Describe<ToolArgs<P>> };

/** pi 的 defineTool，多一个可选的 activity：对话里怎么描述这次调用；不写时显示工具名 */
export function defineTool<P extends TSchema, D = unknown>(def: ToolDef<P, D>) {
  const { activity, ...tool } = def;
  return Object.assign(definePiTool(tool as ToolDefinition<P, D>), { [DESCRIBE]: activity });
}

/** 取出工具的活动描述 */
export function describerOf(tool: object): Describe | undefined {
  return (tool as { [DESCRIBE]?: Describe })[DESCRIBE];
}
