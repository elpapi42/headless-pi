import { createServer, type Server, type ServerResponse } from "node:http";
import { refusedPage, signedInPage, signInFailedPage } from "./signin-page.js";

/** How a sign-in ended, for the browser that is waiting on its redirect. */
export type SignInOutcome = { ok: true } | { ok: false; message: string };

export interface RedirectListener {
  /** Shows the outcome to a browser that is waiting, and stops listening. Later calls do nothing. */
  finish(outcome: SignInOutcome): Promise<void>;
}

/**
 * The loopback address a sign-in link sends the browser back to, and the link's `state`. Undefined when the link
 * has none: a device code, a page that shows a code to copy, a public redirect address.
 */
export function loopbackRedirect(authUrl: string): { redirect: URL; state?: string; hosts: string[] } | undefined {
  let redirect: URL;
  let state: string | undefined;
  try {
    const url = new URL(authUrl);
    // OAuth names it `redirect_uri`; OpenRouter's key exchange names it `callback_url`.
    redirect = new URL(url.searchParams.get("redirect_uri") ?? url.searchParams.get("callback_url") ?? "");
    state = url.searchParams.get("state") ?? undefined;
  } catch {
    return undefined;
  }
  if (redirect.protocol !== "http:" || !redirect.port) return undefined;
  // A browser may resolve `localhost` to either family.
  const hosts = { "127.0.0.1": ["127.0.0.1"], "[::1]": ["::1"], localhost: ["127.0.0.1", "::1"] }[redirect.hostname];
  return hosts ? { redirect, ...(state === undefined ? {} : { state }), hosts } : undefined;
}

function listen(server: Server, host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen({ host, port, ipv6Only: host === "::1" }, () => resolve(true));
  });
}

function send(response: ServerResponse, status: number, html: string): Promise<void> {
  return new Promise((resolve) => {
    response.once("close", resolve);
    response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", connection: "close" });
    response.end(html);
  });
}

/**
 * Listens where a sign-in link sends the browser back to, on this machine: for a daemon on another machine, whose
 * own listener the browser cannot reach. The first request for the redirect address is handed to `deliver` as the
 * full address, which is what the daemon's paste prompt takes, and its browser waits for `finish`.
 *
 * Undefined when the link has no loopback redirect, or its port cannot be opened here (taken by another program,
 * or by a daemon on this machine, whose listener then gets the browser).
 */
export async function listenForRedirect(authUrl: string, deliver: (address: string) => void): Promise<RedirectListener | undefined> {
  const target = loopbackRedirect(authUrl);
  if (!target) return undefined;
  const { redirect, state } = target;
  let waiting: ServerResponse | undefined;
  let claimed = false;
  let finished = false;
  let refused: string | undefined;
  const handle = (method: string | undefined, raw: string | undefined, response: ServerResponse): void => {
    const url = new URL(raw ?? "/", redirect.origin);
    if (method !== "GET" || url.pathname !== redirect.pathname) return void send(response, 404, refusedPage("Callback route not found."));
    if (state !== undefined && url.searchParams.get("state") !== state) return void send(response, 400, refusedPage("State mismatch."));
    if (claimed || finished) return void send(response, 409, refusedPage("This sign-in has already been handled."));
    const error = url.searchParams.get("error");
    if (!error && !url.searchParams.get("code")) return void send(response, 400, refusedPage("Missing authorization code."));
    claimed = true;
    waiting = response;
    response.once("close", () => {
      if (waiting === response) waiting = undefined;
    });
    // The provider's own reason says more than the failure the daemon reports for it.
    if (error) refused = url.searchParams.get("error_description") ?? error;
    deliver(url.href);
  };
  const servers: Server[] = [];
  for (const host of target.hosts) {
    const server = createServer((request, response) => handle(request.method, request.url, response));
    if (await listen(server, host, Number(redirect.port))) {
      server.on("error", () => {});
      servers.push(server);
    }
  }
  if (!servers.length) return undefined;
  return {
    async finish(outcome) {
      if (finished) return;
      finished = true;
      const response = waiting;
      waiting = undefined;
      if (response)
        await (outcome.ok
          ? send(response, 200, signedInPage())
          : send(response, refused ? 400 : 502, signInFailedPage(refused ?? outcome.message)));
      await Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
              // A browser keeps spare connections open; the page has been sent, so drop them.
              server.closeAllConnections();
            }),
        ),
      );
    },
  };
}
