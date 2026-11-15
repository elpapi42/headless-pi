import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "../../packages/sdk/dist/index.js";

async function eventually(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Condition did not become true");
}
const texts = (context) => context.messages.filter((m) => m.role === "user").flatMap((m) =>
  typeof m.content === "string" ? [m.content] : m.content.filter((p) => p.type === "text").map((p) => p.text));

test("append adds context to an idle conversation without a run and keeps busy semantics", { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "hpi-append-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(dir, "run");
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  let seen;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  faux.setResponses([
    (context) => { seen = texts(context); return fauxAssistantMessage("answer"); },
    async () => { await gate; return fauxAssistantMessage("late answer"); },
  ]);
  await mkdir(join(dir, "project"));
  let server, a, stream, reading;
  try {
    server = await Server.open(join(dir, "state"), { models });
    a = await connect();
    const h = await a.harnesses.start(join(dir, "project"));
    const c = await a.conversations.create(h.id, { model: "faux/faux-1" });
    stream = await a.watch(h.id, { conversationId: c.id });
    const events = [];
    reading = (async () => { for await (const event of stream) events.push(event); })().catch(() => {});

    const appended = await a.send(h.id, c.id, "FYI: deploy finished", { whenIdle: "append", requestId: "context-1", wait: true });
    assert.equal(appended.settlement.status, "done");
    assert.equal(faux.state.callCount, 0);
    const retried = await a.send(h.id, c.id, "FYI: deploy finished", { whenIdle: "append", requestId: "context-1" });
    assert.equal(retried.submissionId, appended.submissionId);
    await eventually(() => events.some((e) => e.type === "user_message" && e.text === "FYI: deploy finished"));
    assert.equal(events.filter((e) => e.type === "user_message").length, 1);

    await a.send(h.id, c.id, "What happened?", { wait: true });
    assert.equal(faux.state.callCount, 1);
    assert.deepEqual(seen, ["FYI: deploy finished", "What happened?"]);

    const running = a.send(h.id, c.id, "Start slow work", { wait: true });
    await eventually(() => faux.state.callCount === 2);
    await assert.rejects(
      a.send(h.id, c.id, "Ignored while busy", { whenIdle: "append", whenBusy: "reject" }),
      (error) => error.code === "conversation_busy",
    );
    release();
    await running;
    assert.equal(events.some((e) => e.text === "Ignored while busy"), false);
  } finally {
    release();
    await stream?.close();
    await reading;
    await a?.close();
    await server?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
