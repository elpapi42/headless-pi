import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { mkdtemp, mkdir, writeFile, access, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { connect, startDaemon, daemonToken } from "../../packages/sdk/dist/index.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

async function eventually(predicate, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail("Condition did not become true");
}
async function freePort() {
  const probe = createServer();
  await new Promise((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

test("under real systemd a daemon restarts itself, rotates its token and uninstalls its own service when a client asks over the API", {timeout: 120000}, async (t) => {
  const bus = process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`}/bus`;
  const busEnv = {...process.env, DBUS_SESSION_BUS_ADDRESS: bus};
  try {
    await execute("/usr/bin/systemctl", ["--user", "is-system-running"], {env: busEnv, timeout: 3000});
    await access("/usr/bin/systemd-run");
  } catch {
    t.skip("No reachable user systemd manager");
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "hpi-remote-systemd-"));
  const keys = ["XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS", "PATH", "HPI_URL", "HPI_TOKEN", "HPI_CONTROL_UNIT", "HPI_CONTROL_SOURCE", "HPI_CONTROL_MANAGER_RUNTIME"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  process.env.XDG_CONFIG_HOME = join(directory, "config");
  process.env.DBUS_SESSION_BUS_ADDRESS = bus;
  delete process.env.HPI_URL;
  delete process.env.HPI_TOKEN;
  const unit = `hpi-remote-${randomUUID().slice(0, 8)}.service`;
  const source = join(directory, unit);
  process.env.HPI_CONTROL_UNIT = unit;
  process.env.HPI_CONTROL_SOURCE = source;
  process.env.HPI_CONTROL_MANAGER_RUNTIME = previous.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
  const bin = join(directory, "bin");
  await mkdir(bin);
  process.env.PATH = bin + ":" + process.env.PATH;
  // Translate the fixed service name to a disposable unit. All jobs run on the real manager, but enablement is
  // runtime-only and this test never touches the user's actual hpi.service. The daemon controls itself by calling
  // systemctl and systemd-run, so the disposable unit gets this PATH: the daemon and the removal it starts must
  // reach these stand-ins too, never the real hpi.service.
  await writeFile(join(bin, "systemctl"), `#!/usr/bin/env node
const fs=require('node:fs');const path=require('node:path');const {spawnSync}=require('node:child_process');
const managed=path.join(process.env.XDG_CONFIG_HOME,'systemd/user/hpi.service');
const source=process.env.HPI_CONTROL_SOURCE;
let args=process.argv.slice(2).map(value=>value==='hpi.service'?process.env.HPI_CONTROL_UNIT:value);
if(args.includes('daemon-reload')||args.includes('enable')) {
  if(fs.existsSync(managed)) {
    const environment='Environment='+['PATH','XDG_CONFIG_HOME','HPI_CONTROL_UNIT','HPI_CONTROL_SOURCE','HPI_CONTROL_MANAGER_RUNTIME'].map(key=>JSON.stringify(key+'='+process.env[key])).join(' ')+'\\n';
    fs.writeFileSync(source,fs.readFileSync(managed,'utf8').replace('[Service]\\n','[Service]\\n'+environment));
  } else fs.rmSync(source,{force:true});
}
if(args.includes('enable')) args=[...args.filter(value=>value!==process.env.HPI_CONTROL_UNIT),'--runtime',source];
const result=spawnSync('/usr/bin/systemctl',args,{env:{...process.env,XDG_RUNTIME_DIR:process.env.HPI_CONTROL_MANAGER_RUNTIME},encoding:'utf8'});
const output=(result.stdout||'').split('\\n').map(line=>line.startsWith('FragmentPath=')&&path.basename(line.slice(13))===process.env.HPI_CONTROL_UNIT?'FragmentPath='+managed:line).join('\\n');
process.stdout.write(output);process.stderr.write(result.stderr||'');process.exit(result.status??1);
`, {mode: 0o755});
  await writeFile(join(bin, "systemd-run"), `#!/usr/bin/env node
const {spawnSync}=require('node:child_process');
const args=process.argv.slice(2);
// Only a removal that stays inside this test's directories is passed on to the real manager.
if(!args.includes('--setenv=XDG_CONFIG_HOME='+${JSON.stringify(join(directory, "config"))})||!args.includes('--setenv=XDG_RUNTIME_DIR='+${JSON.stringify(join(directory, "run"))})||!(args.find(value=>value.startsWith('--setenv=PATH='))||'').startsWith('--setenv=PATH='+${JSON.stringify(bin)}+':')||!process.env.HPI_CONTROL_UNIT) process.exit(1);
const extra=['HPI_CONTROL_UNIT','HPI_CONTROL_SOURCE','HPI_CONTROL_MANAGER_RUNTIME'].map(key=>'--setenv='+key+'='+process.env[key]);
const result=spawnSync('/usr/bin/systemd-run',[args[0],...extra,...args.slice(1)],{env:{...process.env,XDG_RUNTIME_DIR:process.env.HPI_CONTROL_MANAGER_RUNTIME},encoding:'utf8'});
process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');process.exit(result.status??1);
`, {mode: 0o755});
  await writeFile(join(bin, "loginctl"), "#!/bin/sh\nif [ \"$1\" = show-user ]; then echo yes; else exit 1; fi\n", {mode: 0o755});
  const stateDir = join(directory, "state");
  const project = join(directory, "project");
  await mkdir(project);
  const unitFile = join(directory, "config", "systemd", "user", "hpi.service");
  // The daemon comes back at the address its clients know, as a real one does at its configured port.
  const listen = `127.0.0.1:${await freePort()}`;
  const url = `http://${listen}`;
  let client;
  try {
    const initial = await startDaemon({stateDir, listen, timeoutMs: 15000});
    client = await connect({url});
    const harness = await client.harnesses.start(project, {name: "worker"});

    // Restart: asked over the API, done by systemd, confirmed by the same client.
    const restarted = await client.daemon.restart({timeoutMs: 30000});
    assert.notEqual(restarted.pid, initial.pid);
    assert.notEqual(restarted.instanceId, initial.instanceId);
    assert.equal(restarted.stateDir, stateDir);
    assert.equal((await client.harnesses.list()).find((item) => item.id === harness.id).actual, "running");
    const viaCli = JSON.parse((await execute(process.execPath, [cli, "--json", "--url", url, "daemon", "restart"], {env: process.env})).stdout);
    assert.notEqual(viaCli.pid, restarted.pid);
    await client.close();
    client = undefined;

    // The token: turned on at the daemon's machine, rotated from a client that holds it.
    const secured = await startDaemon({requireToken: true, timeoutMs: 15000});
    assert.equal(secured.requireToken, true);
    const {token} = await daemonToken();
    client = await connect({url, token});
    const rotated = await client.daemon.token({rotate: true, timeoutMs: 30000});
    assert.equal(rotated.rotated, true);
    assert.notEqual(rotated.token, token);
    assert.deepEqual(await daemonToken(), {token: rotated.token, rotated: false});
    assert.notEqual((await client.health()).pid, secured.pid);
    assert.equal((await client.harnesses.list()).find((item) => item.id === harness.id).actual, "running");
    await assert.rejects(connect({url, token}), (error) => error.code === "unauthorized");
    await client.close();
    client = undefined;

    // Stop: the daemon starts its own removal, which outlives it and uninstalls the service.
    const stopped = await execute(process.execPath, [cli, "--url", url, "--token", rotated.token, "daemon", "stop"], {env: process.env});
    assert.match(stopped.stdout, /^Daemon at http:\/\/127\.0\.0\.1:\d+ stopped and its systemd service is being uninstalled/);
    await eventually(async () => access(unitFile).then(() => false, () => true));
    await eventually(async () => {
      const shown = await execute("/usr/bin/systemctl", ["--user", "show", unit, "--property=LoadState,MainPID,UnitFileState"], {env: busEnv}).catch((error) => error);
      return /LoadState=not-found/.test(shown.stdout) && /MainPID=0/.test(shown.stdout) && !shown.stdout.includes("=enabled");
    });
    await assert.rejects(connect({url, token: rotated.token, timeoutMs: 300}), (error) => error.code === "daemon_unavailable");
    await access(join(stateDir, "data.mdb"));

    // Its data is kept, and the daemon's machine can install it again.
    await startDaemon({stateDir, listen, timeoutMs: 15000});
    client = await connect();
    assert.equal((await client.harnesses.list()).find((item) => item.id === harness.id).name, "worker");
    await client.close();
    client = undefined;
  } finally {
    await client?.close().catch(() => {});
    await execute("/usr/bin/systemctl", ["--user", "disable", "--runtime", "--now", unit], {env: busEnv}).catch(() => {});
    await execute("/usr/bin/systemctl", ["--user", "stop", unit], {env: busEnv}).catch(() => {});
    await rm(directory, {recursive: true, force: true});
    await execute("/usr/bin/systemctl", ["--user", "daemon-reload"], {env: busEnv}).catch(() => {});
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});
