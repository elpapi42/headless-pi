import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Runtime } from "../dist/daemon/harness.js";
import { commentedType, inlineType } from "../dist/daemon/builtins/schema-type.js";
import { toolList } from "../dist/daemon/builtins/tool-list.js";

test("JSON Schema renders as a TypeScript type, in the schema's property order", () => {
  const cases = [
    [{ type: "string" }, "string"],
    [{ type: "integer" }, "number"],
    [{ type: "number" }, "number"],
    [{ type: "boolean" }, "boolean"],
    [{ type: "null" }, "null"],
    [{ type: "array", items: { type: "string" } }, "Array<string>"],
    [{ type: "array" }, "Array<unknown>"],
    [{ type: "object", additionalProperties: { type: "number" } }, "Record<string, number>"],
    [{ type: "object" }, "Record<string, unknown>"],
    [{ type: "object", additionalProperties: false }, "{}"],
    [{ enum: ["a", "b", 1] }, '"a" | "b" | 1'],
    [{ const: "image" }, '"image"'],
    [{ anyOf: [{ type: "string" }, { type: "null" }] }, "string | null"],
    [{ oneOf: [{ type: "number" }, { type: "number" }] }, "number"],
    [{ type: ["string", "null"] }, "string | null"],
    [{ $ref: "#/$defs/x" }, "unknown"],
    [{ allOf: [] }, "unknown"],
    [{ type: "object", properties: { z: { type: "string" }, "a-b": { type: "number" } }, required: ["z"] }, '{ z: string; "a-b"?: number }'],
  ];
  for (const [schema, expected] of cases) {
    assert.equal(inlineType(schema), expected, JSON.stringify(schema));
    assert.equal(commentedType(schema), expected, JSON.stringify(schema));
  }
  const described = {
    type: "object", required: ["b"],
    properties: {
      b: { type: "string", description: "First line\nsecond line" },
      a: { type: "array", items: { type: "object", properties: { x: { type: "number", description: "X" } } } },
      c: { type: "object", properties: { y: { type: "boolean" } } },
    },
  };
  assert.equal(inlineType(described), "{ b: string; a?: Array<{ x?: number }>; c?: { y?: boolean } }");
  assert.equal(commentedType(described), [
    "{",
    "  // First line",
    "  // second line",
    "  b: string;",
    "  a?: Array<{",
    "    // X",
    "    x?: number;",
    "  }>;",
    "  c?: { y?: boolean };",
    "}",
  ].join("\n"));
});

const tool = (name, callers, output) => ({
  name, description: `${name} does it.`, callers,
  parameters: { type: "object", properties: { path: { type: "string", description: "The path" } }, required: ["path"] },
  ...(output ? { structuredOutputSchema: output } : {}),
  execute: async () => ({}),
});

