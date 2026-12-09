import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { connect } from "../../sdk/dist/index.js";
import { App } from "../dist/app.js";
import { connectOrStart, resolveTarget } from "../dist/setup.js";
import { startDaemon } from "./fixtures/daemon.mjs";

const MAIN = new URL("../dist/main.js", import.meta.url).pathname;
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

const ENTER = "\r";
const ESCAPE = "\x1b";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const CTRL_C = "\x03";
const CTRL_T = "\x14";

/** A terminal that shows nothing: the tests read the screen from the chat's own components. */
class Terminal {
  columns = 100;
  rows = 40;
  kittyProtocolActive = false;
  title = "";
  start(onInput) {
    this.onInput = onInput;
  }
  stop() {}
  async drainInput() {}
  write() {}
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle(title) {
    this.title = title;
  }
  setProgress() {}
  setProgramStatus() {}
}

const plain = (lines) =>
  lines
    .join("\n")
    // Colors, styles, hyperlinks and prompt marks.
    .replace(/\x1b[\]_][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/[ \t]+$/gm, "");

/** One open chat: its screen as text, keys, and a wait for the screen to say something. */
async function open(t, target, options = {}) {
  const terminal = new Terminal();
  let exited;
  const exit = new Promise((resolve) => {
    exited = resolve;
  });
  const app = new App({ target, version, terminal, settings: { tuiMode: "regular" }, exit: exited, ...options });
  const running = app.run();
  const screen = () => plain(app.lines(100));
  const until = async (check, what, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const text = screen();
      if (typeof check === "string" ? text.includes(check) : check(text)) return text;
      if (Date.now() > deadline) assert.fail(`The screen never showed ${what ?? check}:\n${text}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const type = (text) => terminal.onInput(text);
  const say = async (text) => {
    for (const character of text) type(character);
    type(ENTER);
  };
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.quit();
    await exit;
    await running;
  };
  // A failed check must not leave a chat watching its conversation, which would keep the test file alive.
  t.after(close);
  // The header is the last thing the start draws before it reads the harness.
  await until("Headless Pi", "the header");
  return { app, terminal, screen, until, type, say, close };
}

test("the terminal chat", { timeout: 180000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-tui-"));
  const previous = { runtime: process.env.XDG_RUNTIME_DIR, state: process.env.XDG_STATE_HOME, harness: process.env.HPI_HARNESS };
  process.env.XDG_STATE_HOME = join(directory, "state-home");
  delete process.env.HPI_HARNESS;
  const { server } = await startDaemon(join(directory, "daemon"));
  const project = join(directory, "project");
  await mkdir(project);
  const logs = [];
  const log = (message) => logs.push(message);
  const client = await connectOrStart({}, log);
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close();
    for (const [name, value] of [
      ["XDG_RUNTIME_DIR", previous.runtime],
      ["XDG_STATE_HOME", previous.state],
      ["HPI_HARNESS", previous.harness],
    ])
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    await rm(directory, { recursive: true, force: true });
  });
  // Each chat closes its client when it quits, so each gets a connection of its own.
  const target = async (options = { directory: project }) => resolveTarget(await connect(), options, log);

  let first;
  let harnessId;
  await t.test("a folder without a harness gets one, with the message extension, and the agent speaks through its tool", async (t) => {
    const resolved = await target();
    assert.equal(resolved.harness.cwd, project);
    assert.equal(resolved.harness.actual, "running");
    assert.equal(resolved.extension, true);
    harnessId = resolved.harness.id;
    assert.ok((await stat(join(project, ".hpi", "extensions", "hpi-tui", "index.mjs"))).isFile());
    assert.deepEqual(logs, [`Starting a harness for ${project}...`]);
    const chat = await open(t, resolved);
    await chat.until((text) => text.includes(resolved.harness.id) && text.includes("faux-1"), "the footer");
    assert.doesNotMatch(chat.screen(), /#\d/, "no conversation exists before the first message");
    await chat.say("hello there");
    const text = await chat.until("Done.");
    // The user's message, the agent's note, its message through the tool with Markdown drawn, and its closing note.
    assert.match(text, /hello there[\s\S]*Working note: answering through the tool\.[\s\S]*You said: hello there\n\n - one\n - two[\s\S]*Done\./);
    assert.doesNotMatch(text, /message_user|Sent\./, "the message tool is the agent's voice, not a tool box");
    first = Number(/#(\d+)/.exec(text)?.[1]);
    assert.ok(first > 0, "the footer names the new conversation");
    assert.equal(chat.terminal.title, `hpi - ${resolved.harness.id} - project`);
    await chat.close();
  });

  await t.test("reopening shows the conversation again, and tools draw as Pi draws them", async (t) => {
    const chat = await open(t, await target());
    const history = await chat.until("Done.", "the history");
    assert.match(history, /hello there[\s\S]*You said: hello there/);
    assert.match(history, new RegExp(`#${first}\\b`));
    await chat.say("run bash please");
    const bash = await chat.until("The tool returned:");
    assert.match(bash, /I should run a command\.[\s\S]*\$ echo hello from bash\n\n hello from bash/);
    await chat.say("now a script");
    const script = await chat.until((text) => text.includes("✓ bash") && /two[\s\S]*The tool returned:[\s\S]*The tool returned:/.test(text), "the script's row");
    // Calls made by the script are rows of its own box, and the script's header line is not repeated in it.
    assert.match(script, /codemode\n const a = await tools\.bash[\s\S]*✓ bash \{"command":"echo one"\}[\s\S]*✓ bash \{"command":"echo two"\}/);
    assert.equal(script.split("$ echo one").length, 1, "a nested call gets no box of its own");
    chat.type(CTRL_T);
    const hidden = await chat.until("Thinking blocks: hidden");
    assert.doesNotMatch(hidden, /Working note/);
    assert.match(hidden, /You said: hello there/, "what the agent sent stays when its notes are hidden");
    await chat.close();
  });

  await t.test("commands: new, resume, fork, model, and the ones Pi has that Headless Pi does not", async (t) => {
    const chat = await open(t, await target());
    await chat.until("The tool returned:", "the history");
    await chat.say("/tree");
    await chat.until("/tree is not available in Headless Pi");
    await chat.say("/new");
    const fresh = await chat.until("New conversation started");
    assert.doesNotMatch(fresh, /hello there/);
    await chat.say("second conversation");
    const second = await chat.until("You said: second conversation");
    const id = Number(/#(\d+)/.exec(second)?.[1]);
    assert.notEqual(id, first);
    await chat.say("/resume");
    const list = await chat.until("Resume conversation");
    assert.match(list, new RegExp(`#${id} ✓\\s+second conversation · faux-1`));
    assert.match(list, new RegExp(`#${first}\\s+hello there · faux-1`));
    chat.type(DOWN);
    chat.type(ENTER);
    await chat.until((text) => text.includes("now a script") && !text.includes("Resume conversation"), "the first conversation");
    // Fork from the last user message: everything before it, and the message back in the editor.
    await chat.say("/fork");
    await chat.until("Message 3 of 3");
    chat.type(ENTER);
    const forked = await chat.until((text) => new RegExp(`Forked conversation #${first} into #\\d+`).test(text), "the fork");
    assert.match(forked, /run bash please[\s\S]*hello from bash/);
    assert.equal(forked.split("now a script").length, 2, "the forked message is only in the editor");
    assert.doesNotMatch(forked, /codemode/);
    chat.type(CTRL_C);
    await chat.say("/model faux/faux-1");
    await chat.until("Model: faux-1");
    await chat.say("/session");
    const info = await chat.until("Session Info");
    assert.match(info, /Agent messages: sent with message_user/);
    // A clone is a fork of everything, with nothing put in the editor.
    const before = Number(/#(\d+)\n/.exec(chat.screen().split("\n").slice(-3).join("\n") + "\n")?.[1]);
    await chat.say("/clone");
    const cloned = await chat.until((text) => new RegExp(`Forked conversation #${before} into #\\d+`).test(text), "the clone");
    assert.match(cloned, /run bash please[\s\S]*hello from bash/);
    await chat.say("/compact");
    const compacted = await chat.until((text) => /Compacted|Error:/.test(text), "the end of the compaction");
    assert.doesNotMatch(compacted, /Error:/);
    await chat.close();
  });

  await t.test("a message sent while the agent works waits above the editor, and an interrupt gives it back", async (t) => {
    const chat = await open(t, await target(), { fresh: true });
    await chat.say("slow please");
    await chat.until("slow please");
    await chat.say("change of plan");
    const waiting = await chat.until("Steering: change of plan");
    assert.doesNotMatch(waiting, /That took five seconds/);
    chat.type(ESCAPE);
    const aborted = await chat.until("Operation aborted");
    assert.doesNotMatch(aborted, /Steering:/);
    assert.match(aborted.split("\n").slice(-5).join("\n"), /change of plan/, "the waiting message is back in the editor");
    await chat.close();
  });

  await t.test("signing in runs in Pi's dialog, and the daemon saves the credential in the harness's folder", async (t) => {
    const chat = await open(t, await target());
    await chat.say("/login openrouter");
    await chat.until("Select authentication method for OpenRouter:");
    chat.type(DOWN);
    chat.type(ENTER);
    await chat.until("Enter OpenRouter API key");
    for (const character of "sk-test-key") chat.type(character);
    chat.type(ENTER);
    await chat.until("Logged in to OpenRouter");
    assert.deepEqual(await client.auth.list(harnessId), [{ provider: "openrouter", type: "api_key" }]);
    const saved = JSON.parse(await readFile(join(project, ".hpi", "auth.json"), "utf8"));
    assert.equal(saved.providers.openrouter.type, "api_key");
    assert.ok(JSON.stringify(saved.providers.openrouter).includes("sk-test-key"));
    await chat.say("/logout");
    await chat.until("Select provider to logout:");
    chat.type(ENTER);
    await chat.until("Logged out of openrouter");
    assert.deepEqual(await client.auth.list(harnessId), []);
    await chat.close();
  });

  await t.test("a harness that exists is used as it is: nothing is installed, and plain answers are the agent's messages", async (t) => {
    const other = join(directory, "other");
    await mkdir(other);
    const harness = await client.harnesses.start(other, { name: "other" });
    const resolved = await target({ harness: "other" });
    assert.equal(resolved.harness.id, harness.id);
    assert.equal(resolved.extension, false);
    await assert.rejects(stat(join(other, ".hpi", "extensions")), { code: "ENOENT" });
    const chat = await open(t, resolved);
    await chat.say("plain please");
    const text = await chat.until("You said: plain please");
    assert.doesNotMatch(text, /Working note/);
    chat.type(CTRL_T);
    assert.match(await chat.until("Thinking blocks: hidden"), /You said: plain please/, "a plain answer is not a note");
    await chat.say("/session");
    assert.match(await chat.until("Session Info"), /Harness: other \([a-z0-9]{6}\)[\s\S]*Agent messages: plain assistant messages/);
    await chat.close();
    await assert.rejects(target({ harness: "missing" }), { code: "harness_not_found" });
  });

  await t.test("a daemon reached by address, not this machine's own, needs the harness named, and gets nothing installed", async (t) => {
    const { url } = await client.health();
    const runtime = process.env.XDG_RUNTIME_DIR;
    // With no address file of its own, this process cannot tell that the daemon is on this machine.
    process.env.XDG_RUNTIME_DIR = join(directory, "elsewhere");
    await mkdir(process.env.XDG_RUNTIME_DIR);
    t.after(() => {
      process.env.XDG_RUNTIME_DIR = runtime;
    });
    const remote = await connectOrStart({ url }, log);
    t.after(() => remote.close().catch(() => {}));
    assert.equal(remote.local, false);
    await assert.rejects(resolveTarget(remote, { directory: project }, log), { code: "harness_required" });
    const resolved = await resolveTarget(remote, { harness: harnessId }, log);
    assert.equal(resolved.harness.cwd, project);
    assert.equal(resolved.extension, false, "the chat cannot see the other machine's folder");
    // The harness there has the extension all the same, so a new conversation gets it and speaks through the tool.
    const chat = await open(t, resolved, { fresh: true });
    await chat.say("from far away");
    const text = await chat.until("Done.");
    assert.match(text, /Working note: answering through the tool\.[\s\S]*You said: from far away/);
    chat.type(CTRL_T);
    const hidden = await chat.until("Thinking blocks: hidden");
    assert.doesNotMatch(hidden, /Working note/);
    await chat.say("/session");
    assert.match(await chat.until("Session Info"), /\(another machine\)[\s\S]*Agent messages: sent with message_user/);
    await chat.close();
  });

  await t.test("the command: help, version, and a refusal without a terminal", async () => {
    const run = promisify(execFile);
    assert.match((await run(process.execPath, [MAIN, "--help"])).stdout, /^Usage: hpi-tui \[options\] \[directory\]/);
    assert.equal((await run(process.execPath, [MAIN, "--version"])).stdout, `${version}\n`);
    await assert.rejects(run(process.execPath, [MAIN]), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /hpi-tui needs a terminal/);
      return true;
    });
    await assert.rejects(run(process.execPath, [MAIN, "--nope"]), (error) => error.code === 2 && /Usage: hpi-tui/.test(error.stderr));
  });
});
