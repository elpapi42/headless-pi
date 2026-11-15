import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createModels, fauxProvider, fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "@elpapi42/headless-pi-sdk";
import { startWeb } from "./server.mjs";

// The demo owns a separate IPC endpoint, state store, and temporary project.
const directory = await mkdtemp(join(tmpdir(), "hpi-web-demo-"));
process.env.XDG_RUNTIME_DIR = join(directory, "run");
const project = join(directory, "project");
const otherProject = join(directory, "another-project");
await mkdir(join(project, ".hpi", "extensions"), { recursive: true });
await mkdir(otherProject);
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";
const extension = `export default { name:"demo", tools:[{ name:"inspect_project", description:"Inspect the disposable demo project", parameters:{type:"object",properties:{}}, execute:async()=>({output:[{type:"text",text:"The demo project is ready. No application files were changed."},{type:"image",mimeType:"image/png",data:${JSON.stringify(pixel)}}]}) }] };`;
await writeFile(join(project, ".hpi", "extensions", "demo.mjs"), extension);
await mkdir(join(otherProject, ".hpi", "extensions"), { recursive: true });
await writeFile(join(otherProject, ".hpi", "extensions", "demo.mjs"), extension);
const models = createModels();
const faux = fauxProvider();
models.setProvider(faux.provider);
faux.setResponses(Array.from({ length: 1000 }, () => (context, _options, state) => {
  if (!context.tools?.some((tool) => tool.name === "inspect_project"))
    return fauxAssistantMessage("This is a disposable demo. The project was inspected, no application files changed, and the next step is to continue testing the client.");
  if (context.messages.at(-1)?.role === "toolResult")
    return fauxAssistantMessage("The inspection is complete. The tool result and image are available above. You can send another message or try a conversation fork.");
  return fauxAssistantMessage([fauxThinking("I will inspect this disposable project."), fauxToolCall("inspect_project", {}, { id: `demo-${state.callCount}` })], { stopReason: "toolUse" });
}));
let daemon;
let web;
async function stop() {
  web?.closeAllConnections();
  if (web?.listening) { const closed = once(web, "close"); web.close(); await closed; }
  await daemon?.close();
  await rm(directory, { recursive: true, force: true });
}
try {
  daemon = await Server.open(join(directory, "state"), { models });
  const client = await connect();
  try {
    const harness = await client.harnesses.start(project, { name: "web-demo" });
    await client.conversations.create(harness.id, { model: "faux/faux-1" });
  } finally { await client.close(); }
  web = await startWeb(Number(process.env.PORT ?? 4311));
  console.log(`Headless Pi isolated demo: http://127.0.0.1:${web.address().port}`);
  console.log(`Extra project directory: ${otherProject}`);
  console.log("Model for new conversations: faux/faux-1. No provider calls or changes to your real daemon.");
  let stopping;
  const shutdown = () => {
    stopping ??= stop().catch((error) => { console.error(error); process.exitCode = 1; });
  };
  // npm and the terminal can both forward a signal while asynchronous cleanup runs.
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
} catch (error) { await stop(); throw error; }
