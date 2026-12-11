import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { parseDocument } from "yaml";
import { withCallers } from "./callers.js";
import type { BuiltinExtension } from "./index.js";
import { toolList } from "./tool-list.js";

export interface Skill {
  readonly name: string;
  readonly description: string;
  /** The skill's SKILL.md. */
  readonly file: string;
}

/** Reports a skill that was skipped. */
export type Warn = (file: string, message: string) => void;

const warnInLog: Warn = (file, message) =>
  process.stderr.write(
    JSON.stringify({ warning: { extension: "skills", file, message } }) + "\n",
  );

/**
 * The skills under `directory`: every folder with a SKILL.md, found recursively through symlinks, skipping `.git` and
 * `node_modules`. A skill whose frontmatter is missing or invalid, that has no description, or whose name is taken is
 * skipped with a warning. Sorted by name.
 */
export async function findSkills(directory: string, warn: Warn = warnInLog): Promise<Skill[]> {
  const skills = new Map<string, Skill>();
  const visited = new Set<string>();
  async function visit(folder: string): Promise<void> {
    let canonical: string;
    let entries;
    try {
      canonical = await realpath(folder);
      entries = await readdir(folder, { withFileTypes: true });
    } catch (error) {
      if (folder !== directory) warn(folder, `Cannot read folder: ${String(error)}`);
      return;
    }
    if (visited.has(canonical)) return;
    visited.add(canonical);
    if (entries.some((entry) => entry.name === "SKILL.md")) {
      const skill = await read(join(folder, "SKILL.md"), warn);
      if (!skill) return;
      const taken = skills.get(skill.name);
      if (taken) return warn(skill.file, `The name "${skill.name}" is already used by ${taken.file}`);
      skills.set(skill.name, skill);
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const path = join(folder, entry.name);
      let isFolder = entry.isDirectory();
      if (entry.isSymbolicLink()) isFolder = await stat(path).then((info) => info.isDirectory(), () => false);
      if (isFolder) await visit(path);
    }
  }
  await visit(directory);
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function read(file: string, warn: Warn): Promise<Skill | undefined> {
  let source: string;
  try {
    source = await readFile(file, "utf8");
  } catch (error) {
    warn(file, `Cannot read file: ${String(error)}`);
    return;
  }
  const header = source.replace(/^﻿/, "").match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!header) return void warn(file, "No YAML frontmatter between --- lines");
  let value: unknown;
  try {
    const document = parseDocument(header[1]!, { prettyErrors: false });
    if (document.errors[0]) throw document.errors[0];
    value = document.toJS();
  } catch (error) {
    return void warn(file, `Invalid YAML frontmatter: ${(error as Error).message}`);
  }
  const fields = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const description = typeof fields.description === "string" ? oneLine(fields.description) : "";
  if (!description) return void warn(file, "No description in the frontmatter");
  const name = typeof fields.name === "string" && oneLine(fields.name) ? oneLine(fields.name) : basename(dirname(file));
  return { name, description, file };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The skills section: one `- name: description` line per skill. */
export function skillList(skills: readonly Skill[]): string | undefined {
  return skills.length ? skills.map((skill) => `- ${skill.name}: ${skill.description}`).join("\n") : undefined;
}

/**
 * The workspace's skills in `.hpi/skills/`, found when the harness starts, as the tagged `skills` section, with the
 * `skill` tool that loads one. Without skills it adds neither. Settings: `callers` sets who may call `skill`;
 * `describeTools: true` (default false) adds its declaration after the list, which scripts otherwise read with `api()`.
 */
export const skills: BuiltinExtension = {
  name: "skills",
  async create(workspace, config) {
    const callers = config.callers("callers");
    const describeTools = config.boolean("describeTools") ?? false;
    const found = await findSkills(join(workspace, ".hpi", "skills"));
    if (!found.length) return defineExtension({ name: "skills" });
    const byName = new Map(found.map((skill) => [skill.name, skill]));
    const list = skillList(found);
    const skill = defineTool({
      name: "skill",
      description: "Load a skill by name. Returns the skill's folder and its SKILL.md.",
      parameters: obj({ name: str({ description: "The skill's name, as listed." }) }),
      structuredOutputSchema: obj({ folder: opt(str()), content: opt(str()), error: opt(str()) }),
      replay: "safe",
      async execute(args) {
        const found = byName.get(args.name);
        const refuse = (error: string) => ({
          output: [{ type: "text" as const, text: error }],
          structuredOutput: { error },
          isError: true,
        });
        if (!found) return refuse(`No skill named "${args.name}". Skills: ${[...byName.keys()].join(", ")}.`);
        const folder = dirname(found.file);
        let content: string;
        try {
          content = await readFile(found.file, "utf8");
        } catch (error) {
          return refuse(`Cannot read ${found.file}: ${String(error)}`);
        }
        return {
          output: [{ type: "text" as const, text: `Skill folder: ${folder}\n\n${content}` }],
          structuredOutput: { folder, content },
        };
      },
    });
    const tools = withCallers([skill], callers);
    const load = !callers || callers.includes("tools") ? "`tools.skill({ name })`" : "the `skill` tool";
    const text = [`Load a skill with ${load} before you follow it.\n\n${list}`, describeTools ? toolList(tools) : undefined]
      .filter(Boolean)
      .join("\n\n");
    return defineExtension({ name: "skills", tools, sections: [section("skills", () => text)] });
  },
};
