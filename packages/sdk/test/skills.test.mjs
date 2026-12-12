import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Runtime } from "../dist/daemon/harness.js";
import { findSkills, skillList } from "../dist/daemon/builtins/skills.js";

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-skills-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const root = join(cwd, ".hpi", "skills");
  const write = async (path, source) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
    return file;
  };
  return { cwd, root, write };
}

const skill = (fields, body = "BODY") => `---\n${fields}\n---\n${body}\n`;

async function find(root) {
  const warnings = [];
  const skills = await findSkills(root, (file, message) => warnings.push({ file, message }));
  return { skills, warnings };
}

test("skills are found recursively, through symlinks, skipping .git and node_modules, and sorted by name", async (t) => {
  const w = await workspace(t);
  assert.deepEqual(await find(w.root), { skills: [], warnings: [] });
  const pdf = await w.write("pdf/SKILL.md", skill("name: pdf\ndescription: Read, fill, merge and split PDF files."));
  const notes = await w.write("team/writing/release-notes/SKILL.md", skill(
    "description: >\n  Write release notes from the merged\n  pull requests since the last tag.",
  ));
  await w.write("pdf/nested/SKILL.md", skill("name: nested\ndescription: Inside another skill, so not a skill."));
  await w.write(".git/hooks/SKILL.md", skill("name: git\ndescription: Skipped."));
  await w.write("node_modules/pkg/SKILL.md", skill("name: pkg\ndescription: Skipped."));
  const outside = join(w.cwd, "elsewhere", "on-call");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "SKILL.md"), skill("name: on-call\ndescription: |\n  Monitor alerts.\n  Use it when an alert arrives."));
  await symlink(join(w.cwd, "elsewhere"), join(w.root, "linked"));
  await symlink(w.root, join(w.root, "team", "loop"));
  const { skills, warnings } = await find(w.root);
  assert.deepEqual(warnings, []);
  assert.deepEqual(skills.map((s) => s.name), ["on-call", "pdf", "release-notes"]);
  assert.equal(skills[1].file, pdf);
  assert.equal(skills[2].file, notes);
  assert.equal(skillList(skills), [
    "- on-call: Monitor alerts. Use it when an alert arrives.",
    "- pdf: Read, fill, merge and split PDF files.",
    "- release-notes: Write release notes from the merged pull requests since the last tag.",
  ].join("\n"));
  assert.equal(skillList([]), undefined);
});

test("invalid skills and taken names are skipped with a warning, never an error", async (t) => {
  const w = await workspace(t);
  await w.write("a-good/SKILL.md", skill("name: good\ndescription: Kept."));
  const none = await w.write("b-none/SKILL.md", "no frontmatter\n");
  const yaml = await w.write("c-yaml/SKILL.md", skill("name: [unclosed\ndescription: x"));
  const empty = await w.write("d-empty/SKILL.md", skill("name: empty\ndescription: '   '"));
  const list = await w.write("e-list/SKILL.md", skill("- just\n- a list"));
  const taken = await w.write("f-taken/SKILL.md", skill("name: good\ndescription: Same name."));
  await mkdir(join(w.root, "g-unreadable", "SKILL.md"), { recursive: true });
  const { skills, warnings } = await find(w.root);
  assert.deepEqual(skills.map((s) => s.name), ["good"]);
  assert.deepEqual(warnings.map((warning) => warning.file), [none, yaml, empty, list, taken, join(w.root, "g-unreadable", "SKILL.md")]);
  for (const warning of warnings) assert.ok(warning.message.length > 0);
  assert.match(warnings[4].message, /already used by .*a-good/);
});

async function open(t, cwd) {
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const spec = { cwd, desired: "running" };
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models);
  t.after(() => runtime.close());
  const conversation = await runtime.create(spec, { model: "faux/faux-1" });
  return { runtime, agent: await (await runtime.conversation(conversation.id)).agent(context) };
}

