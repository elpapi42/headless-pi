import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "../../packages/sdk/dist/index.js";
import { mcpServer } from "../../packages/sdk/test/fixtures/mcp-http.mjs";
import worker from "../../packages/oauth/src/index.js";

const STDIO = fileURLToPath(new URL("../../packages/sdk/test/fixtures/mcp-stdio.mjs", import.meta.url));
const CLI = fileURLToPath(new URL("../../packages/cli/dist/main.js", import.meta.url));

/**
 * A minimal MCP server for what the shared fixture does not do: with `key`, it wants that bearer key and publishes no
 * OAuth metadata; with `device`, it has an authorization server that offers only the device grant.
 */
async function smallServer({ key, device } = {}) {
  let base;
  let approved = false;
  const tokens = new Set();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, base);
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };
    if (device && url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return json(200, { resource: `${base}/mcp`, authorization_servers: [base] });
    if (device && url.pathname === "/.well-known/oauth-authorization-server")
      return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
        device_authorization_endpoint: `${base}/device`, registration_endpoint: `${base}/register`, response_types_supported: ["code"] });
    if (url.pathname === "/register") return json(201, { ...JSON.parse(body), client_id: "device-client" });
    if (url.pathname === "/device") return json(200, { device_code: "DEV", user_code: "ABCD-EFGH", verification_uri: `${base}/verify`, expires_in: 60, interval: 1 });
    if (url.pathname === "/verify") { approved = true; return json(200, {}); }
    if (url.pathname === "/token") {
      const params = new URLSearchParams(body);
      if (params.get("grant_type") !== "urn:ietf:params:oauth:grant-type:device_code" || params.get("client_id") !== "device-client")
        return json(400, { error: "invalid_grant" });
      if (!approved) return json(400, { error: "authorization_pending" });
      tokens.add("SECRET_DEVICE_TOKEN");
      return json(200, { access_token: "SECRET_DEVICE_TOKEN", token_type: "Bearer", expires_in: 3600, refresh_token: "SECRET_DEVICE_REFRESH" });
    }
    if (url.pathname !== "/mcp") return json(404, {});
    if (req.method !== "POST") { res.writeHead(405); return res.end(); }
    const authorized = key ? req.headers.authorization === `Bearer ${key}` : tokens.has(req.headers.authorization?.slice(7));
    if (!authorized)
      return json(401, { error: "unauthorized" }, device ? { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` } : {});
    const message = JSON.parse(body);
    if (message.id === undefined) { res.writeHead(202); return res.end(); }
    const reply = (result) => json(200, { jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize")
      return reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "small", version: "1" } });
    if (message.method === "tools/list") return reply({ tools: [{ name: "ping", inputSchema: { type: "object" } }] });
    return reply({});
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${server.address().port}`;
  return { url: `${base}/mcp`, close: () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); } };
}

/** A person at the terminal: answers prompts from `answers` by type, opens sign-in addresses, approves device codes. */
function person(answers = {}) {
  const seen = { prompts: [], events: [] };
  return {
    seen,
    notify(event) {
      seen.events.push(event);
      // The fixture's authorization endpoint redirects to the daemon's loopback callback at once.
      if (event.type === "auth_url") void fetch(event.url).then((r) => r.text()).catch(() => {});
      if (event.type === "device_code") void fetch(event.verificationUri).catch(() => {});
    },
    async prompt(prompt) {
      seen.prompts.push(prompt.type === "select" ? `${prompt.type}:${prompt.message}` : prompt.type);
      if (prompt.type === "manual_code")
        // Nothing to paste: the browser reached the daemon, which cancels this prompt.
        return new Promise((_, reject) => prompt.signal.addEventListener("abort", () => reject(new Error("cancelled"))));
      const answer = answers[prompt.type];
      return Array.isArray(answer) ? answer.shift() : answer;
    },
  };
}

