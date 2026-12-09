import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "../../packages/sdk/dist/index.js";

const CLI = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

/**
 * The registry of one workspace, as the daemon builds one per workspace over its sign-ins: a provider signed in
 * with a key, and one signed in with OAuth whose token is always about to expire, so every request refreshes it.
 */
function registry(credentials, refreshes) {
  const models = createModels({ credentials });
  const keyed = fauxProvider();
  models.setProvider({
    ...keyed.provider,
    auth: {
      apiKey: {
        name: "Faux key",
        resolve: async ({ credential }) => (credential ? { auth: { apiKey: credential.key } } : undefined),
        login: async (interaction) => ({ type: "api_key", key: await interaction.prompt({ type: "secret", message: "API key" }) }),
      },
    },
  });
  const signed = fauxProvider({ provider: "signed" });
  models.setProvider({
    ...signed.provider,
    auth: {
      oauth: {
        name: "Faux OAuth",
        login: async () => ({ type: "oauth", access: "access-0", refresh: "refresh-0", expires: Date.now() - 1000 }),
        async refresh(credential) {
          refreshes.push(credential.refresh);
          await new Promise((resolve) => setTimeout(resolve, 50));
          const turn = Number(credential.refresh.split("-")[1]) + 1;
          return { type: "oauth", access: `access-${turn}`, refresh: `refresh-${turn}`, expires: Date.now() + 3600000 };
        },
        toAuth: async (credential) => ({ apiKey: credential.access }),
      },
    },
  });
  return { models, keyed, signed };
}
const answer = (key) => ({ prompt: async () => key, notify() {} });