test("skills is a built-in extension: the tagged skills section and the skill tool, neither without skills", async (t) => {
  const w = await workspace(t);
  let { agent } = await open(t, w.cwd);
  assert.ok(agent.extensions.some((extension) => extension.name === "skills"));
  assert.equal(agent.sections.find((section) => section.key === "skills"), undefined);
  assert.equal(agent.tools.find((tool) => tool.name === "skill"), undefined);

  const file = await w.write("pdf/SKILL.md", skill("name: pdf\ndescription: Read, fill, merge and split PDF files.", "# PDF\nUse scripts/fill.py."));
  await w.write("release-notes/SKILL.md", skill("description: Write release notes."));
  ({ agent } = await open(t, w.cwd));
  const section = agent.sections.find((section) => section.key === "skills");
  assert.equal(section.tag, undefined);
  assert.equal(await section.render({}, context),
    "Load a skill with `tools.skill({ name })` before you follow it.\n\n- pdf: Read, fill, merge and split PDF files.\n- release-notes: Write release notes.");
  const tool = agent.tools.find((tool) => tool.name === "skill");
  assert.equal(tool.description, "Load a skill by name. Returns the skill's folder and its SKILL.md.");

  await writeFile(file, skill("name: pdf\ndescription: Read, fill, merge and split PDF files.", "# PDF\nEdited after start."));
  const loaded = await tool.execute({ name: "pdf" }, {}, context);
  assert.equal(loaded.isError, undefined);
  assert.equal(loaded.structuredOutput.folder, join(w.root, "pdf"));
  assert.match(loaded.structuredOutput.content, /Edited after start/);
  assert.equal(loaded.output[0].text, `Skill folder: ${join(w.root, "pdf")}\n\n${loaded.structuredOutput.content}`);

  const missing = await tool.execute({ name: "nope" }, {}, context);
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredOutput.error, 'No skill named "nope". Skills: pdf, release-notes.');
  assert.equal(missing.output[0].text, missing.structuredOutput.error);

  await rm(file);
  const gone = await tool.execute({ name: "pdf" }, {}, context);
  assert.equal(gone.isError, true);
  assert.match(gone.structuredOutput.error, /Cannot read .*pdf\/SKILL\.md/);
});

test("a local extension named skills replaces the built-in one", async (t) => {
  const w = await workspace(t);
  await w.write("pdf/SKILL.md", skill("name: pdf\ndescription: PDFs."));
  await mkdir(join(w.cwd, ".hpi", "extensions"), { recursive: true });
  await writeFile(join(w.cwd, ".hpi", "extensions", "skills.mjs"), `
    import { section } from "@earendil-works/pi-durable";
    export default { name: "skills", sections: [section("skills", () => "local list")] };
  `);
  const { agent } = await open(t, w.cwd);
  assert.deepEqual(agent.extensions.map((extension) => extension.name), ["system-prompt", "workspace-agents", "skills", "coding-tools", "codemode", "mcp", "harness"]);
  assert.equal(await agent.sections.find((section) => section.key === "skills").render({}, context), "local list");
  assert.equal(agent.tools.find((tool) => tool.name === "skill"), undefined);
});

test("the skills setting callers sets who may call the skill tool", async (t) => {
  const w = await workspace(t);
  await w.write("pdf/SKILL.md", skill("name: pdf\ndescription: PDFs."));
  const config = (value) => writeFile(join(w.cwd, ".hpi", "config.json"), JSON.stringify(value));
  const offered = (agent) => ({
    model: agent.tools.some((tool) => tool.name === "skill"),
    tools: agent.callable.some((tool) => tool.name === "skill"),
  });
  assert.deepEqual(offered((await open(t, w.cwd)).agent), { model: true, tools: true });
  await config({ skills: { callers: ["tools"] } });
  assert.deepEqual(offered((await open(t, w.cwd)).agent), { model: false, tools: true });
  await config({ skills: { callers: ["model"] } });
  assert.deepEqual(offered((await open(t, w.cwd)).agent), { model: true, tools: false });
  await config({ skills: { callers: ["model", "tools"] } });
  assert.deepEqual(offered((await open(t, w.cwd)).agent), { model: true, tools: true });
  await rm(join(w.root), { recursive: true, force: true });
  await config({ skills: { callers: [] } });
  await assert.rejects(open(t, w.cwd), (error) => error.code === "invalid_config" && error.message.includes("skills.callers"));
});
