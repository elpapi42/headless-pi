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

test("provider sign-ins belong to a workspace: its .hpi/auth.json, and no other workspace's", { timeout: 60000 }, async (t) => {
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

  await t.test("a sign-in is saved in its workspace and seen only there", async () => {
    assert.deepEqual(await client.auth.list(one), []);
    assert.deepEqual(await client.models.list(one), []);
    assert.deepEqual(await client.auth.login(one, "faux", answer("key-of-one")), { provider: "faux", type: "api_key" });
    assert.deepEqual(await client.auth.list(one), [{ provider: "faux", type: "api_key" }]);
    assert.deepEqual(await client.auth.list(two), []);
    assert.ok((await client.models.list(one)).length > 0);
    assert.deepEqual(await client.models.list(two), []);
    assert.deepEqual(await saved(one), { providers: { faux: { type: "api_key", key: "key-of-one" } } });
    assert.equal((await stat(file(one))).mode & 0o777, 0o600);
    await assert.rejects(stat(file(two)), (error) => error.code === "ENOENT");
    // Nothing is kept with the daemon but the installation's ID.
    await assert.rejects(readFile(join(directory, "state", "auth", "faux.json")), (error) => error.code === "ENOENT");
    await assert.rejects(client.auth.logout(two, "faux"), (error) => error.code === "credential_not_found");
  });

  let model;
  let harnessOne;
  let harnessTwo;
  await t.test("a harness uses the sign-ins of its own directory", async () => {
    model = (await client.models.list(one))[0].model;
    harnessOne = (await client.harnesses.start(one)).id;
    harnessTwo = (await client.harnesses.start(two)).id;
    assert.deepEqual(await keyUsed(one, harnessOne, model), { status: "done", key: "key-of-one" });
    // The other workspace knows the provider and has no sign-in for it: the run fails, and the key is not used.
    const without = await keyUsed(two, harnessTwo, model);
    assert.notEqual(without.status, "done");
    assert.equal(without.key, undefined);
    await client.auth.login(two, "faux", answer("key-of-two"));
    assert.deepEqual(await keyUsed(two, harnessTwo, model), { status: "done", key: "key-of-two" });
    assert.deepEqual(await keyUsed(one, harnessOne, model), { status: "done", key: "key-of-one" });
  });

  await t.test("accounts belong to the workspace too", async () => {
    assert.deepEqual(await client.auth.login(one, "faux", answer("work-key"), { account: "work" }), { provider: "faux@work", type: "api_key" });
    const account = model.replace("faux/", "faux@work/");
    assert.deepEqual(await keyUsed(one, harnessOne, account), { status: "done", key: "work-key" });
    await assert.rejects(client.models.list(two, { provider: "faux@work" }), (error) => error.code === "provider_not_found");
    await assert.rejects(client.conversations.create(harnessTwo, { model: account }), (error) => error.code === "invalid_model");
    // The same account name in the other workspace is another sign-in.
    await client.auth.login(two, "faux@work", answer("other-work-key"));
    assert.deepEqual(await keyUsed(two, harnessTwo, account), { status: "done", key: "other-work-key" });
    assert.deepEqual(await client.auth.logout(two, "faux@work"), { provider: "faux@work", removed: true });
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
    assert.deepEqual((await client.auth.list(one)).map((item) => item.provider), ["faux", "faux@added", "faux@work"]);
    assert.deepEqual(await keyUsed(one, harnessOne, model.replace("faux/", "faux@added/")), { status: "done", key: "added-by-hand" });
    await client.auth.logout(one, "faux@added");
    const after = await saved(one);
    assert.equal(after.note, "kept");
    assert.deepEqual(Object.keys(after.providers).sort(), ["faux", "faux@work"]);
    assert.equal((await stat(file(one))).mode & 0o777, 0o600);
  });

  await t.test("a token refresh is written to the workspace's file, once for requests that need it together", async () => {
    assert.deepEqual(await client.auth.login(one, "signed", answer("")), { provider: "signed", type: "oauth" });
    const signedModel = (await client.models.list(one, { provider: "signed" }))[0].model;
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

  await t.test("sign-ins outlive the daemon, and the CLI takes the workspace from -w or the current directory", async () => {
    await client.close();
    await server.close();
    await open();
    assert.deepEqual((await client.auth.list(one)).map((item) => item.provider), ["faux", "faux@work", "signed"]);
    assert.deepEqual(await keyUsed(one, harnessOne, model.replace("faux/", "faux@work/")), { status: "done", key: "work-key" });
    const run = async (cwd, ...args) => (await promisify(execFile)(process.execPath, [CLI, ...args], { env: process.env, cwd, timeout: 10000 })).stdout;
    assert.deepEqual(JSON.parse(await run(one, "auth", "list", "--json")).map((item) => item.provider), ["faux", "faux@work", "signed"]);
    assert.deepEqual(JSON.parse(await run(one, "auth", "list", "--json", "-w", two)), [{ provider: "faux", type: "api_key" }]);
    assert.match(await run(two, "auth", "list", "-w", directory), /No saved credentials in this workspace/);
    assert.deepEqual(JSON.parse(await run(directory, "models", "--json")), []);
    assert.deepEqual(
      [...new Set(JSON.parse(await run(directory, "models", "--json", "-w", two)).map((item) => item.provider))],
      ["faux"],
    );
    assert.equal(JSON.parse(await run(two, "auth", "logout", "faux", "--json")).removed, true);
    assert.deepEqual(await client.auth.list(two), []);
    assert.deepEqual((await client.auth.list(one)).length, 3);
    // A run in a workspace without the sign-in says so, with the command that adds it.
    const unsigned = await client.conversations.create(harnessTwo, { model });
    const told = await run(two, "send", "hello", "-h", harnessTwo, "-c", String(unsigned.id), "--wait").catch((error) => error.stdout + error.stderr);
    assert.match(told, /ended without an answer: model_error \(Provider is not configured: faux\)\. Sign the harness's workspace in with: hpi auth login faux -w <its directory>/);
  });

  await t.test("a workspace must be named, and its file must be readable", async () => {
    await assert.rejects(client.auth.list("relative"), (error) => error.code === "invalid_request");
    await assert.rejects(client.models.list(join(directory, "missing")), (error) => error.code === "workspace_not_found");
    const bare = await fetch(`${server.url}/v1/auth/list`);
    assert.equal(bare.status, 400);
    await mkdir(join(two, ".hpi"), { recursive: true });
    await writeFile(file(two), "{ not json");
    await assert.rejects(client.auth.list(two), (error) => error.code === "invalid_auth_file" && error.message.includes(file(two)));
    await writeFile(file(two), JSON.stringify({ providers: [] }));
    await assert.rejects(client.auth.login(two, "faux", answer("k")), (error) => error.code === "invalid_auth_file" || error.code === "auth_failed");
  });
});
