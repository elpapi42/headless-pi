import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { connect } from "../../packages/sdk/dist/index.js";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { discoveryFile } from "../../packages/sdk/dist/paths.js";

async function eventually(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Condition did not become true");
}
/** Server-sent events from a fetch response, as they arrive. */
async function* events(response) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let end;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const fields = { event: "message" };
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        fields[line.slice(0, colon)] = line.slice(colon + 2);
      }
      if (fields.data !== undefined) yield { event: fields.event, id: fields.id, data: JSON.parse(fields.data) };
    }
  }
}
async function setup(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hpi-http-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const project = join(directory, "project");
  await mkdir(project);
  const models = options.models ?? createModels();
  const servers = [];
  const open = async (listen) => {
    const server = await Server.open(join(directory, "state"), { models, ...(listen ? { listen } : {}) });
    servers.push(server);
    return server;
  };
  t.after(async () => {
    for (const server of servers) await server.close().catch(() => {});
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, project, models, open };
}

test("plain HTTP: routes, methods, errors, the instance header, targets in the query, and JSON pages", { timeout: 30000 }, async (t) => {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
  const { directory, project, open } = await setup(t, { models });
  const server = await open();
  const base = server.url;
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(JSON.parse(await readFile(discoveryFile(), "utf8")).url, base);
  const call = async (method, path, body, headers = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };

  const health = await call("GET", "/v1/health");
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("hpi-instance"), health.body.instanceId);
  assert.equal(health.body.url, base);
  for (const [method, path, status, code] of [
    ["POST", "/v1/health", 405, "method_not_allowed"],
    ["GET", "/v1/harness/start", 405, "method_not_allowed"],
    ["GET", "/v1/nothing", 404, "route_not_found"],
    ["GET", "/v1/harness/list?harness=x", 400, "invalid_request"],
  ]) {
    const result = await call(method, path);
    assert.equal(result.status, status, path);
    assert.equal(result.body.error.code, code, path);
  }
  assert.equal((await call("POST", "/v1/health")).headers.get("allow"), "GET");
  assert.equal((await call("POST", "/v1/harness/start", "{not json")).body.error.code, "invalid_request");
  assert.equal((await call("POST", "/v1/harness/start", { ref: project, extra: 1 })).body.error.message, "Unsupported field extra");
  // A relative path names nothing without the directory it is relative to.
  assert.equal((await call("POST", "/v1/harness/start", { ref: "project" })).status, 400);
  const started = await call("POST", "/v1/harness/start", { ref: "project", baseDir: directory, name: "web" });
  assert.equal(started.status, 200);
  assert.equal(started.body.actual, "running");
  assert.equal((await call("POST", "/v1/harness/start", { ref: "web" })).body.id, started.body.id);
  assert.equal((await call("GET", "/v1/conversation/list?harness=missing")).status, 404);
  // A harness's models, sign-ins and MCP servers are addressed as it is, by ID or name, never by a directory.
  const modelList = await call("GET", "/v1/models?harness=web");
  assert.deepEqual([modelList.status, modelList.body.map((item) => item.model)], [200, ["faux/faux-1"]]);
  assert.deepEqual((await call("GET", `/v1/auth/list?harness=${started.body.id}`)).body, []);
  assert.deepEqual((await call("GET", "/v1/mcp/list?harness=web")).body, []);
  for (const path of ["/v1/models", "/v1/auth/list", "/v1/mcp/list"]) {
    assert.equal((await call("GET", path)).status, 400, path);
    assert.equal((await call("GET", `${path}?harness=missing`)).body.error.code, "harness_not_found", path);
    assert.equal((await call("GET", `${path}?harness=${encodeURIComponent(project)}`)).body.error.code, "harness_not_found", path);
    assert.equal((await call("GET", `${path}?workspace=${encodeURIComponent(project)}`)).status, 400, path);
  }

  const created = await call("POST", "/v1/conversation/create?harness=web", { model: "faux/faux-1" });
  assert.equal(created.status, 200);
  const target = `harness=web&conversation=${created.body.id}`;
  // Without a requestId the daemon makes one: no retry protection, but the message is accepted.
  const sent = await call("POST", `/v1/send?${target}`, { message: "hello", wait: true });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.settlement.status, "done");
  assert.equal(typeof sent.body.requestId, "string");
  assert.equal((await call("POST", "/v1/send?harness=web&conversation=abc", { message: "x" })).status, 400);
  assert.equal((await call("POST", "/v1/send?harness=web&conversation=1&conversation=1", { message: "x" })).status, 400);
  const busy = await call("POST", `/v1/send?${target}`, { message: "x", whenIdle: "reject" });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.error.code, "conversation_idle");
  const stale = await call("GET", "/v1/harness/list", undefined, { "hpi-instance": "another" });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, "daemon_restarted");

  const page = await call("GET", `/v1/watch?${target}&from=start&follow=false`, undefined, { accept: "application/json" });
  assert.equal(page.status, 200);
  assert.equal(page.body.done, true);
  assert.deepEqual(page.body.items.filter((item) => item.type !== "thinking").map((item) => [item.type, item.text]), [
    ["user_message", "hello"],
    ["assistant_message", "first answer"],
  ]);
  assert.equal(page.body.cursor, page.body.items.at(-1).cursor);
  assert.equal((await call("GET", `/v1/watch?${target}`, undefined, { accept: "application/json" })).status, 400);

  // The same history as server-sent events, then resumed after its first activity with Last-Event-ID.
  const streamed = [];
  const stream = await fetch(`${base}/v1/watch?${target}&from=start&follow=false`, { headers: { accept: "text/event-stream" } });
  assert.equal(stream.headers.get("content-type"), "text/event-stream; charset=utf-8");
  for await (const item of events(stream)) streamed.push(item);
  assert.equal(streamed.at(-1).event, "end");
  const activities = streamed.filter((item) => item.event === "activity");
  assert.deepEqual(activities.map((item) => item.data), page.body.items);
  assert.deepEqual(activities.map((item) => item.id), page.body.items.map((item) => item.cursor));
  const resumed = [];
  const again = await fetch(`${base}/v1/watch?${target}&from=start&follow=false`, {
    headers: { accept: "text/event-stream", "last-event-id": activities[0].id },
  });
  for await (const item of events(again)) if (item.event === "activity") resumed.push(item.data);
  assert.deepEqual(resumed, page.body.items.slice(1));

  // A following stream delivers new activity as it is committed.
  const live = await fetch(`${base}/v1/watch?${target}`, { headers: { accept: "text/event-stream" } });
  const iterator = events(live)[Symbol.asyncIterator]();
  await eventually(() => server.watching === 1);
  await call("POST", `/v1/send?${target}`, { message: "again", wait: true });
  assert.deepEqual((await iterator.next()).value.data.text, "again");
  await iterator.return();
  await eventually(() => server.watching === 0);

  const port = new URL(base).port;
  await assert.rejects(open(`127.0.0.1:${port}`), (error) => error.code === "port_in_use");
});

