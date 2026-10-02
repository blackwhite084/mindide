import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadSkillsFromDir, stripFrontmatter } from "@earendil-works/pi-coding-agent";
import { DATA_DIR, ROOT } from "./paths.ts";
import type { BoardNode, SkillInfo } from "./types.ts";
import { readTemplates, resolveProps, templateBrief, type WidgetTemplate } from "./widgetTemplates.ts";

/** 内置技能；用户自己的技能放在 <数据目录>/skills，同名时覆盖内置 */
const DIRS = [resolve(ROOT, "server/skills"), resolve(DATA_DIR, "skills")];

export interface LoadedSkill extends SkillInfo {
  body: string;
  /** 技能所在目录（组件模板在它的 widgets/ 下） */
  dir: string;
}

/** 每次都重新读取，改了 SKILL.md 不用重启 */
export function loadSkills(): LoadedSkill[] {
  const byName = new Map<string, LoadedSkill>();
  for (const dir of DIRS) {
    if (!existsSync(dir)) continue;
    for (const s of loadSkillsFromDir({ dir, source: "mindide" }).skills) {
      try {
        byName.set(s.name, {
          name: s.name,
          description: s.description,
          body: stripFrontmatter(readFileSync(s.filePath, "utf8")).trim(),
          dir: dirname(s.filePath),
        });
      } catch {
        // 读不了就跳过
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const listSkills = (): SkillInfo[] => loadSkills().map(({ name, description }) => ({ name, description }));

export const findSkill = (name: string) => loadSkills().find((s) => s.name === name);

export const skillTemplates = (s: LoadedSkill) => readTemplates(s.name, s.dir);

export const allTemplates = (): WidgetTemplate[] => loadSkills().flatMap(skillTemplates);

/** ref 形如 技能名/模板名 */
export function findTemplate(ref: string): WidgetTemplate | undefined {
  const [skill, name] = ref.split("/");
  const s = findSkill(skill);
  return s && skillTemplates(s).find((t) => t.ref === `${skill}/${name}`);
}

/** 找到模板并校验参数；不合法时抛出说明（模板不存在时附上可用的模板，方便模型改正） */
export function resolveTemplate(ref: string, props?: Record<string, unknown>) {
  const t = findTemplate(ref);
  if (!t) throw new Error(`没有组件模板 ${ref}。可用：\n${allTemplates().map(templateBrief).join("\n") || "（无）"}`);
  const r = resolveProps(t, props);
  if ("error" in r) throw new Error(r.error);
  return { template: t, props: r.props };
}

/** 组件节点实际运行的代码：模板组件取模板（找不到为空），否则是节点自己的 md */
export const widgetCode = (n: BoardNode) => (n.widget?.ref ? (findTemplate(n.widget.ref)?.code ?? "") : n.md);

/** 技能正文，作为一段提示词注入；带了组件模板的附上模板清单（只有说明和参数，不含代码） */
export function skillBlock(s: LoadedSkill) {
  const templates = skillTemplates(s);
  const widgets = templates.length
    ? `\n\n<widget-templates>\n这个技能自带的组件，用 canvas_insert_widget 插入（传 template 和 props，不需要写代码，也看不到代码）：\n${templates.map(templateBrief).join("\n")}\n</widget-templates>`
    : "";
  return `<skill name="${s.name}">\n${s.body}${widgets}\n</skill>`;
}

/** 放进 system prompt 的技能清单 */
export function skillsPrompt(): string {
  const skills = loadSkills();
  if (!skills.length) return "";
  return (
    "\n\n可用技能（一套固定的工作流程）：\n" +
    skills
      .map((s) => {
        const refs = skillTemplates(s).map((t) => t.ref);
        return `- ${s.name}：${s.description}${refs.length ? `（自带组件：${refs.join("、")}）` : ""}`;
      })
      .join("\n") +
    "\n用户消息里出现 <skill> 段落时，说明用户指定了这个技能，严格按它的流程工作。" +
    "用户没有指定、但需求明显符合某个技能时，先调用 use_skill 读取它再动手。"
  );
}

/** 解析输入开头的 /skill:name 命令 */
export function parseSkillCommand(text: string): { name: string; args: string } | null {
  const m = /^\/skill:([\w-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1], args: (m[2] ?? "").trim() } : null;
}