test("provider sign-ins belong to a harness: its directory's .hpi/auth.json, and no other harness's", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-workspace-auth-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const [one, two] = [join(directory, "one"), join(directory, "two")];
  await mkdir(one);
  await mkdir(two);
  const file = (workspace) => join(workspace, ".hpi", "auth.json");
  const saved = async (workspace) => JSON.parse(await readFile(file(workspace), "utf8"));
  /** What the daemon built for each workspace, by its auth file. */
  const built = new Map();
  const refreshes = [];
  let server;
  let client;
  t.after(async () => {
    await client?.close();
    await server?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const open = async () => {
    built.clear();
    server = await Server.open(join(directory, "state"), {
      models: (credentials) => {
        const made = registry(credentials, refreshes);
        built.set(dirname(dirname(credentials.file)), made);
        return made.models;
      },
    });
    client = await connect();
  };
  await open();
  // Sign-ins are managed through a harness, by ID or name. It must be registered and need not run.
  await assert.rejects(client.auth.list(one), (error) => error.code === "harness_not_found");
  await assert.rejects(client.auth.login(one, "faux", answer("k")), (error) => error.code === "harness_not_found");
  let harnessOne = (await client.harnesses.start(one, { name: "one" })).id;
  let harnessTwo = (await client.harnesses.start(two, { name: "two" })).id;
  await client.harnesses.stop("one");
  await client.harnesses.stop("two");
  /** Runs one message in a new conversation and returns the key the provider was called with. */
  const keyUsed = async (workspace, harness, model, provider = "keyed") => {
    const seen = [];
    built.get(workspace)[provider].setResponses([
      (_context, options) => {
        seen.push(options?.apiKey);
        return fauxAssistantMessage("ok");
      },
    ]);
    const conversation = await client.conversations.create(harness, { model });
    const { settlement } = await client.send(harness, conversation.id, "hello", { wait: true });
    return { status: settlement.status, key: seen[0] };
  };

  await t.test("a sign-in is saved in its harness's directory and seen only there", async () => {
    assert.deepEqual(await client.auth.list("one"), []);
    assert.deepEqual(await client.models.list("one"), []);
    assert.deepEqual(await client.auth.login("one", "faux", answer("key-of-one")), { provider: "faux", type: "api_key" });
    assert.deepEqual(await client.auth.list(harnessOne), [{ provider: "faux", type: "api_key" }]);
    assert.deepEqual(await client.auth.list("two"), []);
    assert.ok((await client.models.list("one")).length > 0);
    assert.deepEqual(await client.models.list("two"), []);
    assert.deepEqual(await saved(one), { providers: { faux: { type: "api_key", key: "key-of-one" } } });
    assert.equal((await stat(file(one))).mode & 0o777, 0o600);
    await assert.rejects(stat(file(two)), (error) => error.code === "ENOENT");
    // Nothing is kept with the daemon but the installation's ID.
    await assert.rejects(readFile(join(directory, "state", "auth", "faux.json")), (error) => error.code === "ENOENT");
    await assert.rejects(client.auth.logout("two", "faux"), (error) => error.code === "credential_not_found");
  });

  let model;
  await t.test("a harness uses the sign-ins of its own directory", async () => {
    model = (await client.models.list("one"))[0].model;
    assert.deepEqual([(await client.harnesses.start("one")).id, (await client.harnesses.start("two")).id], [harnessOne, harnessTwo]);
    assert.deepEqual(await keyUsed(one, harnessOne, model), { status: "done", key: "key-of-one" });
    // The other harness knows the provider and has no sign-in for it: the run fails, and the key is not used.
    const without = await keyUsed(two, harnessTwo, model);
    assert.notEqual(without.status, "done");
    assert.equal(without.key, undefined);
    await client.auth.login("two", "faux", answer("key-of-two"));
    assert.deepEqual(await keyUsed(two, harnessTwo, model), { status: "done", key: "key-of-two" });
    assert.deepEqual(await keyUsed(one, harnessOne, model), { status: "done", key: "key-of-one" });
  });

  await t.test("accounts belong to the harness too", async () => {
    assert.deepEqual(await client.auth.login("one", "faux", answer("work-key"), { account: "work" }), { provider: "faux@work", type: "api_key" });
    const account = model.replace("faux/", "faux@work/");
    assert.deepEqual(await keyUsed(one, harnessOne, account), { status: "done", key: "work-key" });
    await assert.rejects(client.models.list("two", { provider: "faux@work" }), (error) => error.code === "provider_not_found");
    await assert.rejects(client.conversations.create(harnessTwo, { model: account }), (error) => error.code === "invalid_model");
    // The same account name in the other workspace is another sign-in.
    await client.auth.login("two", "faux@work", answer("other-work-key"));
    assert.deepEqual(await keyUsed(two, harnessTwo, account), { status: "done", key: "other-work-key" });
    assert.deepEqual(await client.auth.logout("two", "faux@work"), { provider: "faux@work", removed: true });
    assert.deepEqual(Object.keys((await saved(one)).providers).sort(), ["faux", "faux@work"]);
    assert.deepEqual(Object.keys((await saved(two)).providers), ["faux"]);
  });

  await t.test("the file is read on every use, and the daemon keeps what else is in it", async () => {
    const data = await saved(one);
    data.providers.faux.key = "edited-by-hand";
    data.providers["faux@added"] = { type: "api_key", key: "added-by-hand" };
    data.note = "kept";
    await writeFile(file(one), JSON.stringify(data));
    assert.deepEqual(await keyUsed(one, harnessOne, model), { status: "done", key: "edited-by-hand" });
    // An account written by hand is registered when the workspace's sign-ins are next listed.
    assert.deepEqual((await client.auth.list("one")).map((item) => item.provider), ["faux", "faux@added", "faux@work"]);
    assert.deepEqual(await keyUsed(one, harnessOne, model.replace("faux/", "faux@added/")), { status: "done", key: "added-by-hand" });
    await client.auth.logout("one", "faux@added");
    const after = await saved(one);
    assert.equal(after.note, "kept");
    assert.deepEqual(Object.keys(after.providers).sort(), ["faux", "faux@work"]);
    assert.equal((await stat(file(one))).mode & 0o777, 0o600);
  });

  await t.test("a token refresh is written to the harness's file, once for requests that need it together", async () => {
    assert.deepEqual(await client.auth.login("one", "signed", answer("")), { provider: "signed", type: "oauth" });
    const signedModel = (await client.models.list("one", { provider: "signed" }))[0].model;
    const seen = [];
    built.get(one).signed.setResponses(
      [0, 1].map(() => (_context, options) => {
        seen.push(options?.apiKey);
        return fauxAssistantMessage("ok");
      }),
    );
    const conversations = await Promise.all([0, 1].map(() => client.conversations.create(harnessOne, { model: signedModel })));
    const runs = await Promise.all(conversations.map((conversation) => client.send(harnessOne, conversation.id, "hello", { wait: true })));
    assert.deepEqual(runs.map((run) => run.settlement.status), ["done", "done"]);
    assert.deepEqual(refreshes, ["refresh-0"]);
    assert.deepEqual(seen, ["access-1", "access-1"]);
    assert.deepEqual([(await saved(one)).providers.signed.access, (await saved(one)).providers.signed.refresh], ["access-1", "refresh-1"]);
    assert.equal((await saved(two)).providers.signed, undefined);
  });

  await t.test("sign-ins outlive the daemon, and the CLI takes the harness from -h, HPI_HARNESS or the current directory", async () => {
    await client.close();
    await server.close();
    await open();
    assert.deepEqual((await client.auth.list("one")).map((item) => item.provider), ["faux", "faux@work", "signed"]);
    assert.deepEqual(await keyUsed(one, harnessOne, model.replace("faux/", "faux@work/")), { status: "done", key: "work-key" });
    const { HPI_HARNESS: _unset, ...plain } = process.env;
    const run = async (cwd, args, env = {}) =>
      (await promisify(execFile)(process.execPath, [CLI, ...args], { env: { ...plain, ...env }, cwd, timeout: 10000 })).stdout;
    const refused = async (cwd, args, env) => {
      const error = await run(cwd, [...args, "--json"], env).then(() => assert.fail(`hpi ${args.join(" ")} must fail`), (failure) => failure);
      return JSON.parse(error.stderr.trim().split("\n").at(-1)).error;
    };
    const providers = (text) => [...new Set(JSON.parse(text).map((item) => item.provider))];
    assert.deepEqual(providers(await run(one, ["auth", "list", "--json"])), ["faux", "faux@work", "signed"]);
    assert.deepEqual(JSON.parse(await run(one, ["auth", "list", "--json", "-h", "two"])), [{ provider: "faux", type: "api_key" }]);
    assert.deepEqual(providers(await run(directory, ["models", "--json", "-h", harnessTwo])), ["faux"]);
    assert.deepEqual(providers(await run(directory, ["models", "--json"], { HPI_HARNESS: "two" })), ["faux"]);
    // An explicit harness wins over the default one.
    assert.deepEqual(providers(await run(directory, ["auth", "list", "--json", "-h", "one"], { HPI_HARNESS: "two" })), ["faux", "faux@work", "signed"]);
    // A directory without a harness is no workspace: nothing is listed for it, and nothing is written in it.
    for (const args of [["auth", "list"], ["models"], ["mcp", "list"]]) {
      const error = await refused(directory, args);
      assert.equal(error.code, "harness_context_missing", args.join(" "));
      assert.match(error.message, new RegExp(`hpi ${args.join(" ")} -h `));
    }
    assert.equal((await refused(directory, ["auth", "login", "faux"])).code, "harness_context_missing");
    await assert.rejects(stat(join(directory, ".hpi")), (error) => error.code === "ENOENT");
    assert.equal(JSON.parse(await run(two, ["auth", "logout", "faux", "--json"])).removed, true);
    assert.match(await run(two, ["auth", "list"]), /This harness has no saved credentials/);
    assert.match(await run(two, ["models"]), /This harness has no models/);
    assert.deepEqual(await client.auth.list("two"), []);
    assert.deepEqual((await client.auth.list("one")).length, 3);
    // A run in a harness without the sign-in says so, with the command that adds it.
    const unsigned = await client.conversations.create(harnessTwo, { model });
    const told = await run(two, ["send", "hello", "-h", "two", "-c", String(unsigned.id), "--wait"]).catch((error) => error.stdout + error.stderr);
    assert.match(told, /ended without an answer: model_error \(Provider is not configured: faux\)\. Sign the harness in with: hpi auth login faux -h two/);
  });

  await t.test("a daemon that is not this machine's own is told the harness, never this machine's directory", async () => {
    // The same daemon, reached as one on another machine is: by its address, with no local address file to match.
    const { HPI_HARNESS: _unset, ...plain } = process.env;
    const away = { ...plain, HPI_URL: server.url, XDG_RUNTIME_DIR: join(directory, "elsewhere") };
    const run = async (cwd, args, env = {}) =>
      (await promisify(execFile)(process.execPath, [CLI, ...args, "--json"], { env: { ...away, ...env }, cwd, timeout: 10000 })).stdout;
    const refused = async (cwd, args, env) => {
      const error = await run(cwd, args, env).then(() => assert.fail(`hpi ${args.join(" ")} must fail`), (failure) => failure);
      return JSON.parse(error.stderr.trim().split("\n").at(-1)).error;
    };
    const remote = await connect({ url: server.url });
    t.after(() => remote.close());
    assert.equal(remote.local, true);
    // `one` is the directory of a harness there, and still names nothing from here.
    for (const args of [["auth", "list"], ["models"], ["mcp", "list"], ["conversation", "list"], ["harness", "stop"]]) {
      const error = await refused(one, args);
      assert.equal(error.code, "harness_required", args.join(" "));
      assert.deepEqual(error.details.candidates.map((item) => item.name).sort(), ["one", "two"]);
      assert.match(error.message, /Its harnesses: \w{6} \((one|two)\), \w{6} \((one|two)\)\. Name one: hpi .* (one|two), or set HPI_HARNESS\./);
    }
    assert.deepEqual(JSON.parse(await run(one, ["auth", "list", "-h", "two"])), []);
    assert.equal(JSON.parse(await run(directory, ["auth", "list"], { HPI_HARNESS: "one" })).length, 3);
    assert.equal(JSON.parse(await run(directory, ["conversation", "list"], { HPI_HARNESS: harnessOne })).items.length > 0, true);
    // Starting takes a name, an ID or an absolute path there: no directory of this machine is sent.
    const start = await refused(directory, ["harness", "start"]);
    assert.equal(start.code, "harness_required");
    assert.match(start.message, /absolute path on the daemon's machine/);
    const relative = await refused(directory, ["harness", "start", "one-more"]);
    assert.equal(relative.code, "invalid_request");
    assert.match(relative.message, /From another machine, start a harness by name, ID, or absolute path/);
    assert.equal(JSON.parse(await run(directory, ["harness", "start", "two"])).id, harnessTwo);
    const three = join(directory, "three");
    await mkdir(three);
    const made = JSON.parse(await run(directory, ["harness", "start", three, "--name", "three"]));
    assert.deepEqual([made.cwd, made.name, made.actual], [three, "three", "running"]);
  });

  await t.test("a harness must be named, its directory must exist, and its file must be readable", async () => {
    await assert.rejects(client.auth.list("relative"), (error) => error.code === "harness_not_found");
    await assert.rejects(client.models.list(join(directory, "missing")), (error) => error.code === "harness_not_found");
    const bare = await fetch(`${server.url}/v1/auth/list`);
    assert.equal(bare.status, 400);
    const three = join(directory, "three");
    await client.harnesses.stop("three");
    await rm(three, { recursive: true });
    await assert.rejects(client.auth.list("three"), (error) => error.code === "workspace_not_found" && error.message.includes(three));
    await assert.rejects(client.mcp.list("three"), (error) => error.code === "workspace_not_found");
    await mkdir(join(two, ".hpi"), { recursive: true });
    await writeFile(file(two), "{ not json");
    await assert.rejects(client.auth.list("two"), (error) => error.code === "invalid_auth_file" && error.message.includes(file(two)));
    await writeFile(file(two), JSON.stringify({ providers: [] }));
    await assert.rejects(client.auth.login("two", "faux", answer("k")), (error) => error.code === "invalid_auth_file" || error.code === "auth_failed");
  });
});
