// A Headless Pi daemon with a scripted model, for the tests and for trying the chat by hand without a provider:
//
//   node test/fixtures/daemon.mjs /tmp/somewhere
//
// It prints the environment to run hpi-tui with. The model answers by what the user's message contains:
// "bash" runs a command, "script" runs a code mode script, "slow" waits five seconds, anything else is echoed.
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { Server } from "../../../sdk/dist/daemon/server.js";

const textOf = (message) =>
  typeof message?.content === "string"
    ? message.content
    : (message?.content ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");

/** One scripted answer per model request, decided from the conversation so far. */
export function respond(context, options) {
  const messages = context.messages ?? [];
  const last = messages[messages.length - 1];
  // The tools a conversation has are announced in its messages, as they are added.
  const tools = new Set(messages.flatMap((message) => (message.toolsAdded ?? []).map((tool) => tool.name)));
  const say = (text) =>
    tools.has("message_user")
      ? fauxAssistantMessage([fauxText("Working note: answering through the tool."), fauxToolCall("message_user", { text })], { stopReason: "toolUse" })
      : fauxAssistantMessage(text);
  if (last?.role === "toolResult") {
    if (last.toolName === "message_user") return fauxAssistantMessage("Done.");
    return say(`The tool returned:\n\n\`\`\`\n${textOf(last).trim()}\n\`\`\``);
  }
  const text = textOf(last);
  if (text.includes("bash"))
    return fauxAssistantMessage([fauxThinking("I should run a command."), fauxToolCall("bash", { command: "echo hello from bash" })], {
      stopReason: "toolUse",
    });
  if (text.includes("script"))
    return fauxAssistantMessage(
      [fauxToolCall("codemode", { code: 'const a = await tools.bash({ command: "echo one" });\nconst b = await tools.bash({ command: "echo two" });\nreturn [a, b];' })],
      { stopReason: "toolUse" },
    );
  if (text.includes("slow"))
    return new Promise((done) => {
      const finish = () => done(say("That took five seconds."));
      const timer = setTimeout(finish, 5000);
      // An interrupt ends the wait at once, as a real provider's request would end.
      options?.signal?.addEventListener("abort", () => (clearTimeout(timer), finish()), { once: true });
    });
  return say(`You said: **${text}**\n\n- one\n- two`);
}

/** Starts the daemon in `directory`, with its own runtime directory, on a free port. */
export async function startDaemon(directory) {
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  await mkdir(process.env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const faux = fauxProvider();
  faux.setResponses(Array.from({ length: 10000 }, () => respond));
  const server = await Server.open(join(directory, "state"), {
    listen: "127.0.0.1:0",
    // The real providers, so sign-in works as it does for a person, plus the scripted one, which needs none.
    models: (credentials) => {
      const models = builtinModels({ credentials });
      models.setProvider(faux.provider);
      return models;
    },
  });
  return { server, faux, runtimeDirectory: process.env.XDG_RUNTIME_DIR };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const directory = resolve(process.argv[2] ?? "");
  if (!process.argv[2]) throw new Error("Give a directory for the daemon's state");
  await mkdir(directory, { recursive: true });
  const { runtimeDirectory } = await startDaemon(directory);
  console.log(`XDG_RUNTIME_DIR=${runtimeDirectory}`);
  process.on("SIGTERM", () => process.exit(0));
}
