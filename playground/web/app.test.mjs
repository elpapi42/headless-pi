import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("./public/app.js", import.meta.url), "utf8");
const harnesses = [
  { id: "aaa111", name: "First", cwd: "/first", actual: "running", desired: "running" },
  { id: "bbb222", name: "Second", cwd: "/second", actual: "running", desired: "running" },
];
const conversations = [{ id: 2, model: "faux/faux-1" }, { id: 3, model: "faux/faux-1" }];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const response = (value) => ({ ok: true, json: async () => value });
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function app() {
  const nodes = new Map();
  // Only browser boundaries are stubbed. The actual selection, submit, and refresh code runs unchanged.
  const node = () => ({
    value: "", textContent: "", hidden: false, disabled: false, children: [],
    classList: { add() {}, remove() {} },
    append(...children) { for (const child of children) { child.parent = this; child.isConnected = true; this.children.push(child); } },
    replaceChildren(...children) { for (const child of this.children) { child.isConnected = false; child.parent = null; } this.children = []; this.append(...children); },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; this.isConnected = false; },
    setAttribute() {}, showModal() { this.open = true; }, close() { this.open = false; },
    querySelector(selector) { return selector === ".dialog-error" ? this.children.find((child) => child.className === "dialog-error") ?? null : { disabled: false }; }, closest() { return { close() {} }; },
    setCustomValidity(message) { this.valid = !message; }, reportValidity() { return this.valid !== false; },
  });
  const document = {
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
    querySelectorAll() { return []; }, createElement: node, createTextNode: (text) => ({ textContent: text }),
  };
  const streams = [];
  class EventSource {
    constructor(url) { this.url = url; this.listeners = new Map(); streams.push(this); }
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    close() { this.closed = true; }
    ready() { this.listeners.get("ready")?.({}); }
  }
  let request;
  let sequence = 0;
  const context = vm.createContext({
    document, window: { addEventListener() {} }, EventSource, URLSearchParams, TextEncoder,
    TypeError, SyntaxError, crypto: { randomUUID: () => `request-${++sequence}` },
    fetch: (url, options) => request(url, options),
  });
  request = async (url) => {
    if (url === "/api/harnesses") return response(harnesses);
    if (url.startsWith("/api/conversations?")) return response({ items: conversations });
    throw new Error(`Unexpected request: ${url}`);
  };
  vm.runInContext(source, context, { filename: "app.js" });
  await tick();
  return {
    nodes, streams, element: document.getElementById, evaluate: (code) => vm.runInContext(code, context),
    requests(handler) { const fallback = request; request = (url, options) => handler(url, options, fallback); },
    selected() { return vm.runInContext("({harness:state.harness?.id, conversation:state.conversation?.id})", context); },
    submit(id) { return nodes.get(id).onsubmit({ preventDefault() {}, currentTarget: nodes.get(id) }); },
  };
}

test("retry after a lost HTTP acknowledgment reuses the accepted submission's request ID", async () => {
  for (const failure of ["network", "response JSON"]) {
    const ui = await app();
    const requests = [];
    const accepted = new Set();
    ui.requests(async (url, options, fallback) => {
      if (url !== "/api/send") return fallback(url, options);
      const data = JSON.parse(options.body);
      requests.push(data);
      accepted.add(data.requestId);
      if (requests.length === 1) {
        if (failure === "network") throw new TypeError("Failed to fetch");
        return { ok: true, json: async () => { throw new SyntaxError("Incomplete response"); } };
      }
      return response({ submissionId: 9, requestId: data.requestId });
    });
    ui.streams.at(-1).ready();
    ui.nodes.get("message").value = "Hello";
    ui.element("delivery").value = "follow-up";
    await ui.submit("composer");
    await ui.submit("composer");
    assert.equal(requests.length, 2, failure);
    assert.equal(requests[0].requestId, requests[1].requestId, failure);
    assert.equal(accepted.size, 1, failure);
    assert.equal(ui.nodes.get("message").value, "", failure);
  }
});