test("hpi mcp adds, signs in, lists, reconnects, logs out and removes servers through the daemon", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-mcp-int-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const workspace = join(directory, "project");
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const oauth = await mcpServer({ oauth: true });
  const keyed = await smallServer({ key: "SECRET_KEY" });
  const device = await smallServer({ device: true });
  let server;
  let client;
  t.after(async () => {
    await client?.close();
    await server?.close();
    await Promise.all([oauth.close(), keyed.close(), device.close()]);
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  await (await import("node:fs/promises")).mkdir(workspace, { recursive: true });
  server = await Server.open(join(directory, "state"), { models });
  client = await connect();
  const file = async () => JSON.parse(await readFile(join(workspace, ".hpi", "mcp.json"), "utf8"));

  // Servers belong to a harness, which must be registered but need not run: the file is its directory's.
  await assert.rejects(client.mcp.list(workspace), (error) => error.code === "harness_not_found");
  await client.harnesses.start(workspace, { name: "mcp-test" });
  await client.harnesses.stop("mcp-test");

  // OAuth: the server answers 401 with resource metadata; the daemon registers a client and signs in on loopback.
  const browser = person();
  const added = await client.mcp.add("mcp-test", "tracker", { url: oauth.url }, browser);
  assert.equal(added.status, "connected", added.error);
  assert.deepEqual([added.tools, added.auth, added.signedIn, added.title], [4, "oauth", true, "fixture"]);
  assert.deepEqual(browser.seen.events.map((e) => e.type), ["auth_url"]);
  assert.equal(oauth.registrations[0].client_name, "Headless Pi");
  assert.equal((await file()).mcpServers.tracker.oauth.state.tokens.access_token, `SECRET_ACCESS_${oauth.issued}`);
  assert.equal((await stat(join(workspace, ".hpi", "mcp.json"))).mode & 0o777, 0o600);

  // A key: 401 without OAuth metadata; the daemon asks for the header, the scheme and the key.
  const typing = person({ text: "", select: "Bearer ", secret: "SECRET_KEY" });
  const key = await client.mcp.add("mcp-test", "search", { url: keyed.url }, typing);
  assert.equal(key.status, "connected", key.error);
  assert.deepEqual(typing.seen.prompts, ["text", "select:Scheme", "secret"]);
  assert.deepEqual((await file()).mcpServers.search.headers, { Authorization: "Bearer SECRET_KEY" });
  assert.equal(key.auth, "headers");

  // Device code: the person approves elsewhere while the daemon polls.
  const away = person();
  const viaDevice = await client.mcp.add("mcp-test", "remote", { url: device.url }, away, { device: true });
  assert.equal(viaDevice.status, "connected", viaDevice.error);
  assert.deepEqual(away.seen.events.map((e) => [e.type, e.userCode]), [["device_code", "ABCD-EFGH"]]);
  assert.equal((await file()).mcpServers.remote.oauth.state.tokens.refresh_token, "SECRET_DEVICE_REFRESH");

  // No dynamic registration and no metadata documents: the person registers an app and enters its client ID.
  const manual = await mcpServer({ oauth: true, registration: false });
  t.after(() => manual.close());
  const port = await new Promise((done) => { const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => done(port)); }); });
  const registering = person({ text: "my-client", secret: "" });
  const app = await client.mcp.add("mcp-test", "manual", { url: manual.url, oauth: { callbackPort: port } }, registering);
  assert.equal(app.status, "connected", app.error);
  assert.deepEqual(registering.seen.prompts.slice(0, 2), ["text", "secret"]);
  assert.match(registering.seen.events[0].message, new RegExp(`redirect URI http://127\\.0\\.0\\.1:${port}/callback`));
  assert.equal((await file()).mcpServers.manual.oauth.clientId, "my-client");
  assert.ok((await file()).mcpServers.manual.oauth.state.tokens.access_token);
  await client.mcp.remove("mcp-test", "manual");

  // Client ID Metadata Documents: the authorization server resolves Headless Pi's client ID through the published Worker's
  // code, with one document for servers that send `iss` and one per server for those that do not.
  for (const iss of [true, false]) {
    const documented = await mcpServer({ oauth: true, registration: false, iss, tokenLifetime: 1,
      cimd: (url) => worker.fetch(new Request(url)) });
    t.after(() => documented.close());
    const signed = await client.mcp.add("mcp-test", "documented", { url: documented.url }, person());
    assert.equal(signed.status, "connected", signed.error);
    const [document] = documented.documents;
    assert.equal(documented.documents.length, 1);
    assert.match(document.client_id, iss ? /^https:\/\/hpi\.elpapi42\.com\/oauth\/client\.json$/ : /^https:\/\/hpi\.elpapi42\.com\/oauth\/[A-Za-z0-9_-]{12}\/client\.json$/);
    // The client ID is not stored but derived again, so refreshes must use the same one.
    await new Promise((done) => setTimeout(done, 1100));
    assert.deepEqual((await client.mcp.reconnect("mcp-test", "documented")).map((s) => s.status), ["connected"]);
    assert.ok(documented.refreshed > 0);
    assert.deepEqual(documented.tokenRequests.map((r) => [r.params.grant_type, r.params.client_id]),
      [["authorization_code", document.client_id], ...Array(documented.refreshed).fill(["refresh_token", document.client_id])]);
    await client.mcp.remove("mcp-test", "documented");
  }

  // A server that answers without a token but publishes OAuth metadata offers sign-in; skipping keeps it open.
  const open = await mcpServer();
  t.after(() => open.close());
  const choosing = person({ select: "skip" });
  const free = await client.mcp.add("mcp-test", "open", { url: open.url }, choosing);
  assert.deepEqual([free.status, free.signedIn], ["connected", false]);
  assert.deepEqual(choosing.seen.prompts, ["select:open works without signing in, and also offers sign-in"]);
  await client.mcp.remove("mcp-test", "open");

  // The harness, once it runs, picks up a server added with the CLI. It starts without waiting for its servers, which
  // are connecting at first.
  await client.harnesses.start("mcp-test");
  let listed = await client.mcp.list("mcp-test");
  for (let i = 0; i < 100 && listed.some((s) => s.status === "connecting"); i++) {
    await new Promise((done) => setTimeout(done, 100));
    listed = await client.mcp.list("mcp-test");
  }
  assert.deepEqual(listed.map((s) => [s.name, s.status]), [["remote", "connected"], ["search", "connected"], ["tracker", "connected"]]);
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, "--json", "mcp", "add", "local", "-h", "mcp-test", "--", process.execPath, STDIO],
    { env: process.env, timeout: 20000 });
  assert.deepEqual(JSON.parse(stdout).status, "connected");
  assert.deepEqual((await client.mcp.list("mcp-test")).find((s) => s.name === "local").tools, 1);
  const human = await promisify(execFile)(process.execPath, [CLI, "mcp", "list", "-h", "mcp-test"], { env: process.env, timeout: 20000 });
  assert.match(human.stdout, /local\s+.*\s+none\s+connected\s+1/);
  assert.ok(!human.stdout.includes("SECRET"), human.stdout);

  // Saving the same name twice is refused; logout forgets tokens and the running harness needs sign-in again.
  await assert.rejects(client.mcp.add("mcp-test", "local", { command: "x" }, person()), (error) => error.code === "mcp_server_exists");
  const out = await client.mcp.logout("mcp-test", "tracker");
  assert.deepEqual([out.signedIn, out.status], [false, "needs-login"]);
  assert.equal((await file()).mcpServers.tracker.oauth, undefined);
  const back = await client.mcp.login("mcp-test", "tracker", person());
  assert.deepEqual([back.signedIn, back.status], [true, "connected"]);
  assert.deepEqual((await client.mcp.reconnect("mcp-test", "search")).map((s) => s.status), ["connected"]);

  // describe sets the entry's one line, which the running harness's namespace takes; an empty text removes it.
  const described = await client.mcp.describe("mcp-test", "remote", "  Fictional values,\n echoed back.  ");
  assert.deepEqual([described.description, described.status], ["Fictional values, echoed back.", "connected"]);
  assert.equal((await file()).mcpServers.remote.description, "Fictional values, echoed back.");
  const cli = await promisify(execFile)(process.execPath, [CLI, "mcp", "describe", "remote", "", "-h", "mcp-test"], { env: process.env, timeout: 20000 });
  assert.match(cli.stdout, /^Described MCP server remote: connected/);
  assert.equal((await file()).mcpServers.remote.description, undefined);
  await assert.rejects(client.mcp.describe("mcp-test", "missing", "x"), (error) => error.code === "mcp_server_not_found");
  assert.deepEqual(await client.mcp.remove("mcp-test", "search"), { name: "search", removed: true });
  assert.deepEqual((await client.mcp.list("mcp-test")).map((s) => s.name), ["local", "remote", "tracker"]);
  await assert.rejects(client.mcp.login("mcp-test", "local", person()), (error) => error.code === "mcp_no_login");
  await assert.rejects(client.mcp.list(join(directory, "missing")), (error) => error.code === "harness_not_found");
});