test("a sign-in streams its events and prompts, takes answers, and ends when its stream closes", { timeout: 20000 }, async (t) => {
  const models = createModels();
  const faux = fauxProvider();
  let cancelled = false;
  models.setProvider({
    ...faux.provider,
    auth: {
      oauth: {
        name: "Test OAuth",
        async login(interaction) {
          interaction.notify({ type: "info", message: "Starting" });
          const name = await interaction.prompt({ type: "text", message: "Name" });
          if (name === "wait") {
            try {
              await interaction.prompt({ type: "text", message: "Never answered" });
            } catch (error) {
              cancelled = true;
              throw error;
            }
          }
          return { type: "oauth", access: `token-${name}`, refresh: "r", expires: Date.now() + 3600000 };
        },
        async refresh(credential) {
          return credential;
        },
        async toAuth(credential) {
          return { apiKey: credential.access };
        },
      },
    },
  });
  const { project, open } = await setup(t, { models });
  const server = await open();
  // A sign-in is a harness's: its credential is kept in the harness's directory.
  const started = await fetch(`${server.url}/v1/harness/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ref: project, name: "web" }),
  });
  assert.equal(started.status, 200);
  const login = (signal) =>
    fetch(`${server.url}/v1/auth/login?harness=web`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ provider: faux.provider.id }),
      signal,
    });
  const answer = (body) =>
    fetch(`${server.url}/v1/auth/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const seen = [];
  let loginId;
  for await (const item of events(await login())) {
    seen.push(item.event);
    if (item.event === "login") loginId = item.data.loginId;
    if (item.event === "prompt") {
      assert.equal(item.data.prompt.message, "Name");
      const wrong = await answer({ loginId: "another", promptId: item.data.promptId, answer: "x" });
      assert.equal(wrong.status, 404);
      assert.equal((await wrong.json()).error.code, "auth_prompt_not_found");
      assert.equal((await answer({ loginId, promptId: item.data.promptId, answer: "ada" })).status, 200);
    }
    if (item.event === "result") assert.deepEqual(item.data, { provider: faux.provider.id, type: "oauth" });
  }
  assert.deepEqual(seen, ["login", "auth", "prompt", "result"]);

  // Closing the stream while a prompt waits cancels the sign-in in the daemon.
  const abort = new AbortController();
  const response = await login(abort.signal);
  const reader = events(response)[Symbol.asyncIterator]();
  let prompts = 0;
  while (prompts < 2) {
    const { value } = await reader.next();
    if (value.event === "login") loginId = value.data.loginId;
    if (value.event === "prompt" && ++prompts === 1)
      await answer({ loginId, promptId: value.data.promptId, answer: "wait" });
  }
  abort.abort();
  await eventually(() => cancelled);
  // Unknown fields and a sign-in that does not exist are refused.
  const unknown = await fetch(`${server.url}/v1/auth/cancel`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ loginId: "none" }),
  });
  assert.deepEqual(await unknown.json(), { cancelled: true });
});