test("toolList lists model calls, then declares program calls, each by the tool's callers", () => {
  const both = tool("both", undefined, { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] });
  const model = tool("model", ["model"]);
  const programs = tool("programs", ["tools"]);
  assert.equal(toolList([both, model, programs]), [
    "- both({ path: string }): both does it.",
    "- model({ path: string }): model does it.",
    "",
    "```ts",
    "// both does it.",
    "tools.both(args: {",
    "  // The path",
    "  path: string;",
    "}): Promise<{ ok: boolean }>",
    "",
    "// programs does it.",
    "tools.programs(args: {",
    "  // The path",
    "  path: string;",
    "}): Promise<string>",
    "```",
  ].join("\n"));
  assert.equal(toolList([model]), "- model({ path: string }): model does it.");
  assert.match(toolList([programs]), /^```ts\n\/\/ programs does it\./);
  assert.equal(toolList([]), undefined);
});

async function sections(t, config, skills = true) {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-tool-text-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".hpi", "skills", "pdf"), { recursive: true });
  if (skills) await writeFile(join(cwd, ".hpi", "skills", "pdf", "SKILL.md"), "---\ndescription: Read, fill, merge and split PDF files.\n---\n");
  if (config) await writeFile(join(cwd, ".hpi", "config.json"), JSON.stringify(config));
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const spec = { cwd, desired: "running" };
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models);
  t.after(() => runtime.close());
  const created = await runtime.create(spec, { model: "faux/faux-1" });
  const agent = await (await runtime.conversation(created.id)).agent(context);
  const text = async (key) => {
    const found = agent.sections.find((section) => section.key === key);
    return found && { tag: found.tag, text: await found.render({}, context) };
  };
  return { skills: await text("skills"), coding: await text("coding-tools") };
}

const LOAD = "Load a skill with `tools.skill({ name })` before you follow it.";

const SKILL_TEXT = [
  LOAD,
  "",
  "- pdf: Read, fill, merge and split PDF files.",
  "",
  "- skill({ name: string }): Load a skill by name. Returns the skill's folder and its SKILL.md.",
  "",
  "```ts",
  "// Load a skill by name. Returns the skill's folder and its SKILL.md.",
  "tools.skill(args: {",
  "  // The skill's name, as listed.",
  "  name: string;",
  "}): Promise<{ folder?: string; content?: string; error?: string }>",
  "```",
].join("\n");

test("by default neither section declares tools: scripts read declarations with api()", async (t) => {
  const { skills, coding } = await sections(t);
  assert.deepEqual(skills, { tag: undefined, text: `${LOAD}\n\n- pdf: Read, fill, merge and split PDF files.` });
  assert.equal(coding, undefined);
});

const DESCRIBE = { skills: { describeTools: true }, "coding-tools": { describeTools: true } };

test("describeTools: skills and coding-tools describe their tools in their own tagged sections", async (t) => {
  const { skills, coding } = await sections(t, DESCRIBE);
  assert.deepEqual(skills, { tag: undefined, text: SKILL_TEXT });
  assert.equal(coding.tag, undefined);
  const [list, block] = coding.text.split("\n\n```ts\n");
  assert.deepEqual(list.split("\n").map((line) => line.slice(0, line.indexOf("("))), ["- read", "- write", "- edit", "- bash"]);
  assert.ok(list.startsWith("- read({ path: string; offset?: number; limit?: number }): Read the contents of a file."));
  assert.ok(list.includes("Scripts receive the whole file, up to 1 MB.\n- write({ path: string; content: string }): Write content"));
  assert.ok(list.includes("- edit({ path: string; edits: Array<{ oldText: string; newText: string }> }): Edit a single file"));
  assert.ok(block.endsWith("\n```"));
  assert.ok(block.includes('}): Promise<string | { type: "image"; data: string; mimeType: string }>\n\n// Write content to a file.'));
  assert.ok(block.includes("tools.bash(args: {\n  // Bash command to execute\n  command: string;"));
  assert.ok(block.includes("}): Promise<{\n  // Combined stdout and stderr: the retained tail, as the model sees it\n  output: string;"));
});

test("callers and describeTools decide what the sections say", async (t) => {
  let { skills, coding } = await sections(t, {
    skills: { callers: ["tools"], describeTools: true },
    "coding-tools": { callers: ["model"], maxScriptRead: 2097152, describeTools: true },
  });
  assert.ok(skills.text.startsWith(`${LOAD}\n\n- pdf: Read, fill, merge and split PDF files.\n\n\`\`\`ts\n`));
  assert.ok(!skills.text.includes("- skill("));
  assert.ok(!coding.text.includes("```"));
  assert.ok(coding.text.includes("Scripts receive the whole file, up to 2 MB."));

  ({ skills, coding } = await sections(t, { skills: { callers: ["model"] }, "coding-tools": { describeTools: false } }));
  assert.deepEqual(skills, { tag: undefined, text: "Load a skill with the `skill` tool before you follow it.\n\n- pdf: Read, fill, merge and split PDF files." });
  assert.equal(coding, undefined);

  ({ skills, coding } = await sections(t, { "coding-tools": { describeTools: true } }, false));
  assert.equal(skills, undefined);
  assert.ok(coding.text.startsWith("- read("));

  for (const config of [{ skills: { describeTools: "no" } }, { "coding-tools": { describeTools: 0 } }])
    await assert.rejects(sections(t, config), (error) => error.code === "invalid_config" && error.message.includes(".describeTools must be true or false"));
});
