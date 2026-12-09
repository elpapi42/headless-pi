import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "../../packages/sdk/dist/index.js";
import { mcpServer } from "../../packages/sdk/test/fixtures/mcp-http.mjs";

/** A port nothing listens on, on either loopback family. */
async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

/** Whether something accepts connections at `host:port`. */
async function listening(host, port) {
  try {
    await fetch(`http://${host}:${port}/`);
    return true;
  } catch {
    return false;
  }
}

async function page(url) {
  const response = await fetch(url);
  return { status: response.status, type: response.headers.get("content-type"), html: await response.text() };
}

function waitFor(check, what, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (check()) resolve();
      else if (Date.now() - started > timeoutMs) reject(new Error(`Timed out waiting for ${what}`));
      else setTimeout(tick, 10);
    };
    tick();
  });
}

/**
 * A provider that signs in like pi-ai's browser flows do, except that it does not listen for the redirect itself,
 * as when the daemon is on another machine: it shows the link, takes the address from the paste prompt, and wants
 * the code and state it expects in it. `flow` is set by each test.
 */
function redirectProvider(flow) {
  const faux = fauxProvider();
  return {
    ...faux.provider,
    auth: {
      oauth: {
        name: "Redirect OAuth",
        async login(interaction) {
          const link = `https://provider.example/authorize?response_type=code&state=${flow.state}&redirect_uri=${encodeURIComponent(flow.redirect)}`;
          const ask = () => interaction.prompt({ type: "manual_code", message: "Paste the redirect URL", signal: interaction.signal });
          let pasted;
          if (flow.promptAfterBrowser) {
            interaction.notify({ type: "auth_url", url: link });
            await flow.promptAfterBrowser;
            pasted = await ask();
          } else {
            const pending = ask();
            interaction.notify({ type: "auth_url", url: link });
            pasted = await pending;
          }
          flow.pasted.push(pasted);
          const url = new URL(pasted);
          if (url.searchParams.get("code") !== "GOOD" || url.searchParams.get("state") !== flow.state) throw new Error("bad code");
          return { type: "oauth", access: "synthetic-access", refresh: "synthetic-refresh", expires: Date.now() + 3600000 };
        },
        async refresh(credential) {
          return credential;
        },
        async toAuth(credential) {
          return { apiKey: credential.access };
        },
      },
    },
  };
}

/** A person whose paste prompt stays unanswered until it is withdrawn, unless `paste` gives an answer. */
function person(onLink, paste) {
  const seen = { prompts: [], withdrawn: 0, links: [] };
  return {
    seen,
    notify(event) {
      if (event.type !== "auth_url") return;
      seen.links.push(event.url);
      onLink?.(event.url);
    },
    async prompt(prompt) {
      seen.prompts.push(prompt.type);
      if (paste) return paste();
      return new Promise((_, reject) =>
        prompt.signal.addEventListener("abort", () => {
          seen.withdrawn++;
          reject(new Error("withdrawn"));
        }),
      );
    },
  };
}