test("a delayed conversation listing does not replace a newer selected conversation", async () => {
  const ui = await app();
  const pending = deferred();
  ui.requests((url, options, fallback) => url.startsWith("/api/conversations?") ? pending.promise : fallback(url, options));
  const loading = ui.evaluate("loadConversations(2)");
  ui.evaluate("selectConversation(3)");
  pending.resolve(response({ items: conversations }));
  await loading;
  assert.equal(ui.selected().conversation, 3);
  assert.equal(ui.nodes.get("chat-title").textContent, "Conversation 3");
});

test("a delayed harness refresh does not restore the previously selected harness", async () => {
  const ui = await app();
  const pending = deferred();
  ui.requests((url, options, fallback) => url === "/api/harnesses" ? pending.promise : fallback(url, options));
  const refreshing = ui.evaluate("refresh()");
  await ui.evaluate("selectHarness('bbb222')");
  pending.resolve(response(harnesses));
  await refreshing;
  assert.equal(ui.selected().harness, "bbb222");
  assert.equal(ui.selected().conversation, 2);
});

test("a compaction dialog keeps its opened target if background selection changes", async () => {
  const ui = await app();
  const posted = [];
  ui.requests((url, options, fallback) => {
    if (url !== "/api/compact") return fallback(url, options);
    posted.push(JSON.parse(options.body));
    return Promise.resolve(response({ taskId: 4, outcome: { status: "completed" } }));
  });
  ui.nodes.get("compact").onclick();
  await ui.evaluate("selectHarness('bbb222')");
  ui.submit("compact-form");
  await tick();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].harness, "aaa111");
  assert.equal(posted[0].conversation, 2);
});

test("late tool results keep their call card visible when the temporary feed is full", async () => {
  const ui = await app();
  ui.evaluate(`renderActivity({type:'tool_call',callId:'original',name:'inspect',arguments:{}})`);
  for (let index = 0; index < 249; index++)
    ui.evaluate(`renderActivity({type:'assistant_message',text:'Other activity ${index}'})`);
  ui.evaluate(`renderActivity({type:'tool_result',callId:'original',text:'Finished inspection'})`);
  const feed = ui.nodes.get("feed");
  const card = feed.children.find((item) => item.children?.[0]?.textContent === "inspect · original");
  assert.ok(card?.isConnected);
  assert.equal(card.children.at(-1).children.at(-1).textContent, "Finished inspection");
  assert.equal(feed.children.length, 250);
});

test("a newly created conversation remains selectable beyond the first metadata page", async () => {
  const ui = await app();
  ui.requests((url, options, fallback) => url.startsWith("/api/conversations?")
    ? Promise.resolve(response({items:conversations,next:"next-page"})) : fallback(url, options));
  await ui.evaluate(`loadConversations(99, false, {id:99,model:'faux/faux-1'})`);
  assert.equal(ui.selected().conversation, 99);
  assert.equal(ui.nodes.get("chat-title").textContent, "Conversation 99");
});

test("chat renders role labels, thinking, paired tools, images, and errors as text", async () => {
  const ui = await app();
  ui.evaluate(`renderActivity({type:'user_message',text:'<img src=x onerror=alert(1)>'})`);
  ui.evaluate(`renderActivity({type:'assistant_message',text:'An assistant reply'})`);
  ui.evaluate(`renderActivity({type:'thinking',text:'Checking'})`);
  ui.evaluate(`renderActivity({type:'tool_call',callId:'call-1',name:'read',arguments:{path:'README.md'}})`);
  ui.evaluate(`renderActivity({type:'tool_result',callId:'call-1',text:'File contents'})`);
  ui.evaluate(`renderActivity({type:'image',source:'tool',mimeType:'image/png',base64:'aW1hZ2U='})`);
  ui.evaluate(`renderActivity({type:'error',code:'test_error',message:'Example failure'})`);
  const items = ui.nodes.get("feed").children;
  assert.equal(items.length, 6);
  assert.equal(items[0].children[0].textContent, "User");
  assert.equal(items[0].children[1].textContent, "<img src=x onerror=alert(1)>");
  assert.equal(items[1].children[0].textContent, "Assistant");
  assert.equal(items[2].children[0].textContent, "Thinking");
  assert.equal(items[3].children.at(-1).children.at(-1).textContent, "File contents");
  assert.equal(items[4].children[1].src, "data:image/png;base64,aW1hZ2U=");
  assert.equal(items[5].children[1].textContent, "Example failure");
});

