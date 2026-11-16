import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "../../packages/sdk/dist/index.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

test("a conversation changes model in place: same id and history, the next request uses it, and unknown models are refused", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-model-change-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const project = join(directory, "project");
  const extensions = join(project, ".hpi", "extensions");
  await mkdir(extensions, { recursive: true });
  // `slow` takes a moment, so the model can change while a run is in progress; `extra` shows the extension policy.
  await writeFile(join(extensions, "slow.mjs"), `
    export default {name: "slow", tools: [{name: "slow", description: "slow", parameters: {type: "object"},
      execute: async () => { await new Promise((r) => setTimeout(r, 400)); return {output: [{type: "text", text: "slow done"}]}; }}]};
  `);
  await writeFile(join(extensions, "extra.mjs"), `
    export default {name: "extra", tools: [{name: "extra", description: "extra", parameters: {type: "object"},
      execute: async () => ({output: [{type: "text", text: "extra"}]})}]};
  `);
  await writeFile(join(project, ".hpi", "config.json"), JSON.stringify({ defaultExtensions: ["slow"] }));
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "one" }, { id: "two" }] });
  models.setProvider(faux.provider);
  /** Which model answered each request, and the texts and tools it was sent. */
  const seen = [];
  const answer = (reply) => (context, _options, _state, model) => {
    seen.push({ model: model.id, texts: context.messages.map((m) => JSON.stringify(m.content)).join(" "), tools: getCurrentTools(context.messages).map((t) => t.name) });
    return typeof reply === "function" ? reply() : fauxAssistantMessage(reply);
  };
  const run = (...args) => execute(process.execPath, [cli, ...args], { cwd: project, env: process.env, timeout: 10000 });
  let server;
  let client;
  try {
    server = await Server.open(join(directory, "state"), { models });
    client = await connect();
    const harness = await client.harnesses.start(project, { name: "worker" });

    // Unknown models are refused when creating, forking and configuring; a well-formed but unknown one too.
    await assert.rejects(client.conversations.create(harness.id, { model: "faux/three" }), (e) => e.code === "invalid_model" && /hpi models/.test(e.message));
    await assert.rejects(client.conversations.create(harness.id, { model: "nobody/one" }), (e) => e.code === "invalid_model");
    await assert.rejects(client.conversations.create(harness.id, { model: "no-slash" }), (e) => e.code === "invalid_model");

    const created = await client.conversations.create(harness.id, { model: "faux/one", extensions: { add: ["extra"] } });
    faux.setResponses([answer("I will remember MARMOT.")]);
    await client.send(harness.id, created.id, "Remember MARMOT.", { wait: true });

    await assert.rejects(client.conversations.configure(harness.id, created.id, { model: "faux/three" }), (e) => e.code === "invalid_model");
    await assert.rejects(client.conversations.create(harness.id, { fork: created.id, model: "faux/three" }), (e) => e.code === "invalid_model");

    // In place: same id, the summary names the model, and the extension policy is untouched.
    const configured = await client.conversations.configure(harness.id, created.id, { model: "faux/two" });
    assert.equal(configured.id, created.id);
    assert.equal(configured.model, "faux/two");
    faux.setResponses([answer("ok")]);
    await client.send(harness.id, created.id, "What did I ask?", { wait: true });
    assert.equal(seen.at(-1).model, "two", "the next request went to the new model");
    assert.match(seen.at(-1).texts, /MARMOT/, "with the whole history");
    assert.deepEqual(seen.at(-1).tools.sort(), ["extra", "slow"], "and the same extensions");

    // A fork made afterwards inherits the new model.
    const fork = await client.conversations.create(harness.id, { fork: created.id });
    assert.equal(fork.model, "faux/two");

    // The CLI flag, and a change during a run: the request after the tool call uses the new model.
    faux.setResponses([
      answer(() => fauxAssistantMessage(fauxToolCall("slow", {}, { id: "slow-1" }), { stopReason: "toolUse" })),
      answer("after the tool"),
    ]);
    const working = client.send(harness.id, created.id, "Use the slow tool.", { wait: true });
    await new Promise((r) => setTimeout(r, 150));
    const cli = await run("conversation", "configure", "-c", String(created.id), "--model", "faux/one");
    assert.match(cli.stdout, new RegExp(`Conversation ${created.id} configured on harness ${harness.id}\\.\\nModel: faux/one\\.`));
    await working;
    assert.deepEqual(seen.slice(-2).map((s) => s.model), ["two", "one"], "the run switched model between its two requests");

    const unchanged = await run("conversation", "configure", "-c", String(created.id), "--json");
    assert.equal(JSON.parse(unchanged.stdout).model, "faux/one", "no flag changes nothing");
    await assert.rejects(run("conversation", "configure", "-c", String(created.id), "--model", "faux/nope"), (e) => /Unknown model "faux\/nope"/.test(e.stderr));
  } finally {
    await client?.close();
    await server?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
