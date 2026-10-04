// 命令：用户输入 /名字 触发的一段提示词（Markdown + frontmatter）。和技能不同，命令只在用户执行时才进上下文，平时不占位置
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { DATA_DIR, ROOT } from "./paths.ts";
import { saveSettings, settings } from "./settings.ts";
import { allTemplates, findTemplate } from "./skills.ts";
import type { CommandDetail, CommandInfo } from "./types.ts";
import { templateBrief } from "./widgetTemplates.ts";

/** 内置命令；用户自己的命令放在 <数据目录>/commands/<名字>.md，同名时覆盖内置 */
const BUILTIN = resolve(ROOT, "server/commands");
export const CUSTOM_COMMANDS = resolve(DATA_DIR, "commands");
const DIRS = [BUILTIN, CUSTOM_COMMANDS];

export interface LoadedCommand extends CommandInfo {
  body: string;
  /** 命令要用到的组件模板（技能名/模板名），执行时把它们的说明一起注入 */
  widgets: string[];
  file: string;
  source: "builtin" | "custom";
  overrides: boolean;
  enabled: boolean;
}

const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v.trim() ? v.split(/[,，\s]+/).filter(Boolean) : []);

/** 每次都重新读取，改了文件不用重启。包括禁用的 */
export function loadCommands(): LoadedCommand[] {
  const byName = new Map<string, LoadedCommand>();
  const disabled = new Set(settings.disabledCommands);
  for (const dir of DIRS) {
    if (!existsSync(dir)) continue;
    const source = dir === BUILTIN ? "builtin" : "custom";
    for (const f of readdirSync(dir).sort()) {
      const name = f.replace(/\.md$/, "");
      if (name === f || !/^[\w-]+$/.test(name) || name === "skill") continue;
      try {
        const file = join(dir, f);
        const { frontmatter: fm, body } = parseFrontmatter(readFileSync(file, "utf8"));
        byName.set(name, {
          name,
          description: String(fm.description ?? ""),
          ...(fm["argument-hint"] ? { argumentHint: String(fm["argument-hint"]) } : {}),
          ...(fm.boards === "overview" ? { boards: "overview" as const } : {}),
          body: body.trim(),
          widgets: list(fm.widgets),
          file,
          source,
          overrides: source === "custom" && byName.has(name),
          enabled: !disabled.has(name),
        });
      } catch {
        // 读不了就跳过
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const listCommands = (): CommandInfo[] =>
  loadCommands()
    .filter((c) => c.enabled)
    .map(({ name, description, argumentHint, boards }) => ({ name, description, ...(argumentHint ? { argumentHint } : {}), ...(boards ? { boards } : {}) }));

export function setCommandEnabled(name: string, enabled: boolean) {
  const rest = settings.disabledCommands.filter((n) => n !== name);
  saveSettings({ disabledCommands: enabled ? rest : [...rest, name] });
}

/** 解析输入开头的 /name 命令（/skill:xxx 不算）；不存在的命令返回 null，当作普通消息发出 */
export function parseCommand(text: string): { command: LoadedCommand; args: string } | { disabled: string } | null {
  const m = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const command = loadCommands().find((c) => c.name === m[1]);
  if (!command) return null;
  if (!command.enabled) return { disabled: command.name };
  return { command, args: (m[2] ?? "").trim() };
}

/** 命令引用的模板：可用的给出说明，技能被禁用或不存在的说明原因 */
function widgetsBlock(c: LoadedCommand) {
  if (!c.widgets.length) return "";
  const usable = allTemplates();
  const lines = c.widgets.map((ref) => {
    const t = usable.find((x) => x.ref === ref);
    if (t) return templateBrief(t);
    return `- ${ref}：${findTemplate(ref) ? "所属技能已被用户禁用，不能插入" : "不存在"}；改用普通节点完成`;
  });
  return `\n\n<widget-templates>\n这个命令用到的组件，用 canvas_insert_widget 插入（传 template 和 props，不需要写代码，也看不到代码）：\n${lines.join("\n")}\n</widget-templates>`;
}

/** 执行命令时注入的一段提示词；正文里的 $ARGUMENTS 换成用户在命令后面写的内容 */
export function commandBlock(c: LoadedCommand, args: string) {
  const body = c.body.includes("$ARGUMENTS") ? c.body.replaceAll("$ARGUMENTS", args || "（无）") : c.body;
  return `<command name="${c.name}">\n${body}${widgetsBlock(c)}\n</command>`;
}

/** 命令面板用的完整信息 */
export function commandDetails(): CommandDetail[] {
  return loadCommands().map((c) => ({
    name: c.name,
    description: c.description,
    ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}),
    ...(c.boards ? { boards: c.boards } : {}),
    body: c.body,
    widgets: c.widgets,
    source: c.source,
    overrides: c.overrides,
    enabled: c.enabled,
    file: c.file,
    onUse: commandBlock(c, "").length,
  }));
}
