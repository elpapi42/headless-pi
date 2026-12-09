import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { completeMcpSignIn, responseFromRedirectUrl, startMcpSignIn } from "@earendil-works/pi-mcp/oauth";
import { Runtime } from "../dist/daemon/harness.js";
import { memoryStore } from "../dist/daemon/builtins/mcp/store.js";
import { mcpServer } from "./fixtures/mcp-http.mjs";

const STDIO = fileURLToPath(new URL("./fixtures/mcp-stdio.mjs", import.meta.url));

async function workspace(t, servers, config) {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-mcp-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".hpi"), { recursive: true });
  if (servers) await writeFile(join(cwd, ".hpi", "mcp.json"), JSON.stringify({ mcpServers: servers }));
  if (config) await writeFile(join(cwd, ".hpi", "config.json"), JSON.stringify(config));
  return cwd;
}

async function fixture(t, options) {
  const server = await mcpServer(options);
  t.after(() => server.close());
  return server;
}

async function open(t, cwd) {
  const spec = { cwd, desired: "running" };
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models);
  t.after(() => runtime.close());
  const conversation = await runtime.create(spec, { model: "faux/faux-1" });
  const agent = async () => (await runtime.conversation(conversation.id)).agent(context);
  return { runtime, agent, host: runtime.services.get("mcp") };
}

const mcpFile = async (cwd) => JSON.parse(await readFile(join(cwd, ".hpi", "mcp.json"), "utf8"));
const section = async (agent) => {
  const found = agent.sections.find((s) => s.key === "mcp");
  return found && found.render({}, context);
};
const call = (agent, name, args = {}) => {
  const tool = agent.callable.find((s) => s.name === name);
  assert.ok(tool, `no tool ${name}`);
  return tool.execute(args, { output() {} }, context);
};

test("stdio and HTTP servers connect, their tools are for scripts, and the section lists them", async (t) => {
  const http = await fixture(t);
  const cwd = await workspace(t, {
    local: { command: process.execPath, args: [STDIO] },
    remote: { url: http.url, headers: { "X-Fixture": "1" } },
    off: { url: http.url, enabled: false },
  });
  const { agent: resolve, host } = await open(t, cwd);
  const agent = await resolve();
  const names = agent.callable.filter((s) => s.name.startsWith("mcp__")).map((s) => s.name);
  assert.deepEqual(names, ["mcp__local__where", "mcp__remote__echo", "mcp__remote__fail", "mcp__remote__wait", "mcp__remote__text"]);
  assert.ok(agent.callable.filter((s) => s.name.startsWith("mcp__")).every((s) => s.callers.join() === "tools"));
  assert.equal(await section(agent), [
    "## MCP servers",
    "",
    'MCP tools are named `mcp__<server>__<tool>`. In a script, `searchTools("<server> <what you need>")` finds a server\'s tools, filtering `ALL_TOOLS` by `name` on its prefix lists them all (each entry is `{ name, description }`), and `describeTool("<name>")` returns a tool\'s declaration.',
    "",
    "- `local` (`mcp__local__`, 1 tool): stdio-fixture",
    "- `remote` (`mcp__remote__`, 4 tools): fixture",
  ].join("\n"));
  assert.deepEqual(host.list().map((s) => [s.name, s.status, s.tools]), [["local", "connected", 1], ["off", "disabled", 0], ["remote", "connected", 4]]);
  assert.equal(http.requests[0].message.method, "initialize");

  // The stdio server runs in the workspace; results come as structured values, failures as { error }.
  assert.equal((await call(agent, "mcp__local__where")).structuredOutput, cwd);
  assert.deepEqual((await call(agent, "mcp__remote__echo", { value: "a" })).structuredOutput, { value: "a" });
  const failure = await call(agent, "mcp__remote__fail");
  assert.equal(failure.isError, true);
  assert.deepEqual(failure.structuredOutput, { error: "A fictional tool failure" });
  const big = await call(agent, "mcp__remote__text", { bytes: 2 * 1024 * 1024 + 2 });
  assert.match(big.output[0].text, /^Warning: truncated output \(original size: 2097154 bytes, limit: 1048576 bytes\)/);
});

test("a server that fails does not stop the harness, and the section says why", async (t) => {
  const oauth = await fixture(t, { oauth: true });
  const stat = await fixture(t);
  const cwd = await workspace(t, {
    gone: { url: "http://127.0.0.1:9/mcp", timeout: 2 },
    login: { url: oauth.url },
    key: { url: `${stat.base}/static`, headers: { Authorization: "Bearer wrong" } },
    broken: { command: "" },
  });
  const { agent: resolve, host } = await open(t, cwd);
  const agent = await resolve();
  assert.deepEqual(agent.callable.filter((s) => s.name.startsWith("mcp__")), []);
  const text = await section(agent);
  assert.ok(text.includes("- `gone` (`mcp__gone__`): not connected, failed"), text);
  assert.ok(text.includes("- `login` (`mcp__login__`): not connected, needs sign-in"), text);
  assert.ok(text.includes("- `key` (`mcp__key__`): not connected, needs credentials"), text);
  const list = Object.fromEntries(host.list().map((s) => [s.name, s]));
  assert.equal(list.login.error, "Server login needs sign-in: run `hpi mcp login login`.");
  assert.match(list.broken.error, /mcp\.json: mcpServers\.broken: /);
  for (const server of Object.values(list)) assert.ok(!JSON.stringify(server).includes("SECRET"), JSON.stringify(server));
});