test("send waits for stream acknowledgment and stream failure requires explicit reconnect", async () => {
  const ui = await app();
  const source = ui.streams.at(-1);
  ui.nodes.get("message").value = "Hello";
  assert.equal(ui.nodes.get("message").disabled, true);
  source.ready();
  assert.equal(ui.nodes.get("message").disabled, false);
  source.onerror();
  assert.equal(source.closed, true);
  assert.equal(ui.nodes.get("message").disabled, true);
  assert.equal(ui.streams.length, 1);
  assert.equal(ui.nodes.get("reconnect").hidden, false);
  ui.nodes.get("reconnect").onclick();
  assert.equal(ui.streams.length, 2);
  assert.equal(ui.nodes.get("message").disabled, true);
});

test("dialog action errors remain visible inside the open dialog", async () => {
  const ui = await app();
  ui.requests((url, options, fallback) => url === "/api/conversations"
    ? Promise.resolve({ok:false,json:async()=>({error:{code:"model_not_found",message:"Choose an available model"}})}) : fallback(url, options));
  ui.nodes.get("new-conversation").onclick();
  ui.nodes.get("model").value = "unknown/model";
  ui.submit("conversation-form");
  await tick();
  const message = ui.nodes.get("conversation-form").children.find((child) => child.className === "dialog-error");
  assert.equal(message.textContent, "model_not_found: Choose an available model");
  assert.equal(message.hidden, false);
  assert.equal(ui.nodes.get("conversation-dialog").open, true);
});

test("selection requests history, reconnect resumes the last rendered cursor, and duplicate cursors do not render twice",async()=>{
  const ui=await app();
  const first=ui.streams.at(-1);
  assert.equal(new URLSearchParams(first.url.split("?")[1]).get("from"),"start");
  first.ready();
  const activity={type:"assistant_message",conversationId:2,text:"Historical answer",entryId:10,index:0,cursor:"cursor-1"};
  first.listeners.get("activity")({data:JSON.stringify(activity)});
  first.onerror();
  ui.nodes.get("reconnect").onclick();
  const resumed=ui.streams.at(-1);
  const params=new URLSearchParams(resumed.url.split("?")[1]);
  assert.equal(params.get("after"),"cursor-1");assert.equal(params.has("from"),false);
  resumed.listeners.get("activity")({data:JSON.stringify(activity)});
  assert.equal(ui.nodes.get("feed").children.length,1);
  resumed.listeners.get("activity")({data:JSON.stringify({...activity,cursor:"cursor-2",text:"New answer"})});
  assert.equal(ui.nodes.get("feed").children.length,2);
  ui.evaluate("selectConversation(3)");
  assert.equal(new URLSearchParams(ui.streams.at(-1).url.split("?")[1]).get("from"),"start");
});

test("stopped harness selection loads a finite snapshot without enabling send",async()=>{
  const ui=await app();
  ui.evaluate('state.harness.actual="stopped"; connectStream()');
  const stream=ui.streams.at(-1);
  const params=new URLSearchParams(stream.url.split("?")[1]);
  assert.equal(params.get("follow"),"false");
  stream.ready();assert.equal(ui.nodes.get("message").disabled,true);
  stream.listeners.get("complete")({});
  assert.equal(stream.closed,true);assert.match(ui.nodes.get("stream-status").textContent,/Retained history loaded/);
});
