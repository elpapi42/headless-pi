import test from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
const exec = promisify(execFile);
import { readFileSync } from "node:fs";
const cli = new URL("../dist/main.js", import.meta.url).pathname;
const released = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const env = {
  ...process.env,
  XDG_RUNTIME_DIR: "/tmp/no-hpi-cli-test-daemon",
  NO_COLOR: "1",
};

test("help is readable, command-specific, and works without a daemon", async () => {
  for (const args of [
    [],
    ["--help"],
    ["harness", "--help"],
    ["help", "harness", "start"],
    ["harness", "start", "--help"],
  ]) {
    const result = await exec(process.execPath, [cli, ...args], { env });
    assert.match(result.stdout, /Usage: hpi/);
    assert.equal(result.stderr, "");
    assert.ok(!result.stdout.includes("\u001b"));
  }
  const result = await exec(
    process.execPath,
    [cli, "conversation", "create", "--help"],
    { env },
  );
  assert.match(result.stdout, /--model/);
  assert.match(result.stdout, /--fork/);
  assert.match(result.stdout, /Examples:/);
  assert.match(result.stdout, /--json/);
  const version = await exec(process.execPath, [cli, "--version"], { env });
  assert.equal(version.stdout, `${released}\n`);
});

test("literal --json after the argument delimiter does not select machine output", async () => {
  await assert.rejects(
    exec(
      process.execPath,
      [cli, "send", "worker", "not-a-number", "--", "--json"],
      { env },
    ),
    (error) => {
      assert.equal(error.stdout, "");
      assert.match(error.stderr, /Error \[invalid_argument\]/);
      assert.ok(!error.stderr.startsWith("{"));
      return true;
    },
  );
});

test("help and version support JSON with either flag order and every command accepts --json", async () => {
  for (const args of [
    ["--json", "--help"],
    ["--help", "--json"],
  ]) {
    const result = await exec(process.execPath, [cli, ...args], { env });
    const help = JSON.parse(result.stdout);
    assert.equal(help.command, "hpi");
    assert.equal(help.commands.length, 30);
    assert.equal(result.stderr, "");
  }
  for (const args of [
    ["--json", "--version"],
    ["--version", "--json"],
  ])
    assert.equal(
      JSON.parse((await exec(process.execPath, [cli, ...args], { env })).stdout)
        .version,
      released,
    );
  for (const command of [
    ["daemon", "start"],
    ["daemon", "stop"],
    ["daemon", "restart"],
    ["harness", "start"],
    ["harness", "list"],
    ["harness", "stop"],
    ["harness", "destroy"],
    ["conversation", "create"],
    ["conversation", "configure"],
    ["conversation", "list"],
    ["send"],
    ["watch"],
    ["status"],
    ["compact"],
    ["abort"],
    ["auth", "login"],
    ["auth", "list"],
    ["auth", "logout"],
    ["mcp", "add"],
    ["mcp", "add-json"],
    ["mcp", "list"],
    ["mcp", "login"],
    ["mcp", "logout"],
    ["mcp", "remove"],
    ["mcp", "reconnect"],
    ["models"],
  ]) {
    const result = await exec(
      process.execPath,
      [cli, ...command, "--help", "--json"],
      { env },
    );
    const help = JSON.parse(result.stdout);
    assert.equal(help.command, "hpi " + command.join(" "));
    assert.ok(help.options.some((option) => option.flags === "--json"));
    assert.equal(result.stderr, "");
  }
});

test("invalid arguments fail before connecting and use the requested output mode", async () => {
  for (const args of [
    ["harness", "list", "--state-dir", "/tmp/unused"],
    ["daemon", "stop", "--state-dir", "/tmp/unused"],
    ["daemon", "restart", "--state-dir", "/tmp/unused"],
    ["send"],
    ["conversation", "create", "worker"],
    ["conversation", "create", "worker", "--model", "p/m", "--at", "2"],
    ["send", "worker", "not-a-number", "hello"],
    ["send", "worker", "1", "hello", "--when-busy", "invalid"],
    ["conversation", "list", "worker", "--limit", "0"],
    ["harness", "create"],
    ["conversation", "create", "--model", "p/m", "--extensions", "alpha"],
    ["conversation", "create", "--model", "p/m", "--inherit-extensions"],
    ["conversation", "create", "--model", "p/m", "--add-extension", ""],
    ["conversation", "configure", "--extensions", "alpha"],
    ["conversation", "configure", "--inherit-extensions", "--add-extension", "alpha"],
    ["conversation", "configure", "--remove-extension", "beta", "--inherit-extensions"],
    ["harness", "list", "extra"],
    ["send", "two", "arguments"],
    ["send", "worker", "1", "hello", "-H", "another"],
    ["send", "worker", "1", "hello", "-c", "2"],
    ["send", "hello", "-h", "worker", "-h", "another"],
    ["send", "hello", "-c", "1", "-c", "2"],
    ["send", "hello", "-c", "0"],
    ["watch", "worker", "-H", "another"],
    ["watch", "--tree"],
    ["watch", "-h", "worker", "--tree"],
    ["harness", "stop", "worker", "-H", "another"],
    ["harness", "start", "worker", "-H", "another"],
    ["conversation", "list", "worker", "-H", "another"],
    ["compact", "worker"],
    ["status", "worker"],
    ["status", "--wait", "soon"],
    ["abort", "worker", "1", "-c", "2"],
  ]) {
    for (const json of [false, true]) {
      await assert.rejects(
        exec(process.execPath, [cli, ...args, ...(json ? ["--json"] : [])], {
          env,
        }),
        (error) => {
          assert.equal(error.stdout, "");
          assert.equal(error.code, 1);
          if (json)
            assert.ok(
              [
                "invalid_argument",
                "model_required",
                "unknown_command",
              ].includes(JSON.parse(error.stderr).error.code),
              error.stderr,
            );
          else {
            assert.match(error.stderr, /Error/);
            assert.ok(!error.stderr.startsWith("{"));
          }
          assert.ok(!error.stderr.includes("\u001b"));
          return true;
        },
      );
    }
  }
});

