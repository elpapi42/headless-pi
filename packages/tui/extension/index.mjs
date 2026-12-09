import { readFile } from "node:fs/promises";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { bool, obj, str } from "@earendil-works/pi-schema";

// The terminal chat (hpi-tui) shows each call to this tool as the agent's message. The tool does nothing itself:
// the call is recorded in the conversation, and the chat reads it from there, also after it was closed.
const prompt = (await readFile(new URL("PROMPT.md", import.meta.url), "utf8")).trim();

const messageUser = defineTool({
  name: "message_user",
  description:
    "Send a message to the user. This is how the user reads what you say: your assistant messages are shown dimmed, as working notes.",
  parameters: obj({ text: str({ description: "The message, in Markdown." }) }),
  structuredOutputSchema: obj({ sent: bool() }),
  replay: "safe",
  async execute() {
    return { output: [{ type: "text", text: "Sent." }], structuredOutput: { sent: true } };
  },
});

export default defineExtension({ name: "tui", tools: [messageUser], sections: [section("tui", () => prompt)] });