test("callers decides who calls MCP tools, and the section drops the script guidance without scripts", async (t) => {
  const http = await fixture(t);
  const cwd = await workspace(t, { remote: { url: http.url } }, { mcp: { callers: ["model"] } });
  const { agent: resolve } = await open(t, cwd);
  const agent = await resolve();
  assert.deepEqual(agent.tools.find((s) => s.name === "mcp__remote__echo").callers, ["model"]);
  assert.ok((await section(agent)).startsWith("## MCP servers\n\nMCP tools are named `mcp__<server>__<tool>`.\n\n- `remote`"));
  const bad = await workspace(t, {}, { mcp: { callers: [] } });
  await assert.rejects(Runtime.open(join(bad, "session.sqlite"), { cwd: bad, desired: "running" }, createModels()),
    (error) => error.code === "invalid_config" && error.message.includes("mcp.callers"));
});

test("no mcp.json: no section, no tools; an unreadable one fails startup", async (t) => {
  const { agent: resolve } = await open(t, await workspace(t));
  const agent = await resolve();
  assert.equal(await section(agent), undefined);
  assert.equal(agent.callable.some((s) => s.name.startsWith("mcp__")), false);
  const bad = await workspace(t);
  await writeFile(join(bad, ".hpi", "mcp.json"), "{");
  await assert.rejects(Runtime.open(join(bad, "session.sqlite"), { cwd: bad, desired: "running" }, createModels()),
    (error) => error.code === "invalid_config" && error.message.includes("mcp.json"));
});

test("reload connects new and changed servers in the running harness, and closes removed ones", async (t) => {
  const http = await fixture(t);
  const cwd = await workspace(t, { local: { command: process.execPath, args: [STDIO] } });
  const { agent: resolve, host } = await open(t, cwd);
  assert.deepEqual((await resolve()).callable.filter((s) => s.name.startsWith("mcp__")).map((s) => s.name), ["mcp__local__where"]);
  await writeFile(join(cwd, ".hpi", "mcp.json"), JSON.stringify({ mcpServers: { remote: { url: http.url } } }));
  await host.reload();
  const agent = await resolve();
  assert.deepEqual(agent.callable.filter((s) => s.name.startsWith("mcp__")).map((s) => s.name).slice(0, 1), ["mcp__remote__echo"]);
  assert.ok(!(await section(agent)).includes("`local`"));
  assert.deepEqual(host.list().map((s) => s.name), ["remote"]);
});

test("a local extension named mcp replaces the built-in one, which never connects", async (t) => {
  const http = await fixture(t);
  const cwd = await workspace(t, { remote: { url: http.url } });
  await mkdir(join(cwd, ".hpi", "extensions"), { recursive: true });
  await writeFile(join(cwd, ".hpi", "extensions", "mcp.mjs"), `export default { name: "mcp" };`);
  const { agent: resolve, host } = await open(t, cwd);
  const agent = await resolve();
  assert.equal(host, undefined);
  assert.deepEqual(agent.extensions.map((e) => e.name), ["system-prompt", "workspace-agents", "skills", "coding-tools", "codemode", "mcp"]);
  assert.equal(await section(agent), undefined);
  assert.equal(http.requests.length, 0);
});

test("OAuth tokens in oauth.state are sent, refreshed after a 401, and saved back to mcp.json", async (t) => {
  const http = await fixture(t, { oauth: true });
  // Sign in as `hpi mcp login` will: the state lands in the entry's oauth.state.
  const store = memoryStore();
  const options = { serverUrl: http.url, store, settings: {}, clientName: "test", redirectUrl: "http://127.0.0.1:1/callback" };
  const started = await startMcpSignIn(options);
  const redirect = (await fetch(started.authorizationUrl, { redirect: "manual" })).headers.get("location");
  await completeMcpSignIn({ ...options, authorization: started, response: responseFromRedirectUrl(redirect, started) });
  const cwd = await workspace(t, { remote: { url: http.url, oauth: { state: store.state() } } });
  const { agent: resolve, host } = await open(t, cwd);
  const agent = await resolve();
  assert.deepEqual(host.list()[0].status, "connected");
  http.invalidateToken();
  assert.deepEqual((await call(agent, "mcp__remote__echo", { value: "b" })).structuredOutput, { value: "b" });
  assert.equal(http.refreshed, 1);
  const saved = (await mcpFile(cwd)).mcpServers.remote.oauth.state;
  assert.equal(saved.tokens.access_token, `SECRET_ACCESS_${http.issued}`);
  assert.equal((await stat(join(cwd, ".hpi", "mcp.json"))).mode & 0o777, 0o600);
  // A token write is not a configuration change: the server keeps its connection.
  const sessions = http.requests.filter((r) => r.message.method === "initialize").length;
  await host.reload();
  assert.equal(http.requests.filter((r) => r.message.method === "initialize").length, sessions);
});

