import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createModels } from "@earendil-works/pi-ai";
import { connect, daemonToken, startDaemon } from "../../packages/sdk/dist/index.js";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { discoveryFile } from "../../packages/sdk/dist/paths.js";
import { checkListen, normalizeSecurity, tokenFile, writeToken } from "../../packages/sdk/dist/security.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

/** One request with full control of its headers, `Host` included. */
function call(base, path, { method = "GET", headers = {}, body } = {}) {
  const url = new URL(base + path);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: url.hostname, port: url.port, path: url.pathname + url.search, method, headers },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: response.statusCode, headers: response.headers, body: text ? JSON.parse(text) : null });
        });
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}
async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "hpi-security-"));
  const keys = ["XDG_RUNTIME_DIR", "HPI_URL", "HPI_TOKEN"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  delete process.env.HPI_URL;
  delete process.env.HPI_TOKEN;
  const project = join(directory, "project");
  await mkdir(project);
  const state = join(directory, "state");
  const servers = [];
  const open = async (options = {}) => {
    const server = await Server.open(state, { models: createModels(), listen: "127.0.0.1:0", ...options });
    servers.push(server);
    return server;
  };
  t.after(async () => {
    for (const server of servers) await server.close().catch(() => {});
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, project, state, open };
}

test("a daemon on loopback answers only to loopback Host names and allowed hosts, and web pages only from allowed origins", { timeout: 30000 }, async (t) => {
  const { open } = await setup(t);
  const server = await open({ allowOrigins: ["https://app.example.com"], allowHosts: ["hpi.example.com", "tunnel.example.com:8443"] });
  const base = server.url;
  const port = new URL(base).port;
  const host = (value) => call(base, "/v1/health", { headers: { host: value } });

  // Host: what curl, the CLI and the SDK send passes; a domain pointed at this machine (DNS rebinding) does not.
  assert.equal((await call(base, "/v1/health")).status, 200);
  for (const value of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`, `[::1]:${port}`, "127.0.0.1", "hpi.example.com", "hpi.example.com:9999", "tunnel.example.com:8443"])
    assert.equal((await host(value)).status, 200, value);
  for (const value of ["evil.example", `evil.example:${port}`, "tunnel.example.com", "tunnel.example.com:1", "127.0.0.1.evil.example", "localhost.evil.example", "not a host"]) {
    const refused = await host(value);
    assert.equal(refused.status, 403, value);
    assert.equal(refused.body.error.code, "forbidden_host");
    assert.equal(refused.headers["hpi-instance"], undefined);
  }
  // A refused Host is refused on every route and method, before anything is read.
  assert.equal((await call(base, "/v1/harness/start", { method: "POST", headers: { host: "evil.example", "content-type": "application/json" }, body: "{}" })).status, 403);

  // Origin: a browser names the page's origin; only an allowed one passes, and it gets the CORS headers.
  const foreign = await call(base, "/v1/harness/list", { headers: { origin: "https://evil.example" } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.error.code, "forbidden_origin");
  assert.equal(foreign.headers["access-control-allow-origin"], undefined);
  for (const origin of ["null", "http://app.example.com", "https://app.example.com:444", `http://127.0.0.1:${port}`, "http://localhost:3000"])
    assert.equal((await call(base, "/v1/health", { headers: { origin } })).body.error.code, "forbidden_origin", origin);
  const post = await call(base, "/v1/harness/stop?harness=x", { method: "POST", headers: { origin: "https://evil.example", "content-type": "text/plain" }, body: "{}" });
  assert.equal(post.body.error.code, "forbidden_origin");
  const allowed = await call(base, "/v1/harness/list", { headers: { origin: "https://app.example.com" } });
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.body, []);
  assert.equal(allowed.headers["access-control-allow-origin"], "https://app.example.com");
  assert.equal(allowed.headers.vary, "Origin");
  assert.equal(allowed.headers["access-control-expose-headers"], "hpi-instance");
  assert.equal(allowed.headers["hpi-instance"], server.instanceId);
  const failed = await call(base, "/v1/nope", { headers: { origin: "https://app.example.com" } });
  assert.equal(failed.status, 404);
  assert.equal(failed.headers["access-control-allow-origin"], "https://app.example.com");

  // Preflight: answered for an allowed origin, refused for any other; without an Origin it is just a wrong method.
  const preflight = await call(base, "/v1/send?harness=x&conversation=1", {
    method: "OPTIONS",
    headers: { origin: "https://app.example.com", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.body, null);
  assert.equal(preflight.headers["access-control-allow-origin"], "https://app.example.com");
  assert.equal(preflight.headers["access-control-allow-methods"], "GET, POST");
  assert.match(preflight.headers["access-control-allow-headers"], /authorization, content-type, last-event-id, hpi-instance/);
  const refused = await call(base, "/v1/send", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers["access-control-allow-origin"], undefined);
  assert.equal((await call(base, "/v1/harness/list", { method: "OPTIONS" })).status, 405);

  // The daemon reports who may call it, never a token.
  const health = (await call(base, "/v1/health")).body;
  assert.equal(health.requireToken, false);
  assert.deepEqual(health.allowOrigins, ["https://app.example.com"]);
  assert.deepEqual(health.allowHosts, ["hpi.example.com", "tunnel.example.com:8443"]);
  assert.equal(JSON.parse(await readFile(discoveryFile(), "utf8")).token, undefined);
  // The SDK and the CLI are not affected.
  const client = await connect();
  assert.deepEqual(await client.harnesses.list(), []);
  await client.close();
});

test("settings are validated, and an address beyond this machine needs the token or an explicit choice", { timeout: 30000 }, async (t) => {
  const { open, state } = await setup(t);
  await assert.rejects(open({ listen: "0.0.0.0:0" }), (error) => error.code === "insecure_listen" && /--require-token/.test(error.message));
  await assert.rejects(open({ listen: "192.0.2.1:0" }), (error) => error.code === "insecure_listen");
  await assert.rejects(open({ listen: "[::]:0" }), (error) => error.code === "insecure_listen");
  // Refused before the daemon touches its state.
  await assert.rejects(stat(join(state, "data.mdb")));
  assert.doesNotThrow(() => checkListen("0.0.0.0", normalizeSecurity({ insecure: true })));
  assert.doesNotThrow(() => checkListen("0.0.0.0", normalizeSecurity({ requireToken: true })));
  for (const host of ["127.0.0.1", "127.8.9.10", "localhost", "::1", "[::1]"])
    assert.doesNotThrow(() => checkListen(host, normalizeSecurity()), host);
  for (const allowOrigins of [["app.example.com"], ["https://app.example.com/path"], ["https://app.example.com?x=1"], ["ftp://app.example.com"], ["*"], ["null"], [5]])
    await assert.rejects(open({ allowOrigins }), (error) => error.code === "invalid_origin", String(allowOrigins));
  for (const allowHosts of [["https://hpi.example.com"], ["bad host"], ["hpi.example.com/path"], [""], ["*"]])
    await assert.rejects(open({ allowHosts }), (error) => error.code === "invalid_host", String(allowHosts));
  await assert.rejects(open({ requireToken: "yes" }), (error) => error.code === "invalid_argument");
  assert.deepEqual(normalizeSecurity({ allowOrigins: ["HTTPS://App.Example.com:443/", "https://app.example.com"], allowHosts: ["HPI.example.com"] }), {
    requireToken: false,
    insecure: false,
    allowOrigins: ["https://app.example.com"],
    allowHosts: ["hpi.example.com"],
  });

  // Beyond loopback the token protects the daemon, so it answers to whatever name reaches it.
  const server = await open({ listen: "0.0.0.0:0", requireToken: true });
  const token = JSON.parse(await readFile(discoveryFile(), "utf8")).token;
  const named = await call(server.url, "/v1/health", { headers: { host: "anything.example", authorization: `Bearer ${token}` } });
  assert.equal(named.status, 200);
  assert.equal((await call(server.url, "/v1/health", { headers: { host: "anything.example" } })).status, 401);
  // A web page is still refused there, token or not.
  assert.equal((await call(server.url, "/v1/health", { headers: { origin: "https://evil.example", authorization: `Bearer ${token}` } })).status, 403);
});

test("a required token guards every route; local clients find it, remote ones are given it, and it never leaves for another address", { timeout: 60000 }, async (t) => {
  const { open, state, project } = await setup(t);
  let server = await open({ requireToken: true, allowOrigins: ["https://app.example.com"] });
  const base = server.url;
  const file = tokenFile(state);
  const token = (await readFile(file, "utf8")).trim();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const discovery = JSON.parse(await readFile(discoveryFile(), "utf8"));
  assert.equal(discovery.token, token);
  assert.equal((await stat(discoveryFile())).mode & 0o777, 0o600);

  // Every route, health included; the answer never carries the token or the instance.
  for (const [method, path] of [["GET", "/v1/health"], ["GET", "/v1/harness/list"], ["POST", "/v1/harness/stop?harness=x"], ["GET", "/v1/watch?harness=x"], ["GET", "/v1/nope"]]) {
    const missing = await call(base, path, { method });
    assert.equal(missing.status, 401, path);
    assert.equal(missing.body.error.code, "unauthorized");
    assert.equal(missing.headers["www-authenticate"], "Bearer");
    assert.equal(missing.headers["hpi-instance"], undefined);
    assert.ok(!JSON.stringify(missing.body).includes(token));
  }
  for (const authorization of [`Bearer ${token}x`, `Bearer ${token.slice(0, -1)}`, "Bearer", "Bearer  ", `Basic ${token}`, token, `Bearer ${token} extra`])
    assert.equal((await call(base, "/v1/health", { headers: { authorization } })).status, 401, authorization);
  const ok = await call(base, "/v1/health", { headers: { authorization: `Bearer ${token}` } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.requireToken, true);
  assert.ok(!JSON.stringify(ok.body).includes(token));
  assert.equal((await call(base, "/v1/health", { headers: { authorization: `bearer ${token}` } })).status, 200);
  // A browser app: its preflight carries no token, and it can read why a request was refused.
  assert.equal((await call(base, "/v1/health", { method: "OPTIONS", headers: { origin: "https://app.example.com", "access-control-request-method": "GET" } })).status, 204);
  const unauthorized = await call(base, "/v1/health", { headers: { origin: "https://app.example.com" } });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers["access-control-allow-origin"], "https://app.example.com");

  // The SDK on this machine needs no setup, whatever HPI_TOKEN says, and streams carry the token too.
  process.env.HPI_TOKEN = "a-token-for-some-other-daemon";
  const local = await connect();
  const harness = await local.harnesses.start(project);
  const seen = [];
  for await (const activity of await local.watch(harness.id, { from: "start", follow: false })) seen.push(activity);
  assert.deepEqual(seen, []);
  assert.equal((await local.health()).requireToken, true);
  await local.close();
  delete process.env.HPI_TOKEN;

  // A daemon named by address gets only a token that was given for it.
  await assert.rejects(connect({ url: base }), (error) => error.code === "unauthorized");
  await assert.rejects(connect({ url: base, token: token + "x" }), (error) => error.code === "unauthorized");
  await assert.rejects(connect({ url: base, token: "has space" }), (error) => error.code === "invalid_token");
  const given = await connect({ url: base, token });
  assert.equal((await given.harnesses.list()).length, 1);
  await given.close();
  process.env.HPI_URL = base;
  await assert.rejects(connect(), (error) => error.code === "unauthorized");
  process.env.HPI_TOKEN = token;
  const fromEnvironment = await connect();
  assert.equal((await fromEnvironment.harnesses.list()).length, 1);
  await fromEnvironment.close();
  delete process.env.HPI_URL;
  delete process.env.HPI_TOKEN;
  const received = [];
  const other = createServer((request, response) => {
    received.push(request.headers.authorization);
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise((done) => other.listen(0, "127.0.0.1", done));
  t.after(() => other.close());
  const elsewhere = await connect({ url: `http://127.0.0.1:${other.address().port}` });
  await elsewhere.close();
  assert.deepEqual(received, [undefined]);

  // The CLI: nothing to set up locally; --url needs --token or HPI_TOKEN.
  const environment = { ...process.env };
  const run = (args, extra = {}) => execute(process.execPath, [cli, ...args], { env: { ...environment, ...extra } });
  assert.equal(JSON.parse((await run(["--json", "harness", "list"])).stdout).length, 1);
  assert.equal((await run(["daemon", "token"])).stdout, token + "\n");
  assert.deepEqual(JSON.parse((await run(["--json", "daemon", "token"])).stdout), { token, rotated: false });
  const status = (await run(["daemon", "status"])).stdout;
  assert.match(status, /Token: required/);
  assert.match(status, /Allowed web origins: https:\/\/app\.example\.com/);
  assert.ok(!status.includes(token));
  await assert.rejects(run(["--url", base, "harness", "list"]), (error) => /Error \[unauthorized\]/.test(error.stderr) && /HPI_TOKEN or pass --token/.test(error.stderr));
  assert.equal(JSON.parse((await run(["--json", "--url", base, "--token", token, "harness", "list"])).stdout).length, 1);
  assert.equal(JSON.parse((await run(["--json", "harness", "list"], { HPI_URL: base, HPI_TOKEN: token })).stdout).length, 1);

  // The token is kept across restarts, and a new one replaces it at the next start.
  await server.close();
  await assert.rejects(readFile(discoveryFile(), "utf8"));
  server = await open({ requireToken: true });
  assert.equal(JSON.parse(await readFile(discoveryFile(), "utf8")).token, token);
  await server.close();
  const next = await writeToken(state);
  assert.notEqual(next, token);
  server = await open({ requireToken: true });
  assert.equal((await call(server.url, "/v1/health", { headers: { authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await call(server.url, "/v1/health", { headers: { authorization: `Bearer ${next}` } })).status, 200);
  const again = await connect();
  assert.equal((await again.harnesses.list()).length, 1);
  await again.close();
  await server.close();
  // Without the requirement the saved token is not used, and nothing local sends one.
  server = await open();
  assert.equal(JSON.parse(await readFile(discoveryFile(), "utf8")).token, undefined);
  assert.equal((await call(server.url, "/v1/health")).status, 200);
  await assert.rejects(daemonToken(), (error) => error.code === "token_not_required");
  await server.close();
  // A token file that others can read, or that holds no token, stops the daemon instead of being used.
  await writeFile(file, "short\n", { mode: 0o600 });
  await assert.rejects(open({ requireToken: true }), (error) => error.code === "invalid_token");
  await rm(file);
  await writeFile(file, next + "\n", { mode: 0o644 });
  await assert.rejects(open({ requireToken: true }), (error) => error.code === "unsafe_token");
});

test("daemon start saves who may call the daemon in its service, keeps what is not given again, and the token rotates", { timeout: 60000 }, async (t) => {
  const { directory, state, open } = await setup(t);
  const keys = ["XDG_CONFIG_HOME", "PATH", "HPI_CONTROL_LOG", "HPI_CONTROL_STATE", "HPI_CONTROL_PID"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.XDG_CONFIG_HOME = join(directory, "config");
  process.env.HPI_CONTROL_LOG = join(directory, "commands.jsonl");
  process.env.HPI_CONTROL_STATE = join(directory, "service.json");
  process.env.HPI_CONTROL_PID = String(process.pid);
  const bin = join(directory, "bin");
  await mkdir(bin);
  process.env.PATH = bin + ":" + process.env.PATH;
  // A stand-in for systemd: it records the commands and reports this process as the service's.
  const script = `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2); const program = path.basename(process.argv[1]);
fs.appendFileSync(process.env.HPI_CONTROL_LOG, JSON.stringify({program,args})+'\\n');
if(program==='loginctl') {console.log('yes'); process.exit(0);}
const file = path.join(process.env.XDG_CONFIG_HOME,'systemd/user/hpi.service');
let state = {LoadState:'not-found',ActiveState:'inactive',MainPID:'0',FragmentPath:'',UnitFileState:''};
try {state=JSON.parse(fs.readFileSync(process.env.HPI_CONTROL_STATE,'utf8'));} catch {}
if(args.includes('daemon-reload')) {state.LoadState=fs.existsSync(file)?'loaded':'not-found'; state.FragmentPath=fs.existsSync(file)?file:'';}
if(args.includes('enable') || args.includes('restart')) {state.UnitFileState='enabled'; state.ActiveState='active'; state.MainPID=process.env.HPI_CONTROL_PID;}
fs.writeFileSync(process.env.HPI_CONTROL_STATE,JSON.stringify(state));
if(args.includes('show')) {
  for(const [key,value] of Object.entries(state)) console.log(key+'='+value);
  if(state.LoadState==='not-found') process.exit(4);
}
`;
  for (const program of ["systemctl", "loginctl"]) await writeFile(join(bin, program), script, { mode: 0o755 });
  const file = join(directory, "config", "systemd", "user", "hpi.service");
  const unit = () => readFile(file, "utf8");
  const commands = async () => (await readFile(process.env.HPI_CONTROL_LOG, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const run = (...args) => execute(process.execPath, [cli, "daemon", ...args], { env: process.env });
  let server = await open({ requireToken: true });
  const token = JSON.parse(await readFile(discoveryFile(), "utf8")).token;

  // Refused before the service is written: systemd would restart a daemon that refuses to start, forever.
  await assert.rejects(startDaemon({ stateDir: state, listen: "0.0.0.0:24999" }), (error) => error.code === "insecure_listen");
  await assert.rejects(startDaemon({ stateDir: state, allowOrigins: ["https://app.example.com/path"] }), (error) => error.code === "invalid_origin");
  await assert.rejects(startDaemon({ stateDir: state, allowHosts: ["bad host"] }), (error) => error.code === "invalid_host");
  await assert.rejects(startDaemon({ stateDir: state, token: "x" }), (error) => error.code === "invalid_argument");
  await assert.rejects(unit());
  await assert.rejects(daemonToken({ rotate: true }), (error) => error.code === "token_not_required");

  // Without settings the service is what it was before them.
  await startDaemon({ stateDir: state, listen: "127.0.0.1:24999" });
  const plain = await unit();
  assert.ok(!/RequireToken|Insecure|AllowOrigin|AllowHost|--require-token|--insecure|--allow/.test(plain));
  assert.match(plain, /--listen "127\.0\.0\.1:24999"\n/);
  await assert.rejects(daemonToken({ rotate: true }), (error) => error.code === "token_not_required");

  const info = await startDaemon({ requireToken: true, allowOrigins: ["https://app.example.com", "http://localhost:5173/"], allowHosts: ["hpi.example.com"] });
  assert.equal(info.requireToken, true);
  const secured = await unit();
  assert.match(secured, /^# RequireToken: yes$/m);
  assert.match(secured, /^# AllowOrigin: https:\/\/app\.example\.com\n# AllowOrigin: http:\/\/localhost:5173$/m);
  assert.match(secured, /^# AllowHost: hpi\.example\.com$/m);
  assert.match(secured, /--listen "127\.0\.0\.1:24999" --require-token --allow-origin "https:\/\/app\.example\.com" --allow-origin "http:\/\/localhost:5173" --allow-host "hpi\.example\.com"\n/);
  assert.ok(!secured.includes(token));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  // The real systemd parser accepts the unit.
  await execute("/usr/bin/systemd-analyze", ["--user", "verify", file], { env: { ...process.env, PATH: previous.PATH } });

  // What is not given again is kept, by the SDK and by the CLI.
  await startDaemon();
  assert.equal(await unit(), secured);
  assert.match((await run("start")).stdout, /Daemon is ready[^]*Token: required \(show it with: hpi daemon token\)\n$/);
  assert.equal(await unit(), secured);
  // With the token, an address beyond this machine is accepted; taking the token away from it is not.
  await run("start", "--listen", "0.0.0.0:24999");
  assert.match(await unit(), /--listen "0\.0\.0\.0:24999" --require-token /);
  await assert.rejects(run("start", "--no-require-token"), (error) => /Error \[insecure_listen\]/.test(error.stderr) && /Add --require-token, or --insecure/.test(error.stderr));
  assert.match(await unit(), /^# RequireToken: yes$/m);
  await run("start", "--no-require-token", "--insecure", "--no-allow-origin", "--allow-host", "a.example.com", "--allow-host", "b.example.com:8443");
  const open24999 = await unit();
  assert.match(open24999, /^# Insecure: yes\n# AllowHost: a\.example\.com\n# AllowHost: b\.example\.com:8443$/m);
  assert.ok(!/RequireToken|AllowOrigin/.test(open24999));
  assert.match(open24999, /--listen "0\.0\.0\.0:24999" --insecure --allow-host "a\.example\.com" --allow-host "b\.example\.com:8443"\n/);
  await run("start", "--listen", "127.0.0.1:24999", "--no-insecure", "--no-allow-host");
  assert.equal(await unit(), plain);

  // The token: shown from the running daemon, or from the state directory while it is down; rotated on request.
  await run("start", "--require-token");
  assert.deepEqual(await daemonToken(), { token, rotated: false });
  await server.close();
  assert.deepEqual(await daemonToken(), { token, rotated: false });
  server = await open({ requireToken: true });
  const offset = (await commands()).length;
  const rotated = JSON.parse((await run("token", "--rotate", "--json")).stdout);
  assert.equal(rotated.rotated, true);
  assert.notEqual(rotated.token, token);
  assert.match(rotated.token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await readFile(tokenFile(state), "utf8")).trim(), rotated.token);
  assert.ok((await commands()).slice(offset).some((item) => item.args.includes("restart")));
  // The stand-in restarts nothing; the daemon that starts next requires the new token.
  await server.close();
  server = await open({ requireToken: true });
  assert.deepEqual(await daemonToken(), { token: rotated.token, rotated: false });
  assert.equal((await call(server.url, "/v1/health", { headers: { authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await call(server.url, "/v1/health", { headers: { authorization: `Bearer ${rotated.token}` } })).status, 200);
  assert.match((await run("token", "--rotate")).stdout, /^The daemon now requires a new token:\n[A-Za-z0-9_-]{43}\n$/);
  await server.close();
});
