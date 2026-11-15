import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, lstat, stat, rm, access, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createModels } from "@earendil-works/pi-ai";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { startDaemon, stopDaemon, restartDaemon } from "../../packages/sdk/dist/index.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

test("SDK and CLI uninstall the service, preserve data, retry partial cleanup, and restart only a managed installation", {timeout: 45000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-daemon-control-"));
  const keys = ["XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "PATH", "HPI_CONTROL_LOG", "HPI_CONTROL_STATE", "HPI_CONTROL_PID", "HPI_CONTROL_FAIL"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  process.env.XDG_CONFIG_HOME = join(directory, "config");
  process.env.HPI_CONTROL_LOG = join(directory, "commands.jsonl");
  process.env.HPI_CONTROL_STATE = join(directory, "service.json");
  process.env.HPI_CONTROL_PID = String(process.pid);
  const bin = join(directory, "bin");
  await mkdir(bin);
  process.env.PATH = bin + ":" + process.env.PATH;
  const file = join(directory, "config", "systemd", "user", "hpi.service");
  const enabled = join(directory, "config", "systemd", "user", "default.target.wants", "hpi.service");
  const script = `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2); const program = path.basename(process.argv[1]);
fs.appendFileSync(process.env.HPI_CONTROL_LOG, JSON.stringify({program,args})+'\\n');
if(program==='loginctl') {console.log('yes'); process.exit(0);}
const file = path.join(process.env.XDG_CONFIG_HOME,'systemd/user/hpi.service');
const enabled = path.join(path.dirname(file),'default.target.wants/hpi.service');
let state = {LoadState:'not-found',ActiveState:'inactive',MainPID:'0',FragmentPath:'',UnitFileState:''};
try {state=JSON.parse(fs.readFileSync(process.env.HPI_CONTROL_STATE,'utf8'));} catch {}
const fail=process.env.HPI_CONTROL_FAIL;
if(args.includes(fail) || (fail==='reload-after-unlink' && args.includes('daemon-reload') && !fs.existsSync(file))) process.exit(1);
if(args.includes('daemon-reload')) {
  state.LoadState=fs.existsSync(file)?'loaded':'not-found';
  state.FragmentPath=fs.existsSync(file)?file:'';
  if(!fs.existsSync(file)) state.UnitFileState='';
}
if(args.includes('enable')) {
  fs.mkdirSync(path.dirname(enabled),{recursive:true});
  if(!fs.existsSync(enabled)) fs.symlinkSync(file,enabled);
  state.UnitFileState='enabled'; state.ActiveState='active'; state.MainPID=process.env.HPI_CONTROL_PID;
}
if(args.includes('restart')) {state.ActiveState='active'; state.MainPID=process.env.HPI_CONTROL_PID;}
if(args.includes('disable')) {
  fs.rmSync(enabled,{force:true}); state.UnitFileState='disabled';
  if(args.includes('--now') && fail!=='ignore-stop') {state.ActiveState='inactive'; state.MainPID='0';}
}
if(args.includes('reset-failed')) state.ActiveState='inactive';
fs.writeFileSync(process.env.HPI_CONTROL_STATE,JSON.stringify(state));
if(args.includes('show')) {
  for(const [key,value] of Object.entries(state)) console.log(key+'='+value);
  if(state.LoadState==='not-found') process.exit(4);
}
`;
  for (const program of ["systemctl", "loginctl"])
    await writeFile(join(bin, program), script, {mode: 0o755});
  const commands = async () => (await readFile(process.env.HPI_CONTROL_LOG, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const run = (...args) => execute(process.execPath, [cli, "daemon", ...args], {env: process.env});
  const stateDir = join(directory, "custom state");
  let server;
  try {
    await assert.rejects(restartDaemon(), (error) => error.code === "daemon_not_installed");
    assert.deepEqual(await stopDaemon(), {stopped: true});
    server = await Server.open(stateDir, {models: createModels()});
    await startDaemon({stateDir});
    const unit = await readFile(file, "utf8");
    const inode = (await stat(file)).ino;
    const offset = (await commands()).length;
    assert.equal((await restartDaemon()).stateDir, stateDir);
    assert.equal((await stat(file)).ino, inode);
    assert.equal(await readFile(file, "utf8"), unit);
    const restarted = await run("restart", "--json");
    assert.equal(JSON.parse(restarted.stdout).stateDir, stateDir);
    assert.equal(restarted.stderr, "");
    assert.match((await run("restart")).stdout, /Daemon restarted/);
    assert.ok(!(await commands()).slice(offset).some((item) => item.program === "loginctl" || item.args.includes("enable")));
    process.env.HPI_CONTROL_PID = String(process.pid + 1);
    await assert.rejects(restartDaemon({timeoutMs: 3000}), (error) => error.code === "daemon_not_ready");
    process.env.HPI_CONTROL_PID = String(process.pid);
    await restartDaemon();
    process.env.HPI_CONTROL_FAIL = "ignore-stop";
    await assert.rejects(stopDaemon(), (error) => error.code === "daemon_still_running");
    assert.equal(await readFile(file, "utf8"), unit);
    delete process.env.HPI_CONTROL_FAIL;
    await server.close();
    server = undefined;
    process.env.HPI_CONTROL_FAIL = "disable";
    await assert.rejects(stopDaemon(), (error) => error.code === "service_setup_failed");
    assert.equal(await readFile(file, "utf8"), unit);
    delete process.env.HPI_CONTROL_FAIL;
    process.env.HPI_CONTROL_FAIL = "reload-after-unlink";
    await assert.rejects(stopDaemon(), (error) => error.code === "service_setup_failed");
    await assert.rejects(access(file));
    delete process.env.HPI_CONTROL_FAIL;
    assert.deepEqual(JSON.parse((await run("stop", "--json")).stdout), {stopped: true});
    assert.match((await run("stop")).stdout, /uninstalled/);
    await assert.rejects(lstat(enabled));
    await access(join(stateDir, "data.mdb"));
    await assert.rejects(restartDaemon(), (error) => error.code === "daemon_not_installed");
    assert.deepEqual(await Promise.all([stopDaemon(), stopDaemon()]), [{stopped: true}, {stopped: true}]);
    await symlink(file, enabled);
    await stopDaemon();
    await assert.rejects(lstat(enabled));
    assert.ok(!(await commands()).some((item) => item.args.includes("disable-linger")));

    // Never remove an unrelated file, a symlink, or a different unit loaded under Headless Pi's name.
    const unrelated = "[Unit]\nDescription=Unrelated service\n";
    await writeFile(file, unrelated);
    for (const operation of [stopDaemon, restartDaemon])
      await assert.rejects(operation(), (error) => error.code === "service_conflict");
    assert.equal(await readFile(file, "utf8"), unrelated);
    await rm(file);
    const other = join(directory, "other.service");
    await writeFile(other, unit);
    await symlink(other, enabled);
    await assert.rejects(stopDaemon(), (error) => error.code === "service_conflict");
    await rm(enabled);
    await symlink(other, file);
    await assert.rejects(stopDaemon(), (error) => error.code === "service_conflict");
    assert.equal(await readFile(other, "utf8"), unit);
    await rm(file);
    await writeFile(file, unit);
    await writeFile(process.env.HPI_CONTROL_STATE, JSON.stringify({LoadState: "loaded", ActiveState: "active", MainPID: "42", FragmentPath: other, UnitFileState: "enabled"}));
    await assert.rejects(stopDaemon(), (error) => error.code === "service_conflict");
    await assert.rejects(restartDaemon(), (error) => error.code === "service_conflict");
    for (const options of [{stateDir}, {timeoutMs: 0}, {timeoutMs: -1}])
      await assert.rejects(stopDaemon(options), (error) => error.code === "invalid_argument");
  } finally {
    await server?.close();
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(directory, {recursive: true, force: true});
  }
});
