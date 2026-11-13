import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createModels, fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "../../packages/sdk/dist/index.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;
async function eventually(predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Condition did not become true");
}

test("contextual CLI resolves local targets and explicit global targets without implicit lifecycle changes", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "pid-contextual-cli-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const project = join(directory, "project");
  const elsewhere = join(directory, "elsewhere");
  const childDirectory = join(project, "child");
  const alias = join(directory, "project-alias");
  await mkdir(childDirectory, { recursive: true });
  await mkdir(elsewhere);
  await symlink(project, alias);
  await writeFile(join(project, "keep"), "project data");
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 20 }, (_, index) => fauxAssistantMessage(`Answer ${index}`)));
  const env = { ...process.env, NO_COLOR: "1" };
  const runAt = (cwd, ...args) => execute(process.execPath, [cli, ...args], { cwd, env, timeout: 10000 });
  const run = (...args) => runAt(project, ...args);
  const jsonAt = async (cwd, ...args) => JSON.parse((await runAt(cwd, ...args, "--json")).stdout);
  const json = (...args) => jsonAt(project, ...args);
  async function rejectsAt(cwd, args, code) {
    await assert.rejects(runAt(cwd, ...args, "--json"), (error) => {
      assert.equal(error.stdout, "");
      const detail = JSON.parse(error.stderr).error;
      assert.equal(detail.code, code, error.stderr);
      return true;
    });
  }
  let server;
  let client;
  const watchers = [];
  try {
    server = await Server.open(join(directory, "state"), { models });
    client = await connect();
    const harness = await jsonAt(alias, "harness", "start", "--name", "worker");
    assert.equal(harness.cwd, project);
    assert.equal(harness.actual, "running");
    assert.deepEqual((await json("conversation", "list")).items, []);
    await rejectsAt(project, ["send", "No conversation yet"], "conversation_context_missing");
    assert.deepEqual((await client.conversations.list(harness.id)).items, []);
    const conversation = await json("conversation", "create", "--model", "faux/faux-1");
    const id = String(conversation.id);
    const sent = await run("send", "Inspect this project", "--wait");
    assert.match(sent.stdout, new RegExp(`Harness ${harness.id}, conversation ${id}`));
    assert.match(sent.stdout, /completed/);
    assert.equal(sent.stderr, "");
    assert.equal((await json("send", "Continue", "-c", id, "--wait")).settlement.status, "done");
    assert.equal((await json("compact", "--wait")).outcome.status, "completed");
    assert.deepEqual(await json("abort"), { aborted: true });
    assert.equal((await json("harness", "stop")).actual, "stopped");
    assert.equal((await json("conversation", "list")).items[0].id, conversation.id);
    const calls = faux.state.callCount;
    await rejectsAt(project, ["send", "Do not restart", "--wait"], "harness_stopped");
    assert.equal((await client.harnesses.list())[0].actual, "stopped");
    assert.equal(faux.state.callCount, calls);
    assert.equal((await json("harness", "start")).id, harness.id);

    // Named harness targets work outside the registered directory, using either flag spelling.
    assert.equal((await jsonAt(elsewhere, "send", "Global flags", "-h", "worker", "-c", id, "--wait")).settlement.status, "done");
    assert.equal((await jsonAt(elsewhere, "send", "Long flag", "--harness", "worker", "-c", id, "--wait")).settlement.status, "done");
    assert.deepEqual(await jsonAt(elsewhere, "abort", "-h", "worker", "-c", id), { aborted: true });
    assert.equal((await jsonAt(elsewhere, "compact", "-h", "worker", "-c", id, "--wait")).outcome.status, "completed");
    assert.equal((await jsonAt(elsewhere, "conversation", "list", "-h", "worker")).items[0].id, conversation.id);
    assert.equal((await jsonAt(elsewhere, "harness", "start", "worker")).id, harness.id);
    assert.equal((await jsonAt(elsewhere, "harness", "list"))[0].id, harness.id);
    await rejectsAt(elsewhere, ["send", "No local harness", "-c", id], "harness_context_missing");
    await rejectsAt(childDirectory, ["conversation", "list"], "harness_context_missing");
    for (const action of ["start", "stop", "destroy"])
      for (const flag of ["-h", "-H", "--harness"])
        await rejectsAt(elsewhere, ["harness", action, flag, "worker"], "invalid_argument");
    assert.equal((await client.harnesses.list())[0].actual, "running");
    assert.equal((await jsonAt(elsewhere, "harness", "start", harness.id)).id, harness.id);
    assert.equal((await client.harnesses.list()).length, 1);
    const other = await jsonAt(elsewhere, "harness", "start", "--name", "other");
    assert.equal((await jsonAt(elsewhere, "send", "Explicit overrides local", "-h", "worker", "-c", id, "--wait")).settlement.status, "done");
    const nonblocking = await runAt(elsewhere, "send", "Watch the explicit target", "-h", "worker", "-c", id, "--request-id", "watch-explicit-target");
    assert.match(nonblocking.stdout, new RegExp(`accepted\\. Use pid watch -h worker -c ${id} to see live activity\\.`));
    assert.equal(nonblocking.stderr, "");
    await client.send(harness.id, conversation.id, "Watch the explicit target", { requestId: "watch-explicit-target", wait: true });
    assert.equal((await jsonAt(elsewhere, "harness", "stop", harness.id)).id, harness.id);
    assert.equal((await client.harnesses.list()).find((item) => item.id === other.id).actual, "running");
    await jsonAt(elsewhere, "harness", "start", "worker");

    const second = await json("conversation", "create", "--fork", id);
    assert.equal(second.model, "faux/faux-1");
    const beforeAmbiguity = faux.state.callCount;
    for (const args of [["send", "Ambiguous"], ["compact"], ["abort"]])
      await rejectsAt(project, args, "conversation_ambiguous");
    assert.equal(faux.state.callCount, beforeAmbiguity);
    assert.equal((await json("conversation", "list")).items.length, 2);
    await assert.rejects(run("send", "Ambiguous"), (error) => {
      assert.match(error.stderr, /multiple conversations/);
      assert.match(error.stderr, /-h .* -c /);
      assert.ok(!error.stderr.includes("\u001b"));
      return true;
    });

    // A contextual watch stays harness-wide, while -c filters from any directory.
    for (const [cwd, args] of [
      [project, ["watch", "--json"]],
      [elsewhere, ["watch", "-h", "worker", "-c", String(second.id), "--json"]],
    ]) {
      const child = spawn(process.execPath, [cli, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      const watcher = { child, stdout: "", stderr: "" };
      watchers.push(watcher);
      child.stdout.on("data", (chunk) => { watcher.stdout += chunk; });
      child.stderr.on("data", (chunk) => { watcher.stderr += chunk; });
    }
    await eventually(() => [...server.peers.values()].filter((peer) => peer.subscriptions.size).length === 2);
    await client.send(harness.id, conversation.id, "First conversation", { wait: true });
    await client.send(harness.id, second.id, "Second conversation", { wait: true });
    await eventually(() => watchers[0].stdout.trim().split("\n").length === 4 && watchers[1].stdout.trim().split("\n").length === 2);
    const events = watchers.map((watcher) => watcher.stdout.trim().split("\n").map((line) => JSON.parse(line)));
    assert.deepEqual([...new Set(events[0].map((event) => event.conversationId))].sort(), [conversation.id, second.id].sort());
    assert.ok(events[1].every((event) => event.conversationId === second.id));
    for (const watcher of watchers) {
      assert.equal(watcher.stderr, "");
      const done = once(watcher.child, "exit");
      watcher.child.kill("SIGINT");
      assert.equal((await done)[0], 130);
    }
    assert.equal((await json("harness", "stop")).actual, "stopped");
    const destroyed = await json("harness", "destroy");
    assert.equal(destroyed.actual, "absent");
    assert.equal(await readFile(join(project, "keep"), "utf8"), "project data");
    assert.equal((await client.harnesses.list())[0].id, other.id);
    assert.equal((await json("harness", "destroy", "other")).id, other.id);
    assert.deepEqual(await client.harnesses.list(), []);
  } finally {
    for (const { child } of watchers) {
      if (child.exitCode === null && child.signalCode === null) {
        const done = once(child, "exit");
        child.kill("SIGTERM");
        await done;
      }
    }
    await client?.close();
    await server?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