test("contextual command help explains targets and preserves harness-wide watch", async () => {
  for (const command of [
    ["harness", "start"], ["harness", "stop"], ["harness", "destroy"],
    ["conversation", "create"], ["conversation", "configure"], ["conversation", "list"],
    ["send"], ["watch"], ["status"], ["compact"], ["abort"],
  ]) {
    const result = await exec(process.execPath, [cli, ...command, "--help", "--json"], { env });
    const help = JSON.parse(result.stdout);
    assert.equal(
      help.options.some((option) => option.flags === "-h, --harness <id|name>"),
      command[0] !== "harness",
    );
    assert.ok(help.options.some((option) => option.flags === "--help"));
    assert.ok(!help.options.some((option) => option.flags === "-h, --help"));
    assert.equal(help.arguments.length, command[0] === "harness" || command[0] === "send" ? 1 : 0);
    if (["send", "watch", "status", "compact", "abort"].includes(command[0]))
      assert.ok(help.options.some((option) => option.flags === "-c, --conversation <id>"));
    if (command[0] === "conversation" && command[1] === "configure")
      assert.ok(help.options.some((option) => option.flags === "-c, --conversation <id>"));
    if (command[0] === "status") {
      assert.ok(help.options.some((option) => option.flags === "--tree"));
      assert.ok(help.options.some((option) => option.flags === "--wait [idle|busy]"));
    }
    if (command[0] === "watch") {
      assert.ok(help.options.some((option) => option.flags === "--tree"));
      assert.match(help.options.find((option) => option.flags.includes("--conversation")).description, /all conversations/);
      assert.equal(help.options.find((option) => option.flags === "--from <now|start|cursor>").default,"now");
      assert.ok(!help.options.some((option) => option.flags.startsWith("--after")));
    }
  }
});

test("harness lifecycle commands reject named targets before connecting", async () => {
  for (const action of ["start", "stop", "destroy"]) {
    for (const flag of ["-h", "-H", "--harness"]) {
      for (const json of [false, true]) {
        await assert.rejects(
          exec(process.execPath, [cli, "harness", action, flag, "worker", ...(json ? ["--json"] : [])], { env }),
          (error) => {
            assert.equal(error.stdout, "");
            assert.equal(error.code, 1);
            if (json) assert.equal(JSON.parse(error.stderr).error.code, "invalid_argument");
            assert.match(error.stderr, /unknown option/);
            return true;
          },
        );
      }
    }
  }
});


test("other harness-scoped commands reject positional targets and uppercase flags", async () => {
  const forms = [
    ["conversation","create","worker","--model","p/m"],
    ["conversation","list","worker"],
    ["conversation","configure","109","--inherit-extensions"],
    ["watch","worker"],
    ["send","worker","2","hello"],
    ["compact","worker","2"],
    ["abort","worker","2"],
    ["conversation","create","-H","worker","--model","p/m"],
    ["conversation","list","-H","worker"],
    ["watch","-H","worker"],
    ["send","hello","-H","worker"],
    ["compact","-H","worker"],
    ["abort","-H","worker"],
    ["watch","-h"],
    ["watch","--after","cursor"],
  ];
  for (const args of forms) {
    await assert.rejects(exec(process.execPath,[cli,...args,"--json"],{env}),error=>{
      assert.equal(error.stdout,"");
      assert.equal(error.code,1);
      assert.equal(JSON.parse(error.stderr).error.code,"invalid_argument");
      return true;
    });
  }
});
