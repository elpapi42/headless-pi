import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, access, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { connect, startDaemon, stopDaemon, restartDaemon } from "../../packages/sdk/dist/index.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

test("real systemd restart reloads extensions and restores harnesses; uninstall removes startup and permits reinstall with preserved state", {timeout: 60000}, async (t) => {
  const bus = process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`}/bus`;
  const busEnv = {...process.env, DBUS_SESSION_BUS_ADDRESS: bus};
  try {
    await execute("/usr/bin/systemctl", ["--user", "is-system-running"], {env: busEnv, timeout: 3000});
  } catch {
    t.skip("No reachable user systemd manager");
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), "hpi-control-systemd-"));
  const keys = ["XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "DBUS_SESSION_BUS_ADDRESS", "PATH", "HPI_CONTROL_UNIT", "HPI_CONTROL_SOURCE", "HPI_CONTROL_MANAGER_RUNTIME"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  process.env.XDG_CONFIG_HOME = join(directory, "config");
  process.env.DBUS_SESSION_BUS_ADDRESS = bus;
  const unit = `hpi-control-${randomUUID().slice(0, 8)}.service`;
  const source = join(directory, unit);
  process.env.HPI_CONTROL_UNIT = unit;
  process.env.HPI_CONTROL_SOURCE = source;
  process.env.HPI_CONTROL_MANAGER_RUNTIME = previous.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
  const bin = join(directory, "bin");
  await mkdir(bin);
  process.env.PATH = bin + ":" + process.env.PATH;
  // Translate the fixed service name to a disposable unit. All jobs run on the real manager,
  // but enablement is runtime-only and this test never touches the user's actual hpi.service.
  await writeFile(join(bin, "systemctl"), `#!/usr/bin/env node
const fs=require('node:fs');const path=require('node:path');const {spawnSync}=require('node:child_process');
const managed=path.join(process.env.XDG_CONFIG_HOME,'systemd/user/hpi.service');
const source=process.env.HPI_CONTROL_SOURCE;
let args=process.argv.slice(2).map(value=>value==='hpi.service'?process.env.HPI_CONTROL_UNIT:value);
if(args.includes('daemon-reload')||args.includes('enable')) {
  if(fs.existsSync(managed)) fs.copyFileSync(managed,source); else fs.rmSync(source,{force:true});
}
if(args.includes('enable')) args=[...args.filter(value=>value!==process.env.HPI_CONTROL_UNIT),'--runtime',source];
const result=spawnSync('/usr/bin/systemctl',args,{env:{...process.env,XDG_RUNTIME_DIR:process.env.HPI_CONTROL_MANAGER_RUNTIME},encoding:'utf8'});
const output=(result.stdout||'').split('\\n').map(line=>line.startsWith('FragmentPath=')&&path.basename(line.slice(13))===process.env.HPI_CONTROL_UNIT?'FragmentPath='+managed:line).join('\\n');
process.stdout.write(output);process.stderr.write(result.stderr||'');process.exit(result.status??1);
`, {mode: 0o755});
  await writeFile(join(bin, "loginctl"), "#!/bin/sh\nif [ \"$1\" = show-user ]; then echo yes; else exit 1; fi\n", {mode: 0o755});
  const stateDir = join(directory, "state");
  const project = join(directory, "project");
  await mkdir(join(project, ".hpi", "extensions"), {recursive: true});
  const extension = join(project, ".hpi", "extensions", "startup.mjs");
  await writeFile(extension, 'export default {name:"startup"};');
  const unitFile = join(directory, "config", "systemd", "user", "hpi.service");
  let client;
  try {
    const initial = await startDaemon({stateDir, listen: "127.0.0.1:0", timeoutMs: 10000});
    client = await connect();
    const harness = await client.harnesses.start(project, {name: "worker"});
    const conversation = await client.conversations.create(harness.id, {model: "openai/gpt-6-sol"});
    const stoppedProject = join(directory, "stopped-project");
    await mkdir(stoppedProject);
    const stopped = await client.harnesses.start(stoppedProject);
    await client.harnesses.stop(stopped.id);
    const credentials = join(stateDir, "auth", "fixture.txt");
    await writeFile(credentials, "fixture credentials");
    const config = await readFile(unitFile, "utf8");
    const inode = (await stat(unitFile)).ino;
    await client.close();
    client = undefined;
    const restarted = await restartDaemon({timeoutMs: 10000});
    assert.notEqual(restarted.pid, initial.pid);
    assert.notEqual(restarted.instanceId, initial.instanceId);
    assert.equal(restarted.stateDir, stateDir);
    assert.equal(await readFile(unitFile, "utf8"), config);
    assert.equal((await stat(unitFile)).ino, inode);
    client = await connect();
    assert.equal((await client.harnesses.list()).find((item) => item.id === harness.id).actual, "running");
    assert.equal((await client.harnesses.list()).find((item) => item.id === stopped.id).actual, "stopped");
    assert.equal((await client.conversations.list(harness.id)).items[0].id, conversation.id);
    await client.close();
    client = undefined;

    await execute("/usr/bin/systemctl", ["--user", "stop", unit], {env: busEnv});
    assert.equal((await restartDaemon({timeoutMs: 10000})).stateDir, stateDir);
    // A local extension that fails to load is left out: the harness still starts.
    await writeFile(extension, 'throw new Error("reload proof");');
    await restartDaemon({timeoutMs: 10000});
    client = await connect();
    assert.equal((await client.harnesses.list()).find((item) => item.id === harness.id).actual, "running");
    await client.close();
    client = undefined;
    await writeFile(extension, 'export default {name:"startup"};');
    await restartDaemon({timeoutMs: 10000});
    assert.deepEqual(await stopDaemon({timeoutMs: 10000}), {stopped: true});
    await assert.rejects(access(unitFile));
    await assert.rejects(connect({timeoutMs: 300}));
    await assert.rejects(restartDaemon(), (error) => error.code === "daemon_not_installed");
    const removed = await execute("/usr/bin/systemctl", ["--user", "show", unit, "--property=LoadState,MainPID,UnitFileState"], {env: busEnv}).catch((error) => error);
    assert.match(removed.stdout, /LoadState=not-found/);
    assert.match(removed.stdout, /MainPID=0/);
    assert.ok(!removed.stdout.includes("=enabled"));
    assert.equal(await readFile(credentials, "utf8"), "fixture credentials");

    await startDaemon({stateDir, listen: "127.0.0.1:0", timeoutMs: 10000});
    client = await connect();
    assert.equal((await client.conversations.list(harness.id)).items[0].id, conversation.id);
    assert.equal((await client.harnesses.list()).find((item) => item.id === stopped.id).desired, "stopped");
    await client.close();
    client = undefined;
    await execute("/usr/bin/systemctl", ["--user", "stop", unit], {env: busEnv});
    const result = await execute(process.execPath, [cli, "daemon", "stop", "--json"], {env: process.env});
    assert.deepEqual(JSON.parse(result.stdout), {stopped: true});
    assert.equal(result.stderr, "");
    await assert.rejects(access(unitFile));
  } finally {
    await client?.close();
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
