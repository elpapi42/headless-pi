import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.js";

const ORIGIN = "https://hpi.example.test";
const get = (path, method = "GET") => worker.fetch(new Request(`${ORIGIN}${path}`, { method }));

test("serves the document for servers that send iss", async () => {
  const response = await get("/oauth/client.json");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), {
    client_id: `${ORIGIN}/oauth/client.json`,
    client_name: "Headless Pi",
    client_uri: ORIGIN,
    application_type: "native",
    redirect_uris: ["http://127.0.0.1/callback"],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
});

test("serves one document per server callback ID", async () => {
  const response = await get("/oauth/Ab-_0123456z/client.json");
  assert.equal(response.status, 200);
  const document = await response.json();
  assert.equal(document.client_id, `${ORIGIN}/oauth/Ab-_0123456z/client.json`);
  assert.deepEqual(document.redirect_uris, ["http://127.0.0.1/callback/Ab-_0123456z"]);
});

test("answers HEAD without a body", async () => {
  const response = await get("/oauth/client.json", "HEAD");
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "");
});

test("refuses other paths and methods", async () => {
  for (const path of ["/oauth", "/oauth/", "/oauth/short/client.json", "/oauth/Ab-_0123456zz/client.json", "/oauth/Ab-_0123456z/x/client.json",
    "/oauth/Ab-_0123456z/other.json", "/oauth/client.json/"]) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal((await get("/oauth/client.json", "POST")).status, 405);
  const root = await get("/");
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "https://github.com/elpapi42/headless-pi");
});
