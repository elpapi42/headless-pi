import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getCurrentTools, getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "../../packages/sdk/dist/index.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

test("SDK and contextual CLI select conversation extensions over HTTP and reject unsupported policies atomically", {timeout: 30000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-selection-cli-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const project = join(directory, "project");
  const elsewhere = join(directory, "elsewhere");
  const extensions = join(project, ".hpi", "extensions");
  await mkdir(extensions, {recursive: true});
  await mkdir(elsewhere);
  for (const name of ["alpha", "beta", "optional"]) {
    await writeFile(join(extensions, `${name}.mjs`), `
      import { section } from "@earendil-works/pi-durable";
      export default {name: "${name}", sections: [section("${name}", () => "CONFIG_${name}")],
        tools: [{name: "${name}", description: "${name}", parameters: {type: "object"},
          execute: async () => ({output: [{type: "text", text: "ran ${name}"}]})}]};
    `);
  }
  await writeFile(join(project, ".hpi", "config.json"), JSON.stringify({defaultExtensions: ["alpha", "beta"]}));
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const run = (cwd, ...args) => execute(process.execPath, [cli, ...args], {cwd, env: process.env, timeout: 10000});
  const json = async (cwd, ...args) => JSON.parse((await run(cwd, ...args, "--json")).stdout);
  let server;
  let client;
  try {
    server = await Server.open(join(directory, "state"), {models});
    client = await connect();
    const harness = await client.harnesses.start(project, {name: "worker"});
    async function check(id, names) {
      let observed;
      faux.setResponses([(context) => {
        observed = context;
        return fauxAssistantMessage("done");
      }]);
      assert.equal((await client.send("worker", id, "inspect selection", {wait: true})).settlement.status, "done");
      assert.deepEqual(getCurrentTools(observed.messages).map((tool) => tool.name), names);
      const prompt = getCurrentSystemPrompt(observed.messages);
      for (const name of ["alpha", "beta", "optional"])
        assert.equal(prompt.includes(`CONFIG_${name}`), names.includes(name));
      const positions = names.map((name) => prompt.indexOf(`CONFIG_${name}`));
      assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
    }
    const created = await json(project, "conversation", "create", "--model", "faux/faux-1",
      "--add-extension", "optional", "--add-extension", "optional", "--remove-extension", "alpha");
    await check(created.id, ["beta", "optional"]);
    const configured = await run(project, "conversation", "configure", "--remove-extension", "beta");
    assert.match(configured.stdout, new RegExp(`Conversation ${created.id} configured on harness ${harness.id}`));
    assert.equal(configured.stderr, "");
    await check(created.id, ["alpha"]);
    assert.equal((await json(project, "conversation", "configure")).id, created.id);
    await check(created.id, ["alpha"]);
    await json(elsewhere, "conversation", "configure", "-h", "worker", "-c", String(created.id), "--inherit-extensions");
    await check(created.id, ["alpha", "beta"]);
    await client.conversations.configure(harness.id, created.id, {extensions: {add: ["optional"], remove: ["alpha"]}});
    await check(created.id, ["beta", "optional"]);

    // Actual selected tools execute and appear in the public history stream.
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("optional", {}, {id: "selected-tool"}), {stopReason: "toolUse"}),
      fauxAssistantMessage("tool completed"),
    ]);
    await client.send("worker", created.id, "use the optional tool", {wait: true});
    const stream = await client.watch("worker", {conversationId: created.id, from: "start", follow: false});
    const events = [];
    for await (const event of stream) events.push(event);
    assert.ok(events.some((event) => event.type === "tool_result" && event.text === "ran optional"));

    const before = (await client.conversations.list("worker")).items.length;
    for (const extensions of [[], ["alpha"], "alpha", null, {add: "alpha"}, {remove: [42]}, {set: ["alpha"]}]) {
      await assert.rejects(client.conversations.create("worker", {model: "faux/faux-1", extensions}),
        (error) => error.code === "invalid_request");
    }
    await assert.rejects(client.conversations.create("worker", {model: "faux/faux-1", extensions: {add: ["missing"]}}),
      (error) => error.code === "unknown_extension" && error.details.name === "missing");
    assert.equal((await client.conversations.list("worker")).items.length, before);
    for (const extensions of [[], {add: null}, {remove: "alpha"}, {replace: ["alpha"]}]) {
      await assert.rejects(client.conversations.configure("worker", created.id, {extensions}),
        (error) => error.code === "invalid_request");
    }
    await assert.rejects(client.conversations.configure("worker", created.id, {extensions: {add: ["alpha"], remove: ["missing"]}}),
      (error) => error.code === "unknown_extension");
    await assert.rejects(run(project, "conversation", "configure", "--add-extension", "missing", "--json"),
      (error) => JSON.parse(error.stderr).error.code === "unknown_extension");
    await check(created.id, ["beta", "optional"]);
    await client.conversations.configure("worker", created.id, {extensions: null});
    // Pi Durable sends only what changed: alpha, back after a removal, comes after beta until a compaction.
    await check(created.id, ["beta", "alpha"]);
    await assert.rejects(client.conversations.configure("worker", 999999, {extensions: null}),
      (error) => error.code === "conversation_not_found");

    const fork = await json(elsewhere, "conversation", "create", "-h", "worker", "--fork", String(created.id),
      "--remove-extension", "alpha", "--remove-extension", "beta", "--add-extension", "optional");
    await check(fork.id, ["optional"]);
    await assert.rejects(run(project, "conversation", "configure", "--inherit-extensions", "--json"),
      (error) => JSON.parse(error.stderr).error.code === "conversation_ambiguous");
    await client.harnesses.stop("worker");
    await assert.rejects(client.conversations.configure("worker", created.id, {extensions: null}),
      (error) => error.code === "harness_stopped");
    assert.equal((await client.harnesses.list())[0].actual, "stopped");
  } finally {
    await client?.close();
    await server?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, {recursive: true, force: true});
  }
});