test("client credentials request a token, keep it in oauth.state, and send it", async (t) => {
  const http = await fixture(t, { oauth: true, clientCredentials: true });
  const cwd = await workspace(t, { machine: { url: http.url, oauth: {
    grantType: "client_credentials", clientId: "fixture-client", clientSecret: "SECRET_CLIENT", tokenUrl: `${http.base}/token`,
  } } });
  const { host } = await open(t, cwd);
  assert.equal(host.list()[0].status, "connected", host.list()[0].error);
  assert.equal(http.tokenRequests[0].params.grant_type, "client_credentials");
  const saved = (await mcpFile(cwd)).mcpServers.machine.oauth.state.clientCredentials;
  assert.equal(saved.accessToken, "SECRET_ACCESS_1");
  assert.equal(saved.clientSecret, undefined);
});

test("headersCommand adds the headers it prints, and runs again after a 401", async (t) => {
  const http = await fixture(t);
  const cwd = await workspace(t, { keyed: { url: `${http.base}/static`, headersCommand: "node .hpi/headers.mjs" } });
  // The first run prints a stale key, later runs the current one.
  await writeFile(join(cwd, ".hpi", "headers.mjs"), `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    const runs = existsSync("runs") ? Number(readFileSync("runs", "utf8")) : 0;
    writeFileSync("runs", String(runs + 1));
    process.stdout.write(JSON.stringify({ Authorization: runs ? "Bearer SECRET_API_KEY" : "Bearer stale" }));
  `);
  const { host } = await open(t, cwd);
  assert.equal(host.list()[0].status, "connected", host.list()[0].error);
  assert.deepEqual(http.requests.slice(0, 2).map((r) => r.authorization), ["Bearer stale", "Bearer SECRET_API_KEY"]);
  assert.equal(await readFile(join(cwd, "runs"), "utf8"), "2");
});

test("reconnect replaces a server's connection", async (t) => {
  const http = await fixture(t, { sessions: true });
  const cwd = await workspace(t, { remote: { url: http.url } });
  const { host } = await open(t, cwd);
  assert.equal(http.sessions, 1);
  assert.equal((await host.reconnect("remote")).status, "connected");
  assert.equal(http.sessions, 2);
});

test("the probe sends again a request that got no answer, and says why when the second fails too", async (t) => {
  const { probe } = await import("../dist/daemon/builtins/mcp/manage.js");
  const server = await mcpServer({ oauth: true });
  t.after(() => server.close());
  const entry = { kind: "http", name: "remote", url: server.url, rawUrl: server.url, headers: {}, enabled: true };
  const signal = new AbortController().signal;
  const dropped = () => new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
  let attempts = 0;
  const once = (input, init) => (init?.method === "POST" && ++attempts === 1 ? Promise.reject(dropped()) : fetch(input, init));
  assert.equal((await probe(entry, signal, once)).kind, "oauth");
  assert.equal(attempts, 2);
  const never = () => Promise.reject(dropped());
  assert.deepEqual(await probe(entry, signal, never), { kind: "failed", error: "Server remote did not answer: fetch failed (UND_ERR_SOCKET)" });
});

test("the section adds a server's description to its line and its instructions after the list, cut at 4 KB", async (t) => {
  const tracker = await fixture(t, { description: "Find and manage\n  fictional issues.", instructions: "Send real newlines, not \\n." });
  const notes = await fixture(t, { instructions: `${"é".repeat(3000)}TAIL` });
  const cwd = await workspace(t, {
    tracker: { url: tracker.url },
    notes: { url: notes.url },
    broken: { url: `${tracker.base}/broken-missing` },
  });
  const { agent: resolve } = await open(t, cwd);
  const text = await section(await resolve());
  const [list, ...blocks] = text.split("\n\n### ");
  assert.match(list, /^- `tracker` \(`mcp__tracker__`, 4 tools\): fixture\. Find and manage fictional issues\.$/m);
  assert.match(list, /^- `notes` \(`mcp__notes__`, 4 tools\): fixture$/m);
  assert.match(list, /^- `broken` \(`mcp__broken__`\): not connected, failed$/m);
  assert.deepEqual(blocks.map((b) => b.split("\n")[0]), ["Instructions from `notes`", "Instructions from `tracker`"]);
  assert.equal(blocks[1], "Instructions from `tracker`\n\nSend real newlines, not \\n.");
  const cut = blocks[0].split("\n\n")[1];
  assert.equal(cut, "é".repeat(2048));
  assert.ok(blocks[0].endsWith("\n\n(Cut: the server's instructions are longer than 4 KB.)"));
});
