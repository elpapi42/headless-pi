import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { request } from "node:http";
import { createModels, fauxProvider, fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "@elpapi42/headless-pi-sdk";
import { startWeb } from "./server.mjs";

test("web adapter manages real SDK resources, acknowledges live streams, and enforces local origins", { timeout: 20000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-web-test-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const project = join(directory, "project");
  await mkdir(join(project, ".hpi", "extensions"), { recursive: true });
  await writeFile(join(project, "keep.txt"), "project data");
  await writeFile(join(project, ".hpi", "extensions", "echo.mjs"), `export default {name:"web-test", tools:[{name:"echo",description:"Echo",parameters:{type:"object",properties:{}},execute:async()=>({output:[{type:"text",text:"Tool result"},{type:"image",mimeType:"image/png",data:"aW1hZ2U="}]})}]};`);
  const models = createModels();
  const faux = fauxProvider(); models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage([fauxThinking("Checking"), fauxToolCall("echo", {}, {id:"web-call"})], {stopReason:"toolUse"}),
    fauxAssistantMessage("Web answer"),
  ]);
  let daemon;
  let web;
  let client;
  const streaming = new AbortController();
  try {
    daemon = await Server.open(join(directory, "state"), { models });
    client = await connect();
    web = await startWeb(0);
    const origin = `http://127.0.0.1:${web.address().port}`;
    const get = (path, options) => fetch(origin + path, options);
    async function post(path, data, headers = {}) {
      const response = await get("/api/" + path, {method:"POST", headers:{Origin:origin,"Content-Type":"application/json",...headers},body:JSON.stringify(data)});
      return {status:response.status, value:await response.json()};
    }
    assert.equal((await get("/")).status, 200);
    assert.match(await (await get("/app.js")).text(), /EventSource/);
    assert.equal((await get("/private-file")).status, 404);
    const forgedHostStatus = await new Promise((resolve, reject) => {
      request(origin + "/api/harnesses", {headers:{Host:"other.invalid"}}, response => {
        response.resume(); resolve(response.statusCode);
      }).on("error", reject).end();
    });
    assert.equal(forgedHostStatus, 403);
    assert.equal((await post("harnesses", {path:project}, {Origin:"https://other.invalid"})).status, 403);
    assert.equal((await post("harnesses", {path:project}, {Origin:""})).status, 403);
    assert.equal((await get("/api/harnesses", {headers:{"Sec-Fetch-Site":"cross-site"}})).status, 403);
    assert.deepEqual(await (await get("/api/harnesses")).json(), []);
    assert.equal((await post("harnesses", {path:"relative"})).status, 400);
    assert.equal((await post("harnesses", {path:project}, {"Content-Type":"text/plain"})).status, 400);
    assert.equal((await post("send", {message:"x".repeat(1024 * 1024)})).status, 413);
    assert.equal((await get("/api/harnesses", {method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:"{"})).status, 400);
    const started = await post("harnesses", {path:project,name:"web"});
    assert.equal(started.status, 200);
    const harness = started.value;
    assert.equal(harness.actual, "running");
    assert.deepEqual(await (await get("/api/conversations?harness=" + harness.id)).json(), {items:[]});
    assert.equal((await post("conversations", {harness:harness.id})).status, 400);
    assert.equal((await post("conversations", {harness:harness.id,model:"faux/faux-1",at:2})).status, 400);
    const created = await post("conversations", {harness:harness.id,model:"faux/faux-1"});
    assert.equal(created.status, 200);
    const conversation = created.value;
    const stream = await get(`/api/activity?harness=${harness.id}&conversation=${conversation.id}`, {signal:streaming.signal});
    assert.equal(stream.headers.get("content-type"), "text/event-stream; charset=utf-8");
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    async function event() {
      while (!buffered.includes("\n\n")) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffered += decoder.decode(chunk.value, {stream:true});
      }
      const boundary = buffered.indexOf("\n\n");
      const frame = buffered.slice(0, boundary); buffered = buffered.slice(boundary + 2);
      const lines = frame.split("\n");
      return {event:lines[0].slice(7), data:JSON.parse(lines[1].slice(6))};
    }
    assert.deepEqual(await event(), {event:"ready",data:{harness:harness.id,conversation:conversation.id}});
    const receipt = await post("send", {harness:harness.id,conversation:conversation.id,message:"Hello",requestId:"web-request"});
    assert.equal(receipt.status, 200); assert.equal(receipt.value.requestId, "web-request");
    const activities = [];
    while (activities.at(-1)?.type !== "assistant_message") {
      const next = await event(); assert.equal(next.event, "activity"); activities.push(next.data);
    }
    assert.deepEqual(activities.map(item=>item.type), ["user_message","thinking","tool_call","image","tool_result","assistant_message"]);
    assert.equal(activities.find(item=>item.type==="tool_result").callId, "web-call");
    assert.equal(activities.at(-1).text, "Web answer");
    const finite=await get(`/api/activity?harness=${harness.id}&conversation=${conversation.id}&from=start&follow=false`);
    const historical=(await finite.text()).trim().split("\n\n").map(frame=>({event:frame.split("\n")[0].slice(7),data:JSON.parse(frame.split("\n")[1].slice(6))}));
    assert.equal(historical[0].event,"ready");assert.equal(historical.at(-1).event,"complete");
    assert.deepEqual(historical.filter(e=>e.event==="activity").map(e=>e.data),activities);
    const resumed=await get(`/api/activity?harness=${harness.id}&conversation=${conversation.id}&from=${activities.at(-2).cursor}&follow=false`);
    assert.match(await resumed.text(),/Web answer/);
    assert.equal((await get(`/api/activity?harness=${harness.id}&conversation=${conversation.id}&from=start&after=x`)).status,400);
    assert.equal((await get(`/api/activity?harness=${harness.id}&conversation=${conversation.id}&follow=invalid`)).status,400);
    assert.equal((await get(`/api/activity?harness=${harness.id}&conversation=${conversation.id}&after=`)).status,400);
    const beforeRetry = faux.state.callCount;
    assert.equal((await post("send", {harness:harness.id,conversation:conversation.id,message:"Hello",requestId:"web-request"})).value.submissionId, receipt.value.submissionId);
    assert.equal(faux.state.callCount, beforeRetry);
    faux.setResponses([fauxAssistantMessage("External answer")]);
    await client.send(harness.id, conversation.id, "Another client", {wait:true});
    assert.equal((await event()).data.text, "Another client");
    assert.equal((await event()).data.text, "External answer");
    const fork = await post("conversations", {harness:harness.id,fork:conversation.id});
    assert.equal(fork.value.parent.conversationId, conversation.id);
    faux.setResponses([fauxAssistantMessage("A compact summary")]);
    assert.equal((await post("compact", {harness:harness.id,conversation:conversation.id})).value.outcome.status, "completed");
    assert.deepEqual((await post("abort", {harness:harness.id,conversation:conversation.id})).value, {aborted:true});
    assert.equal((await post(`harnesses/${harness.id}/stop`, {})).value.actual, "stopped");
    assert.equal((await event()).event, "stream_error");
    assert.equal((await client.harnesses.list())[0].actual, "stopped");
    const stoppedPage = await (await get("/api/conversations?harness=" + harness.id)).json();
    assert.equal(stoppedPage.items.length, 2);
    const stoppedHistory=await get(`/api/activity?harness=${harness.id}&conversation=${conversation.id}&from=start&follow=false`);
    assert.match(await stoppedHistory.text(),/External answer/);
    assert.equal((await post("send", {harness:harness.id,conversation:conversation.id,message:"No implicit start",requestId:"stopped"})).value.error.code, "harness_stopped");
    assert.equal((await client.harnesses.list())[0].actual, "stopped");
    assert.equal((await post(`harnesses/${harness.id}/restart`, {})).value.actual, "running");
    assert.equal((await post(`harnesses/${harness.id}/destroy`, {})).value.actual, "absent");
    assert.equal(await readFile(join(project, "keep.txt"), "utf8"), "project data");
    assert.deepEqual(await (await get("/api/harnesses")).json(), []);
  } finally {
    streaming.abort();
    web?.closeAllConnections();
    if (web?.listening) { const closed = once(web, "close"); web.close(); await closed; }
    await client?.close();
    await daemon?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, {recursive:true,force:true});
  }
});