test("a client that names the daemon's address catches the sign-in redirect on its own machine", { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-remote-signin-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const flow = { state: "", redirect: "", pasted: [], promptAfterBrowser: undefined };
  const models = createModels();
  models.setProvider(redirectProvider(flow));
  let server;
  let remote;
  let local;
  t.after(async () => {
    await remote?.close();
    await local?.close();
    await server?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const workspace = join(directory, "project");
  await mkdir(workspace, { recursive: true });
  server = await Server.open(join(directory, "state"), { models });
  remote = await connect({ url: server.url });
  local = await connect();
  await local.harnesses.start(workspace, { name: "signin" });
  // Both reach this machine's own daemon; only the one given its address acts as a client on another machine.
  assert.deepEqual([remote.local, local.local], [true, true]);
  const begin = async (state) => {
    const port = await freePort();
    Object.assign(flow, { state, redirect: `http://localhost:${port}/auth/callback`, pasted: [], promptAfterBrowser: undefined });
    return { port, callback: `http://127.0.0.1:${port}/auth/callback` };
  };

  await t.test("the browser's request answers the paste prompt, and its page waits for the outcome", async () => {
    const { port, callback } = await begin("state-1");
    const pages = {};
    const human = person(() => {
      void (async () => {
        pages.otherPath = await page(`http://127.0.0.1:${port}/elsewhere?code=GOOD&state=state-1`);
        pages.otherState = await page(`${callback}?code=GOOD&state=other`);
        pages.noCode = await page(`${callback}?state=state-1`);
        const first = page(`${callback}?code=GOOD&state=state-1`);
        await waitFor(() => flow.pasted.length === 1, "the daemon to get the address");
        // `localhost` is served on both families, and a second visit is refused.
        pages.repeat = await page(`http://[::1]:${port}/auth/callback?code=GOOD&state=state-1`).catch((error) => ({ error }));
        pages.done = await first;
      })();
    });
    const credential = await remote.auth.login("signin", "faux", human);
    assert.equal(credential.type, "oauth");
    await waitFor(() => pages.done, "the browser's page");
    // The daemon got the address on the redirect URI the link named, whichever name the browser used.
    assert.deepEqual(flow.pasted, [`http://localhost:${port}/auth/callback?code=GOOD&state=state-1`]);
    assert.deepEqual([human.seen.prompts, human.seen.withdrawn], [["manual_code"], 1]);
    assert.deepEqual([pages.done.status, pages.done.type], [200, "text/html; charset=utf-8"]);
    assert.match(pages.done.html, /<h1>Authentication successful<\/h1>/);
    assert.match(pages.done.html, /Signed in\. You may now close this page\./);
    assert.doesNotMatch(pages.done.html, /faux|Headless/i);
    assert.deepEqual([pages.otherPath.status, pages.otherState.status, pages.noCode.status], [404, 400, 400]);
    assert.match(pages.otherPath.html, /Callback route not found\./);
    assert.match(pages.otherState.html, /State mismatch\./);
    assert.match(pages.noCode.html, /Missing authorization code\./);
    if (!pages.repeat.error) {
      assert.equal(pages.repeat.status, 409);
      assert.match(pages.repeat.html, /This sign-in has already been handled\./);
    }
    assert.equal(await listening("127.0.0.1", port), false, "the listener closes with the sign-in");
  });

  await t.test("a browser that arrives before the prompt is answered without asking the person", async () => {
    const { callback } = await begin("state-2");
    let arrived;
    flow.promptAfterBrowser = new Promise((resolve) => (arrived = resolve));
    let done;
    const human = person(() => {
      done = page(`${callback}?code=GOOD&state=state-2`);
      setTimeout(arrived, 100);
    });
    await remote.auth.login("signin", "faux", human);
    assert.deepEqual(human.seen.prompts, []);
    assert.equal((await done).status, 200);
  });

  await t.test("a failed sign-in shows the failure page", async () => {
    const { port, callback } = await begin("state-3");
    let failed;
    const wrongCode = person(() => (failed = page(`${callback}?code=WRONG&state=state-3`)));
    await assert.rejects(remote.auth.login("signin", "faux", wrongCode), (error) => error.code === "auth_failed");
    const failure = await failed;
    assert.equal(failure.status, 502);
    assert.match(failure.html, /<h1>Authentication failed<\/h1>/);
    assert.match(failure.html, /Sign-in failed\./);
    assert.match(failure.html, /Provider authentication failed/);
    assert.equal(await listening("127.0.0.1", port), false);

    // The provider refused: its reason is on the page, and the daemon's sign-in ends instead of waiting.
    const refused = await begin("state-4");
    let denied;
    const refusing = person(() => (denied = page(`${refused.callback}?error=access_denied&error_description=The+user+said+no&state=state-4`)));
    await assert.rejects(remote.auth.login("signin", "faux", refusing), (error) => error.code === "auth_failed");
    const denial = await denied;
    assert.equal(denial.status, 400);
    assert.match(denial.html, /Sign-in failed\./);
    assert.match(denial.html, /The user said no/);
  });

  await t.test("a taken port leaves the paste prompt, and cancelling frees the port", async () => {
    const { port, callback } = await begin("state-5");
    const taken = [];
    for (const host of ["127.0.0.1", "::1"]) {
      const other = createServer((_, res) => res.writeHead(418).end("another program"));
      await new Promise((done) => other.listen({ host, port, ipv6Only: host === "::1" }, done));
      taken.push(other);
      t.after(() => other.closeAllConnections());
    }
    let reached;
    const pasting = person(
      () => (reached = page(`${callback}?code=GOOD&state=state-5`)),
      async () => {
        // The prompt comes before the link here.
        await waitFor(() => reached, "the browser's request");
        assert.equal((await reached).status, 418);
        return `${flow.redirect}?code=GOOD&state=state-5`;
      },
    );
    await remote.auth.login("signin", "faux", pasting);
    assert.deepEqual(pasting.seen.prompts, ["manual_code"]);
    for (const other of taken) {
      other.closeAllConnections();
      await new Promise((done) => other.close(done));
    }

    const second = await begin("state-6");
    const abort = new AbortController();
    const leaving = person(() => {
      void waitFor(() => leaving.seen.prompts.length === 1, "the prompt").then(async () => {
        assert.equal(await listening("127.0.0.1", second.port), true);
        abort.abort();
      });
    });
    await assert.rejects(remote.auth.login("signin", "faux", { ...leaving, signal: abort.signal }), (error) => error.code === "auth_cancelled");
    assert.equal(await listening("127.0.0.1", second.port), false);
    assert.equal(await listening("[::1]", second.port), false);
  });

  await t.test("a client of this machine's own daemon opens no listener", async () => {
    const { port } = await begin("state-7");
    let open;
    const human = person(
      () => {},
      async () => {
        open = [await listening("127.0.0.1", port), await listening("[::1]", port)];
        return `${flow.redirect}?code=GOOD&state=state-7`;
      },
    );
    await local.auth.login("signin", "faux", human);
    assert.deepEqual(open, [false, false]);
  });

  await t.test("an MCP sign-in, whose prompt comes before its link, ends on the same page", async () => {
    const oauth = await mcpServer({ oauth: true });
    t.after(() => oauth.close());
    // The daemon serves `localhost` on 127.0.0.1 only, so on one machine the client's listener can still open on
    // ::1: the browser below resolves `localhost` to it, as one on another machine would reach only the client.
    const port = await freePort();
    let done;
    const human = person((link) => {
      done = (async () => {
        const authorize = await fetch(link, { redirect: "manual" });
        const location = new URL(authorize.headers.get("location"));
        assert.equal(location.origin, `http://localhost:${port}`);
        location.hostname = "[::1]";
        return page(location);
      })();
    });
    const added = await remote.mcp.add("signin", "tracker", { url: oauth.url, oauth: { callbackUrl: `http://localhost:${port}/callback` } }, human);
    assert.equal(added.status, "connected", added.error);
    assert.deepEqual([added.auth, added.signedIn], ["oauth", true]);
    assert.deepEqual([human.seen.prompts, human.seen.withdrawn], [["manual_code"], 1]);
    const result = await done;
    assert.equal(result.status, 200);
    assert.match(result.html, /Signed in\. You may now close this page\./);

    // The daemon's own listener, which a browser on its machine reaches, now answers with that page too.
    let direct;
    const near = person((link) => (direct = page(link)));
    const second = await local.mcp.add("signin", "second", { url: oauth.url }, near);
    assert.equal(second.signedIn, true);
    const shown = await direct;
    assert.deepEqual([shown.status, shown.type], [200, "text/html; charset=utf-8"]);
    assert.match(shown.html, /Signed in\. You may now close this page\./);
  });
});
