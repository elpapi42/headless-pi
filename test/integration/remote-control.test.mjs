import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createModels } from "@earendil-works/pi-ai";
import { connect, startDaemon } from "../../packages/sdk/dist/index.js";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { tokenFile } from "../../packages/sdk/dist/security.js";
import { failure } from "../../packages/cli/dist/output.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

async function eventually(predicate, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("Condition did not become true");
}
/** A port that is free now: a restarted daemon must come back at the address its clients know. */
async function freePort() {
  const probe = createServer();
  await new Promise((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

test("a client restarts, stops and rotates the token of a daemon over its API; the daemon acts only on its own managed service", { timeout: 120000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-remote-control-"));
  const keys = ["XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "PATH", "HPI_URL", "HPI_TOKEN", "HPI_CONTROL_LOG", "HPI_CONTROL_STATE", "HPI_CONTROL_PID"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  process.env.XDG_CONFIG_HOME = join(directory, "config");
  process.env.HPI_CONTROL_LOG = join(directory, "commands.jsonl");
  process.env.HPI_CONTROL_STATE = join(directory, "service.json");
  process.env.HPI_CONTROL_PID = String(process.pid);
  delete process.env.HPI_URL;
  delete process.env.HPI_TOKEN;
  const bin = join(directory, "bin");
  await mkdir(bin);
  process.env.PATH = bin + ":" + process.env.PATH;
  // A stand-in for systemd: it records the commands, reports this process as the service's, and changes nothing.
  // The test plays systemd's part by closing and opening the daemon.
  const script = `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2); const program = path.basename(process.argv[1]);
fs.appendFileSync(process.env.HPI_CONTROL_LOG, JSON.stringify({program,args})+'\\n');
if(program==='loginctl') {console.log('yes'); process.exit(0);}
if(program==='systemd-run') process.exit(0);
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
  for (const program of ["systemctl", "loginctl", "systemd-run"]) await writeFile(join(bin, program), script, { mode: 0o755 });
  const commands = async () => (await readFile(process.env.HPI_CONTROL_LOG, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const asked = async (...words) => (await commands()).filter((item) => words.every((word) => item.args.includes(word))).length;
  const state = join(directory, "state");
  const project = join(directory, "project");
  await mkdir(project);
  const listen = `127.0.0.1:${await freePort()}`;
  const base = `http://${listen}`;
  let server;
  const clients = [];
  const open = async (options = {}) => {
    server = await Server.open(state, { models: createModels(), listen, ...options });
    return server;
  };
  /** What systemd does after the daemon asked for a restart. */
  const replace = async (options = {}) => {
    await server.close();
    return open(options);
  };
  const client = async (options = {}) => {
    const value = await connect(options);
    clients.push(value);
    return value;
  };
  const post = async (path, body, headers = {}) => {
    const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });
    return { status: response.status, body: await response.json() };
  };
  const run = (args, extra = {}) => execute(process.execPath, [cli, ...args], { env: { ...process.env, ...extra } });
  t.after(async () => {
    for (const value of clients) await value.close().catch(() => {});
    await server?.close().catch(() => {});
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(directory, { recursive: true, force: true });
  });

  // A daemon that hpi daemon start did not install cannot control itself, and says so without doing anything.
  await open();
  for (const path of ["/v1/daemon/restart", "/v1/daemon/stop"]) {
    const refused = await post(path);
    assert.equal(refused.status, 501, path);
    assert.equal(refused.body.error.code, "not_supported");
  }
  assert.deepEqual(await post("/v1/daemon/token", { rotate: true }), { status: 409, body: { error: { code: "token_not_required", message: "The daemon requires no token. Turn it on with: hpi daemon start --require-token" } } });
  assert.equal((await post("/v1/daemon/restart", { now: true })).body.error.code, "invalid_request");
  assert.equal((await fetch(base + "/v1/daemon/stop")).status, 405);
  const first = await client({ url: base });
  await assert.rejects(first.daemon.restart(), (error) => error.code === "not_supported");
  await assert.rejects(first.daemon.stop(), (error) => error.code === "not_supported");
  await assert.rejects(first.daemon.token(), (error) => error.code === "token_not_required");
  const harness = await first.harnesses.start(project);
  assert.equal(await asked("restart"), 0);
  assert.equal((await commands()).filter((item) => item.program === "systemd-run").length, 0);
  await assert.rejects(run(["--url", base, "daemon", "restart"]), (error) => /Error \[not_supported\]/.test(error.stderr) && /on the daemon's machine/.test(error.stderr));

  // Installed, but systemd names another process as the service's: still not this daemon's to control.
  await startDaemon({ stateDir: state, listen });
  const service = JSON.parse(await readFile(process.env.HPI_CONTROL_STATE, "utf8"));
  await writeFile(process.env.HPI_CONTROL_STATE, JSON.stringify({ ...service, MainPID: String(process.pid + 1) }));
  assert.equal((await post("/v1/daemon/restart")).body.error.code, "not_supported");
  await writeFile(process.env.HPI_CONTROL_STATE, JSON.stringify(service));
  // A web page cannot reach these routes either.
  assert.equal((await post("/v1/daemon/stop", {}, { origin: "https://evil.example" })).status, 403);
  assert.equal(await asked("restart", "--no-block"), 0);

  // Restart: the daemon answers, then asks systemd; the client waits for the new instance and stays connected to it.
  const watching = await first.watch(harness.id);
  const before = server.instanceId;
  const restarting = first.daemon.restart({ timeoutMs: 20000 });
  await eventually(async () => (await asked("--user", "restart", "--no-block", "hpi.service")) === 1);
  // While it ends, the daemon accepts no second ending.
  const second = await post("/v1/daemon/stop");
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, "daemon_restarting");
  await replace();
  const restarted = await restarting;
  assert.notEqual(restarted.instanceId, before);
  assert.equal(restarted.instanceId, server.instanceId);
  assert.equal(restarted.recovering, false);
  await assert.rejects((async () => { for await (const _ of watching); })(), (error) => error.code === "daemon_restarted");
  assert.equal((await first.harnesses.list())[0].actual, "running");
  assert.equal((await first.health()).instanceId, server.instanceId);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal((await first.harnesses.list()).length, 1, "the client's own check of the daemon keeps it open after a restart it asked for");

  // A restart that never comes is reported, and the client is not left believing in it.
  await assert.rejects(first.daemon.restart({ timeoutMs: 600 }), (error) => error.code === "daemon_not_ready");
  await replace();

  // The CLI follows the address it is given, and names it; start stays on the daemon's own machine.
  const cliRestart = run(["--url", base, "daemon", "restart"]);
  const restarts = await asked("restart", "--no-block");
  await eventually(async () => (await asked("restart", "--no-block")) === restarts + 1);
  await replace();
  const printed = (await cliRestart).stdout;
  assert.match(printed, new RegExp(`^Daemon at ${base.replaceAll(".", "\\.")} restarted and ready \\(PID ${process.pid}\\)\\.`));
  const cliJson = run(["--json", "daemon", "restart"], { HPI_URL: base });
  await eventually(async () => (await asked("restart", "--no-block")) === restarts + 2);
  await replace();
  assert.equal(JSON.parse((await cliJson).stdout).instanceId, server.instanceId);
  await assert.rejects(run(["--url", base, "daemon", "start"]), (error) => /Error \[local_only\]: daemon start works only on the daemon's own machine, and --url names/.test(error.stderr));
  await assert.rejects(run(["daemon", "start"], { HPI_URL: base }), (error) => /Error \[local_only\]/.test(error.stderr) && /HPI_URL names/.test(error.stderr));

  // The token: read, and rotated. The daemon saves the new one, answers with it, then restarts to require it.
  await replace({ requireToken: true });
  await startDaemon({ requireToken: true });
  const token = (await readFile(tokenFile(state), "utf8")).trim();
  const holder = await client({ url: base, token });
  assert.deepEqual(await holder.daemon.token(), { token, rotated: false });
  assert.equal((await post("/v1/daemon/token", { rotate: true })).status, 401);
  const count = await asked("restart", "--no-block");
  const rotating = holder.daemon.token({ rotate: true, timeoutMs: 20000 });
  await eventually(async () => (await asked("restart", "--no-block")) === count + 1);
  const saved = (await readFile(tokenFile(state), "utf8")).trim();
  assert.notEqual(saved, token);
  await replace({ requireToken: true });
  assert.deepEqual(await rotating, { token: saved, rotated: true });
  assert.equal((await holder.harnesses.list()).length, 1, "the client continues with the new token");
  assert.equal((await post("/v1/health", undefined, { authorization: `Bearer ${token}` })).status, 401);
  await assert.rejects(connect({ url: base, token }), (error) => error.code === "unauthorized");
  assert.equal((await run(["--url", base, "--token", saved, "daemon", "token"])).stdout, saved + "\n");
  // A rotation whose restart cannot be confirmed still hands over the new token: it is already the saved one.
  const unconfirmed = await holder.daemon.token({ rotate: true, timeoutMs: 600 }).catch((error) => error);
  assert.equal(unconfirmed.code, "daemon_not_ready");
  const latest = (await readFile(tokenFile(state), "utf8")).trim();
  assert.notEqual(latest, saved);
  assert.equal(unconfirmed.details.token, latest);
  await replace({ requireToken: true });
  assert.match(
    failure({ code: "daemon_not_ready", message: "No new instance became ready in time", details: { token: latest } }),
    new RegExp(`^Error \\[daemon_not_ready\\]: No new instance became ready in time\nThe token was replaced\\. The new token:\n${latest}$`),
  );
  const rotations = await asked("restart", "--no-block");
  const cliRotate = run(["--json", "--url", base, "--token", latest, "daemon", "token", "--rotate"]);
  await eventually(async () => (await asked("restart", "--no-block")) === rotations + 1);
  await replace({ requireToken: true });
  assert.deepEqual(JSON.parse((await cliRotate).stdout), { token: (await readFile(tokenFile(state), "utf8")).trim(), rotated: true });

  // Stop: the removal runs as a unit of its own, because stopping the service kills everything inside it.
  const last = await client();
  const stopping = last.daemon.stop({ timeoutMs: 20000 });
  await eventually(async () => (await commands()).some((item) => item.program === "systemd-run"));
  const removal = (await commands()).find((item) => item.program === "systemd-run").args;
  assert.deepEqual(removal.slice(0, 3), ["--user", "--collect", "--quiet"]);
  assert.match(removal[3], /^--unit=hpi-stop-\d+-\d+$/);
  assert.ok(removal.includes(`--setenv=XDG_CONFIG_HOME=${join(directory, "config")}`));
  assert.ok(removal.includes(`--setenv=XDG_RUNTIME_DIR=${join(directory, "run")}`));
  assert.ok(removal.includes(`--setenv=PATH=${process.env.PATH}`));
  assert.deepEqual(removal.slice(-7, -4), ["/usr/bin/flock", "--exclusive", "--no-fork"]);
  assert.equal(removal.at(-4), join(directory, "run", "hpi", "bootstrap.lock"));
  assert.equal(removal.at(-3), process.execPath);
  assert.match(removal.at(-2), /dist\/bootstrap-main\.js$/);
  assert.deepEqual(JSON.parse(removal.at(-1)), { action: "stop", options: {} });
  await server.close();
  assert.deepEqual(await stopping, { stopped: true });
  await assert.rejects(last.harnesses.list(), (error) => error.code === "client_closed");
  // A daemon that keeps answering was not stopped.
  await open({ requireToken: true });
  const hopeful = await client();
  await assert.rejects(hopeful.daemon.stop({ timeoutMs: 600 }), (error) => error.code === "daemon_still_running");
  await replace({ requireToken: true });
  const cliStop = run(["daemon", "stop"], { HPI_URL: base, HPI_TOKEN: (await readFile(tokenFile(state), "utf8")).trim() });
  const removals = (await commands()).filter((item) => item.program === "systemd-run").length;
  await eventually(async () => (await commands()).filter((item) => item.program === "systemd-run").length === removals + 1);
  await server.close();
  assert.match((await cliStop).stdout, new RegExp(`^Daemon at ${base.replaceAll(".", "\\.")} stopped and its systemd service is being uninstalled\\. Data and credentials preserved\\.\nStart it again on its machine with: hpi daemon start\n$`));
});
