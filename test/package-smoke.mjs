import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "hpi-packages-"));
const released = JSON.parse(await readFile(join(root, "packages", "cli", "package.json"), "utf8")).version;
let daemon;
try {
  const artifacts = join(directory, "artifacts");
  await mkdir(artifacts);
  const packs = {};
  for (const kind of ["sdk", "cli"]) {
    const { stdout } = await execute(
      "npm",
      [
        "pack",
        "-w",
        `@elpapi42/headless-pi-${kind}`,
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        artifacts,
      ],
      { cwd: root },
    );
    const result = JSON.parse(stdout);
    const packed = Array.isArray(result)
      ? result[0]
      : result[`@elpapi42/headless-pi-${kind}`];
    assert.ok(packed.files.some((file) => file.path === "README.md"));
    assert.ok(
      packed.files.some(
        (file) =>
          file.path === "dist/index.d.ts" || file.path === "dist/main.js",
      ),
    );
    packs[kind] = join(artifacts, packed.filename);
  }
  const sdkProject = join(directory, "sdk-only");
  const cliProject = join(directory, "cli-consumer");
  for (const project of [sdkProject, cliProject]) {
    await mkdir(project);
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({ private: true, type: "module" }),
    );
  }
  await execute(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", packs.sdk],
    { cwd: sdkProject, timeout: 120000, maxBuffer: 1048576 },
  );
  await assert.rejects(
    access(join(sdkProject, "node_modules", "@elpapi42", "headless-pi-cli")),
  );
  const sdkDirectory = join(sdkProject, "node_modules", "@elpapi42", "headless-pi-sdk");
  const env = {
    ...process.env,
    XDG_RUNTIME_DIR: join(directory, "run"),
    XDG_CONFIG_HOME: join(directory, "config"),
  };
  const bin = join(directory, "bin");
  await mkdir(bin);
  env.PATH = bin + ":" + process.env.PATH;
  for (const program of ["systemctl", "loginctl"])
    await writeFile(
      join(bin, program),
      `#!/bin/sh\nif [ "$1" = "show-user" ]; then echo yes; fi\n`,
      { mode: 0o755 },
    );
  daemon = spawn(
    process.execPath,
    [
      join(sdkDirectory, "dist", "daemon", "main.js"),
      "--state-dir",
      join(directory, "state"),
    ],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let daemonError = "";
  daemon.stderr.on("data", (chunk) => {
    daemonError += chunk;
  });
  const project = join(directory, "project");
  await mkdir(project);
  await mkdir(join(project, ".hpi", "extensions"), {recursive: true});
  await writeFile(join(project, ".hpi", "config.json"), JSON.stringify({defaultExtensions: []}));
  await writeFile(join(project, ".hpi", "extensions", "optional.mjs"), 'export default {name:"optional"};');
  const consumer = join(sdkProject, "consumer.mjs");
  await writeFile(
    consumer,
    `
import assert from "node:assert/strict";
import { connect, startDaemon, stopDaemon, restartDaemon } from "@elpapi42/headless-pi-sdk";
assert.equal(typeof stopDaemon,"function");
assert.equal(typeof restartDaemon,"function");
let client;
for(let attempt=0;attempt<50;attempt++) {
  try { client=await connect({timeoutMs:300}); break; } catch { await new Promise(resolve=>setTimeout(resolve,30)); }
}
assert.ok(client,"packed daemon readiness");
try {
  const info=await startDaemon({stateDir:${JSON.stringify(join(directory, "state"))},timeoutMs:5000});
  assert.equal(info.stateDir,${JSON.stringify(join(directory, "state"))});
  const harness=await client.harnesses.start(${JSON.stringify(project)},{name:"packed"});
  const conversation=await client.conversations.create(harness.id,{model:"openai/gpt-5.4-nano",extensions:{add:["optional"]}});
  assert.equal((await client.conversations.configure("packed",conversation.id,{extensions:{remove:["optional"]}})).id,conversation.id);
  await client.conversations.configure("packed",conversation.id,{extensions:null});
  const watch=await client.watch(harness.id); await watch.close();
  assert.equal((await client.conversations.list("packed")).items[0].id,conversation.id);
  await client.harnesses.stop("packed");
  const snapshot=await client.watch("packed",{from:"start",follow:false});
  const retained=[];for await(const item of snapshot) retained.push(item);
  assert.deepEqual(retained,[]);
  assert.equal((await client.conversations.list("packed")).items[0].id,conversation.id);
  console.log(JSON.stringify({sdkOnly:true,harnessId:harness.id,conversationId:conversation.id}));
} finally {await client.close();}
`,
  );
  const sdkResult = await execute(process.execPath, [consumer], {
    cwd: sdkProject,
    env,
    timeout: 20000,
  });
  const sdkProof = JSON.parse(sdkResult.stdout);
  assert.equal(sdkProof.sdkOnly, true);
  assert.equal(sdkResult.stderr, "");
  await writeFile(
    join(sdkProject, "types.ts"),
    `
import {connect, stopDaemon, restartDaemon, type Activity, type WatchOptions, type DaemonInfo} from "@elpapi42/headless-pi-sdk";
const stopped:{stopped:true}=await stopDaemon({timeoutMs:5000});
const restarted:DaemonInfo=await restartDaemon({timeoutMs:5000});
// @ts-expect-error Only daemon start accepts a state directory.
await stopDaemon({stateDir:"/tmp/other"});
// @ts-expect-error Only daemon start accepts a state directory.
await restartDaemon({stateDir:"/tmp/other"});
const client=await connect();
await client.conversations.create("packed",{model:"provider/model",extensions:{add:["optional"],remove:[]}});
await client.conversations.configure("packed",1,{extensions:null});
// @ts-expect-error Exact extension selections are not supported.
await client.conversations.create("packed",{model:"provider/model",extensions:["optional"]});
// @ts-expect-error Exact extension selections are not supported.
await client.conversations.configure("packed",1,{extensions:["optional"]});
const options:WatchOptions={from:"opaque-cursor",follow:false};
// @ts-expect-error Cursor positions use strings.
const invalidOptions:WatchOptions={from:{after:"opaque-cursor"}};
const stream=await client.watch("packed",options);
for await(const activity of stream) {const cursor:string=activity.cursor;}
const receipt=await client.send("packed",1,"test",{wait:true});
const status: "done"|"unanswered"|undefined=receipt.settlement?.status;
function text(item:Activity): string|undefined {if(item.type==="assistant_message") return item.text;}
await client.close();
`,
  );
  await execute(
    process.execPath,
    [
      join(root, "node_modules", "typescript", "bin", "tsc"),
      "--noEmit",
      "--skipLibCheck",
      "--strict",
      "--module",
      "nodenext",
      "--target",
      "es2023",
      "types.ts",
    ],
    { cwd: sdkProject },
  );
  const unit = await readFile(
    join(directory, "config", "systemd", "user", "hpi.service"),
    "utf8",
  );
  assert.ok(unit.includes(join(sdkDirectory, "dist", "daemon", "main.js")));
  await execute(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      packs.sdk,
      packs.cli,
    ],
    { cwd: cliProject, timeout: 120000, maxBuffer: 1048576 },
  );
  const hpi = join(cliProject, "node_modules", ".bin", "hpi");
  assert.equal((await execute(hpi, ["--version"], { env })).stdout, `${released}\n`);
  assert.match((await execute(hpi, ["--help"], { env })).stdout, /Usage: hpi/);
  assert.match((await execute(hpi, ["daemon", "stop", "--help"], {env})).stdout, /uninstall/);
  assert.match((await execute(hpi, ["daemon", "restart", "--help"], {env})).stdout, /Restart/);
  const version = await execute(hpi, ["--version", "--json"], { env });
  assert.equal(JSON.parse(version.stdout).version, released);
  assert.match(
    (await execute(hpi, ["harness", "list"], { env })).stdout,
    /DESIRED/,
  );
  const listed = await execute(hpi, ["harness", "list", "--json"], { env });
  assert.equal(JSON.parse(listed.stdout)[0].id, sdkProof.harnessId);
  assert.equal(listed.stderr, "");
  await execute(hpi, ["harness", "start", "packed"], {env});
  const configured = await execute(hpi, ["conversation", "configure", "-h", "packed", "-c", String(sdkProof.conversationId), "--add-extension", "optional", "--json"], {env});
  assert.equal(JSON.parse(configured.stdout).id, sdkProof.conversationId);
  await execute(hpi, ["conversation", "configure", "-h", "packed", "-c", String(sdkProof.conversationId), "--inherit-extensions"], {env});
  await execute(hpi, ["harness", "stop", "packed"], {env});
  const conversations = await execute(
    hpi,
    ["conversation", "list", "-h", "packed", "--json"],
    {
      env,
    },
  );
  assert.equal(
    JSON.parse(conversations.stdout).items[0].id,
    sdkProof.conversationId,
  );
  const history=await execute(hpi,["watch","-h","packed","--from","start","--no-follow","--json"],{env});
  assert.equal(history.stdout,"");assert.equal(history.stderr,"");
  await execute(hpi, ["harness", "destroy", "packed"], { env });
  assert.deepEqual(
    JSON.parse(
      (await execute(hpi, ["harness", "list", "--json"], { env })).stdout,
    ),
    [],
  );
  assert.equal(daemonError, "");
  console.log(
    JSON.stringify({
      sdkOnly: "passed",
      packedDaemon: "passed",
      packedBootstrap: "passed",
      packedCli: "passed",
      packedHistory: "passed",
    }),
  );
} finally {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    const exited = once(daemon, "exit");
    daemon.kill("SIGTERM");
    await exited;
  }
  await rm(directory, { recursive: true, force: true });
}