test("an SDK watch resumes after its connection drops, and ends when the daemon goes away", { timeout: 30000 }, async (t) => {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
  const { project, open } = await setup(t, { models });
  const server = await open();
  const client = await connect();
  t.after(() => client.close());
  const harness = await client.harnesses.start(project);
  const conversation = await client.conversations.create(harness.id, { model: "faux/faux-1" });
  const watch = await client.watch(harness.id, { conversationId: conversation.id });
  const iterator = watch[Symbol.asyncIterator]();
  await client.send(harness.id, conversation.id, "first", { wait: true });
  const received = [];
  while (!received.some((item) => item.text === "one")) received.push((await iterator.next()).value);
  // Cut the stream's connection: the SDK checks the daemon is the same one and resumes after the last activity.
  const subscription = [...client.streams][0];
  subscription.request.destroy();
  await eventually(() => server.watching === 1 && subscription.request.destroyed === false);
  await client.send(harness.id, conversation.id, "second", { wait: true });
  while (!received.some((item) => item.text === "two")) received.push((await iterator.next()).value);
  const cursors = received.map((item) => item.cursor);
  assert.equal(new Set(cursors).size, cursors.length, "no activity arrives twice");
  assert.deepEqual(
    received.filter((item) => item.type !== "thinking").map((item) => item.text),
    ["first", "one", "second", "two"],
  );
  await server.close();
  await assert.rejects(iterator.next(), (error) =>
    ["daemon_unavailable", "connection_lost", "daemon_restarted"].includes(error.code),
  );
  await assert.rejects(client.harnesses.list(), (error) => error.code === "client_closed");
});
