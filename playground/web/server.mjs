import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { once } from "node:events";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { connect, PidError } from "@elpapi42/pid-sdk";

const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
]);
function text(value, field) {
  if (typeof value !== "string" || !value.trim())
    throw new PidError("invalid_argument", `${field} is required`);
  return value;
}
function positive(value, field) {
  if (!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value)))
    throw new PidError("invalid_argument", `${field} must be a positive integer`);
  return Number(value);
}
function errorInfo(error) {
  return error instanceof PidError ? error.toJSON() : {
    code: "operation_failed", message: error instanceof Error ? error.message : String(error),
  };
}
function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}
async function body(request) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new PidError("invalid_argument", "Use application/json");
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 1024 * 1024) chunks.push(chunk);
  }
  if (size > 1024 * 1024) throw new PidError("request_too_large", "Request exceeds 1 MiB");
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new PidError("invalid_argument", "Expected a JSON object");
  }
}

/** Local HTTP adapter. Every action and subscription goes through the public SDK. */
export function createWebServer() {
  const clients = new Set();
  const server = createServer(async (request, response) => {
    let client;
    let subscription;
    const abort = new AbortController();
    response.once("close", () => {
      abort.abort();
      void client?.close().catch(() => {});
    });
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const port = server.address()?.port;
      if (!["127.0.0.1:" + port, "localhost:" + port].includes(request.headers.host)) {
        json(response, 403, { error: { code: "forbidden", message: "Local access only" } });
        return;
      }
      const origin = "http://" + request.headers.host;
      const url = new URL(request.url, origin);
      if (url.pathname.startsWith("/api/")) {
        if ((request.headers.origin && request.headers.origin !== origin) ||
            request.headers["sec-fetch-site"] === "cross-site" ||
            (request.method === "POST" && request.headers.origin !== origin)) {
          json(response, 403, { error: { code: "forbidden", message: "Same-origin access required" } });
          return;
        }
      } else {
        const asset = assets.get(url.pathname);
        if (request.method !== "GET" || !asset) {
          json(response, 404, { error: { code: "not_found", message: "Route not found" } });
          return;
        }
        const content = await readFile(new URL("./public/" + asset[0], import.meta.url));
        response.writeHead(200, { "Content-Type": asset[1] });
        response.end(content);
        return;
      }
      if (!["GET", "POST"].includes(request.method)) {
        json(response, 405, { error: { code: "invalid_method", message: "Use GET or POST" } });
        return;
      }
      const data = request.method === "POST" ? await body(request) : undefined;
      client = await connect({ timeoutMs: 5000 });
      clients.add(client);
      if (abort.signal.aborted) return;
      let result;
      if (request.method === "GET" && url.pathname === "/api/harnesses") {
        result = await client.harnesses.list();
      } else if (request.method === "POST" && url.pathname === "/api/harnesses") {
        const path = text(data.path, "path");
        if (!isAbsolute(path)) throw new PidError("invalid_argument", "Use an absolute project directory");
        result = await client.harnesses.start(path, { name: data.name || undefined });
      } else if (request.method === "POST" && /^\/api\/harnesses\/[^/]+\/(start|stop|restart|destroy)$/.test(url.pathname)) {
        const [, , , encoded, action] = url.pathname.split("/");
        const harness = decodeURIComponent(encoded);
        if (action === "restart") {
          await client.harnesses.stop(harness);
          result = await client.harnesses.start(harness);
        } else result = await client.harnesses[action](harness);
      } else if (request.method === "GET" && url.pathname === "/api/conversations") {
        result = await client.conversations.list(text(url.searchParams.get("harness"), "harness"), {
          limit: 50, cursor: url.searchParams.get("cursor") || undefined,
        });
      } else if (request.method === "POST" && url.pathname === "/api/conversations") {
        if (data.at !== undefined && data.fork === undefined)
          throw new PidError("invalid_argument", "at requires fork");
        const options = data.fork === undefined
          ? { model: text(data.model, "model") }
          : { fork: positive(data.fork, "fork"), ...(data.at === undefined ? {} : { at: positive(data.at, "at") }), ...(data.model ? { model: data.model } : {}) };
        result = await client.conversations.create(text(data.harness, "harness"), options);
      } else if (request.method === "POST" && ["/api/send", "/api/compact", "/api/abort"].includes(url.pathname)) {
        const harness = text(data.harness, "harness");
        const conversation = positive(data.conversation, "conversation");
        if (url.pathname === "/api/send") result = await client.send(harness, conversation, text(data.message, "message"), {
          requestId: text(data.requestId, "requestId"), whenBusy: data.whenBusy ?? "follow-up", whenIdle: "run",
        });
        else if (url.pathname === "/api/compact") result = await client.compact(harness, conversation, { instructions: data.instructions || undefined, wait: true });
        else result = await client.abort(harness, conversation, { background: data.background ?? false });
      } else if (request.method === "GET" && url.pathname === "/api/activity") {
        const harness = text(url.searchParams.get("harness"), "harness");
        const conversation = positive(url.searchParams.get("conversation"), "conversation");
        const after=url.searchParams.get("after");
        const from=url.searchParams.get("from");
        const follow=url.searchParams.get("follow");
        if((after!==null && from!==null) || (from!==null && !["now","start"].includes(from)) || (follow!==null && !["true","false"].includes(follow)))
          throw new PidError("invalid_argument","Invalid activity stream options");
        subscription = await client.watch(harness, { conversationId: conversation,from:after!==null?{after}:from??"now",follow:follow!=="false" });
        response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive" });
        const write = async (event, value) => {
          if (!response.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`))
            await once(response, "drain", { signal: abort.signal });
        };
        await write("ready", { harness, conversation });
        for await (const activity of subscription) await write("activity", activity);
        await write("complete", { harness, conversation });
        response.end();
        return;
      } else {
        json(response, 404, { error: { code: "not_found", message: "Route not found" } });
        return;
      }
      if (!response.destroyed) json(response, 200, result);
    } catch (error) {
      if (abort.signal.aborted || response.destroyed) return;
      const info = errorInfo(error);
      if (response.headersSent) response.end(`event: stream_error\ndata: ${JSON.stringify(info)}\n\n`);
      else json(response, info.code === "request_too_large" ? 413 : info.code === "invalid_argument" ? 400 : 409, { error: info });
    } finally {
      await subscription?.close().catch(() => {});
      await client?.close().catch(() => {});
      clients.delete(client);
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.on("close", () => { for (const client of clients) void client.close(); });
  return server;
}

export async function startWeb(port = 4310) {
  const server = createWebServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startWeb(Number(process.env.PORT ?? 4310));
  console.log(`PID playground: http://127.0.0.1:${server.address().port}`);
  const stop = () => { server.closeAllConnections(); server.close(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
