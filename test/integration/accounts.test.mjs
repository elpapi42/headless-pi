import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import { Credentials } from "../../packages/sdk/dist/daemon/auth.js";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "../../packages/sdk/dist/index.js";

/** A faux provider that is configured only by a saved API key, like a real provider without ambient keys. */
function keyed(credentials) {
  const models = createModels({ credentials });
  const faux = fauxProvider();
  const control = { fail: false };
  models.setProvider({
    ...faux.provider,
    // Present on some built-in providers; the account must translate IDs on both sides of it.
    filterModels: (list, credential) => {
      assert.ok(list.every((model) => model.provider === "faux"));
      return credential?.key === "hide-all" ? [] : list;
    },
    auth: {
      apiKey: {
        name: "Faux key",
        resolve: async ({ credential }) =>
          credential ? { auth: { apiKey: credential.key } } : undefined,
        login: async (interaction) => {
          const key = await interaction.prompt({
            type: "secret",
            message: "API key",
          });
          if (control.fail) throw new Error("rejected " + key);
          return { type: "api_key", key };
        },
      },
    },
  });
  return { models, faux, control };
}
const answer = (key) => ({ prompt: async () => key, notify() {} });

test(
  "named accounts give one provider several credentials, survive a restart, and list only usable models",
  { timeout: 30000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "hpi-accounts-"));
    const previous = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = join(dir, "run");
    const state = join(dir, "state");
    // The workspace's sign-ins: its .hpi/auth.json. The registry below is built on the same file.
    const project = join(dir, "project");
    await mkdir(project);
    const credentials = new Credentials(project);
    let server, client;
    try {
      let { models, faux, control } = keyed(credentials);
      server = await Server.open(state, { models });
      client = await connect();
      // Sign-ins are managed through a harness: they are kept in its directory.
      await client.harnesses.start(project, { name: "work-project" });

      // Nothing is configured yet: the base provider has no key.
      assert.deepEqual(await client.models.list("work-project"), []);
      assert.deepEqual(await client.auth.list("work-project"), []);

      assert.deepEqual(
        await client.auth.login("work-project", "faux", answer("work-key"), { account: "work" }),
        { provider: "faux@work", type: "api_key" },
      );
      assert.deepEqual(
        await client.auth.login("work-project", "faux@home", answer("home-key")),
        { provider: "faux@home", type: "api_key" },
      );
      assert.equal((await credentials.read("faux@work")).key, "work-key");
      assert.equal((await credentials.read("faux@home")).key, "home-key");
      assert.equal(await credentials.read("faux"), undefined);
      assert.deepEqual(await client.auth.list("work-project"), [
        { provider: "faux@home", type: "api_key" },
        { provider: "faux@work", type: "api_key" },
      ]);

      // The unnamed provider stays unconfigured; each account lists the base catalog under its own ID.
      const listed = await client.models.list("work-project");
      assert.deepEqual(
        [...new Set(listed.map((model) => model.provider))].sort(),
        ["faux@home", "faux@work"],
      );
      const first = listed.find((model) => model.provider === "faux@work");
      assert.equal(first.model, "faux@work/" + first.id);
      assert.equal(typeof first.contextWindow, "number");
      assert.ok(Array.isArray(first.input));
      assert.deepEqual(
        (await client.models.list("work-project", { provider: "faux@home" })).map(
          (model) => model.provider,
        ),
        listed.filter((m) => m.provider === "faux@home").map(() => "faux@home"),
      );
      assert.deepEqual(await client.models.list("work-project", { provider: "faux" }), []);
      await assert.rejects(
        client.models.list("work-project", { provider: "missing" }),
        (error) => error.code === "provider_not_found",
      );

      // A conversation on an account uses that account's key, and the provider sees its own ID.
      const seen = [];
      const record = (text) => (_context, options, _state, model) => {
        seen.push({ provider: model.provider, key: options?.apiKey });
        return fauxAssistantMessage(text);
      };
      faux.setResponses([record("from work"), record("from home")]);
      const harness = await client.harnesses.start(join(dir, "project"));
      const work = await client.conversations.create(harness.id, {
        model: first.model,
      });
      assert.equal(work.model, first.model);
      const home = await client.conversations.create(harness.id, {
        model: "faux@home/" + first.id,
      });
      assert.equal(
        (await client.send(harness.id, work.id, "hello", { wait: true }))
          .settlement.status,
        "done",
      );
      assert.equal(
        (await client.send(harness.id, home.id, "hello", { wait: true }))
          .settlement.status,
        "done",
      );
      assert.deepEqual(seen, [
        { provider: "faux", key: "work-key" },
        { provider: "faux", key: "home-key" },
      ]);

      // Bad names and unknown providers are refused before any prompt.
      const never = {
        prompt: async () => assert.fail("must not prompt"),
        notify() {},
      };
      for (const [provider, options] of [
        ["faux", { account: "Not Valid" }],
        ["faux@work", { account: "again" }],
        ["faux@", {}],
      ])
        await assert.rejects(
          client.auth.login("work-project", provider, never, options),
          (error) => error.code === "invalid_account",
          JSON.stringify([provider, options]),
        );
      await assert.rejects(
        client.auth.login("work-project", "missing", never, { account: "work" }),
        (error) => error.code === "provider_not_found",
      );

      // A first login that fails leaves no account behind.
      control.fail = true;
      await assert.rejects(
        client.auth.login("work-project", "faux", answer("bad-key"), { account: "tmp" }),
        (error) => error.code === "auth_failed",
      );
      control.fail = false;
      assert.equal(models.getProvider("faux@tmp"), undefined);
      await assert.rejects(
        client.models.list("work-project", { provider: "faux@tmp" }),
        (error) => error.code === "provider_not_found",
      );
      // A failed login to an existing account keeps the account and its credential.
      control.fail = true;
      await assert.rejects(
        client.auth.login("work-project", "faux@work", answer("bad-key")),
        (error) => error.code === "auth_failed",
      );
      control.fail = false;
      assert.ok(models.getProvider("faux@work"));
      assert.equal((await credentials.read("faux@work")).key, "work-key");

      // The human and JSON CLI read the same data.
      const cli = new URL("../../packages/cli/dist/main.js", import.meta.url)
        .pathname;
      const run = async (...args) =>
        (
          await promisify(execFile)(process.execPath, [cli, ...args], {
            env: process.env,
            timeout: 10000,
          })
        ).stdout;
      assert.deepEqual(JSON.parse(await run("models", "--json", "-h", "work-project")), listed);
      assert.match(await run("models", "--provider", "faux@work", "-h", "work-project"), /^MODEL +NAME/);
      assert.match(await run("auth", "list", "-h", "work-project"), /faux@home +API key\nfaux@work +API key/);

      // Accounts are restored from their credentials before harnesses recover.
      await client.close();
      await server.close();
      ({ models, faux, control } = keyed(credentials));
      faux.setResponses([record("after restart")]);
      server = await Server.open(state, { models });
      client = await connect();
      assert.ok(models.getProvider("faux@work"));
      assert.deepEqual(await client.models.list("work-project"), listed);
      seen.length = 0;
      assert.equal(
        (await client.send(harness.id, work.id, "again", { wait: true }))
          .settlement.status,
        "done",
      );
      assert.deepEqual(seen, [{ provider: "faux", key: "work-key" }]);

      // Logout removes the credential and the account with it.
      assert.deepEqual(await client.auth.logout("work-project", "faux@work"), {
        provider: "faux@work",
        removed: true,
      });
      assert.equal(await credentials.read("faux@work"), undefined);
      assert.equal(models.getProvider("faux@work"), undefined);
      assert.deepEqual(await client.auth.list("work-project"), [
        { provider: "faux@home", type: "api_key" },
      ]);
      await assert.rejects(
        client.auth.logout("work-project", "faux@work"),
        (error) => error.code === "credential_not_found",
      );
      assert.equal(
        JSON.parse(await run("auth", "logout", "faux@home", "--json", "-h", "work-project")).removed,
        true,
      );
      assert.deepEqual(await client.models.list("work-project"), []);
    } finally {
      await client?.close();
      await server?.close();
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = previous;
      await rm(dir, { recursive: true, force: true });
    }
  },
);
