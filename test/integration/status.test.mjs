import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createModels, fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { connect } from "../../packages/sdk/dist/index.js";
import { Server } from "../../packages/sdk/dist/daemon/server.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

async function eventually(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("Condition did not become true");
}
/** Whether a promise is still pending after the daemon had time to answer. */
async function pending(promise, ms = 150) {
  let settled = false;
  promise.then(() => (settled = true), () => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, ms));
  return !settled;
}

test("status tells busy from idle, alone and with the ownership tree, and waits for either without polling", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-status-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const project = join(directory, "project");
  const extensions = join(project, ".hpi", "extensions");
  await mkdir(extensions, { recursive: true });
  const extension = join(extensions, "owner.mjs");
  await writeFile(extension, `
    import { defineTask } from "@earendil-works/pi-durable";
    export const Owner = defineTask({
      name: "test.owner", version: 1, initial: () => ({phase: "finish"}),
      phases: {finish: (_task, runtime, context) => runtime.commit(() => ({status: "terminal", outcome: {status: "completed", result: null}}), context)},
      abort: (_task, runtime, context) => runtime.commit(() => ({status: "terminal", outcome: {status: "aborted"}}), context),
    });
    export default {name: "owner", tasks: [Owner]};
  `);
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  // Every model call waits until the test releases it, so a run lasts exactly as long as the test wants.
  const calls = [];
  faux.setResponses(Array.from({ length: 12 }, (_, index) => async (_transcript, options) => {
    await new Promise((release, reject) => {
      calls.push(release);
      options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    return fauxAssistantMessage(`answer ${index}`);
  }));
  const called = (count) => eventually(() => calls.length === count);
  let server, client;
  try {
    server = await Server.open(join(directory, "state"), { models });
    client = await connect();
    const harness = await client.harnesses.start(project);
    const runtime = server.reconciler.runtime(harness.id);
    const { Owner } = await import(pathToFileURL(extension).href);
    // A conversation owned by a background task of `parent`, as an extension's worker is.
    const owned = async (parent) => {
      const result = await runtime.native.commit(async (tx) => {
        const taskId = await tx.createTask(Owner, {}, { ownership: { kind: "conversation" }, conversationId: parent, background: true });
        return { id: (await tx.createConversation({ ownership: { kind: "task", taskId } })).id, taskId };
      }, context);
      await runtime.native.waitForTask(result.taskId, context);
      await client.conversations.configure(harness.id, result.id, { model: "faux/faux-1" });
      return result.id;
    };
    const status = (id, options) => client.status(harness.id, id, options);
    const idle = (id) => ({ id, state: "idle" });
    const busy = (id) => ({ id, state: "busy" });

    const root = (await client.conversations.create(harness.id, { model: "faux/faux-1" })).id;
    assert.deepEqual(await status(root), { state: "idle", conversations: [idle(root)] });
    assert.deepEqual(await status(root, { tree: true }), { state: "idle", conversations: [idle(root)] });
    assert.deepEqual(await status(root, { wait: "idle" }), { state: "idle", conversations: [idle(root)] });

    // The conversation's own run.
    const starts = status(root, { wait: "busy" });
    assert.ok(await pending(starts), "an idle conversation does not answer a wait for busy");
    const first = client.send(harness.id, root, "first", { wait: true });
    assert.deepEqual(await starts, { state: "busy", conversations: [busy(root)] });
    await called(1);
    assert.deepEqual(await status(root), { state: "busy", conversations: [busy(root)] });
    assert.deepEqual(await status(root, { wait: "busy" }), { state: "busy", conversations: [busy(root)] });
    await assert.rejects(client.send(harness.id, root, "no", { whenBusy: "reject" }), { code: "conversation_busy" });
    const ends = status(root, { wait: "idle" });
    assert.ok(await pending(ends), "a busy conversation does not answer a wait for idle");
    calls[0]();
    assert.deepEqual(await ends, { state: "idle", conversations: [idle(root)] });
    assert.equal((await first).settlement.status, "done");
    // A send that waited has settled: the status already says idle.
    assert.deepEqual(await status(root), { state: "idle", conversations: [idle(root)] });

    // What the conversation owns, at any depth; a fork that is not owned and another conversation's work do not count.
    const child = await owned(root);
    const grandchild = await owned(child);
    const fork = (await client.conversations.create(harness.id, { fork: root })).id;
    const stranger = (await client.conversations.create(harness.id, { model: "faux/faux-1" })).id;
    const all = [idle(root), idle(child), idle(grandchild)];
    assert.deepEqual(await status(root, { tree: true }), { state: "idle", conversations: all });
    assert.deepEqual(await status(child, { tree: true }), { state: "idle", conversations: [idle(child), idle(grandchild)] });
    void client.send(harness.id, fork, "fork", {});
    void client.send(harness.id, stranger, "stranger", {});
    await called(3);
    assert.deepEqual(await status(fork), { state: "busy", conversations: [busy(fork)] });
    assert.deepEqual(await status(root, { tree: true }), { state: "idle", conversations: all });
    const treeStarts = status(root, { tree: true, wait: "busy" });
    assert.ok(await pending(treeStarts), "runs outside the tree do not answer a wait on it");
    const deep = client.send(harness.id, grandchild, "deep", { wait: true });
    const working = { state: "busy", conversations: [idle(root), idle(child), busy(grandchild)] };
    assert.deepEqual(await treeStarts, working);
    await called(4);
    assert.deepEqual(await status(root, { tree: true }), working);
    assert.deepEqual(await status(root), { state: "idle", conversations: [idle(root)] });
    assert.deepEqual(await status(child, { tree: true }), { state: "busy", conversations: [idle(child), busy(grandchild)] });
    const treeEnds = status(root, { tree: true, wait: "idle" });
    const aloneEnds = status(root, { wait: "idle" });
    assert.deepEqual(await aloneEnds, { state: "idle", conversations: [idle(root)] });
    assert.ok(await pending(treeEnds), "a tree with a busy descendant does not answer a wait for idle");
    // Two members busy: the wait holds until the last one ends.
    const own = client.send(harness.id, root, "own", { wait: true });
    await called(5);
    calls[3]();
    await deep;
    assert.ok(await pending(treeEnds), "one of two runs ending leaves the tree busy");
    calls[4]();
    await own;
    assert.deepEqual(await treeEnds, { state: "idle", conversations: all });

    // A conversation that joins the tree while a wait is open counts.
    const joins = status(root, { tree: true, wait: "busy" });
    assert.ok(await pending(joins));
    const late = await owned(grandchild);
    assert.ok(await pending(joins), "a new idle conversation does not make the tree busy");
    const lateRun = client.send(harness.id, late, "late", { wait: true });
    assert.deepEqual(await joins, { state: "busy", conversations: [...all, busy(late)] });
    await called(6);

    // A run that ended without an answer says why, until the next run starts.
    await client.abort(harness.id, late);
    assert.equal((await lateRun).settlement.status, "unanswered");
    const aborted = { id: late, state: "idle", failure: { reason: "aborted" } };
    assert.deepEqual(await status(late), { state: "idle", conversations: [aborted] });
    assert.deepEqual(await status(root, { tree: true, wait: "idle" }), { state: "idle", conversations: [...all, aborted] });
    const again = client.send(harness.id, late, "again", { wait: true });
    await called(7);
    assert.deepEqual(await status(late), { state: "busy", conversations: [busy(late)] });
    calls[6]();
    await again;
    assert.deepEqual(await status(late), { state: "idle", conversations: [idle(late)] });

    // Refusals.
    await assert.rejects(status(999999), { code: "conversation_not_found" });
    await assert.rejects(status(999999, { tree: true, wait: "idle" }), { code: "conversation_not_found" });
    await assert.rejects(status(root, { wait: "done" }), { code: "invalid_request" });
    await assert.rejects(status(root, { wait: true }), { code: "invalid_request" });
    await assert.rejects(status(root, { tree: "true" }), { code: "invalid_request" });
    await assert.rejects(client.status("missing", root), { code: "harness_not_found" });

    // Over HTTP, as any client would ask.
    const url = `${server.url}/v1/status?harness=${harness.id}&conversation=${root}`;
    assert.deepEqual(await (await fetch(`${url}&tree=true`)).json(), { state: "idle", conversations: [...all, idle(late)] });
    const refused = await fetch(`${url}&wait=never`);
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).error.code, "invalid_request");
    // A caller that stops waiting leaves nothing behind in the daemon.
    const controller = new AbortController();
    const dropped = fetch(`${url}&wait=busy`, { signal: controller.signal });
    await eventually(() => server.waits.size === 1);
    controller.abort();
    await assert.rejects(dropped);
    await eventually(() => server.waits.size === 0);

    // The CLI.
    const run = (...args) => execute(process.execPath, [cli, "status", "-h", harness.id, ...args], { env: process.env });
    assert.equal((await run("-c", String(root))).stdout, `Conversation ${root} on harness ${harness.id}: idle\n`);
    assert.deepEqual(JSON.parse((await run("-c", String(root), "--json")).stdout), { state: "idle", conversations: [idle(root)] });
    const listing = (await run("-c", String(child), "--tree", "--wait")).stdout.trimEnd().split("\n");
    assert.equal(listing[0], `Conversation ${child} and the conversations it owns, on harness ${harness.id}: idle`);
    assert.deepEqual(listing.slice(1).map((row) => row.trim().split(/\s{2,}/)), [
      ["CONVERSATION", "STATUS"], [String(child), "idle"], [String(grandchild), "idle"], [String(late), "idle"],
    ]);
    assert.deepEqual(JSON.parse((await run("-c", String(fork), "--wait", "busy", "--json")).stdout), { state: "busy", conversations: [busy(fork)] });
    await assert.rejects(run("-c", String(root), "--wait", "soon"), (error) => /--wait takes idle or busy/.test(error.stderr));
    const cliWaits = run("-c", String(fork), "--wait", "idle");
    await eventually(() => server.waits.size === 1);
    calls[1]();
    assert.equal((await cliWaits).stdout, `Conversation ${fork} on harness ${harness.id}: idle\n`);

    // A stopped harness has no status, and stopping it ends the waits on it.
    const stops = status(root, { wait: "busy" });
    assert.ok(await pending(stops));
    calls[2]();
    await eventually(async () => (await status(stranger)).state === "idle");
    await client.harnesses.stop(harness.id);
    await assert.rejects(stops, { code: "harness_stopped" });
    await assert.rejects(status(root), { code: "harness_stopped" });
    await assert.rejects(status(root, { tree: true, wait: "idle" }), { code: "harness_stopped" });
    assert.equal(server.waits.size, 0);
  } finally {
    for (const release of calls) release();
    await client?.close();
    await server?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
