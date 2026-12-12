// A tool, in its own namespace. Copy this folder to <workspace>/.hpi/extensions/word-count/, add "word-count" to
// defaultExtensions in .hpi/config.json if it has that list, and run `hpi harness reload`.
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";

const wordCount = defineTool({
  name: "word_count",
  description: "Count the words of a text. Fails on an empty text.",
  parameters: obj({ text: str({ description: "The text to count." }) }),
  // What a script gets. A failure is a value too, so a script can check `error` instead of failing.
  structuredOutputSchema: obj({ words: opt(num()), error: opt(str()) }),
  // Counting twice is harmless, so the call runs again after a restart.
  replay: "safe",
  async execute(args) {
    if (!args.text.trim()) {
      const error = "The text is empty.";
      return { output: [{ type: "text", text: error }], structuredOutput: { error }, isError: true };
    }
    const words = args.text.split(/\s+/).filter(Boolean).length;
    return { output: [{ type: "text", text: `${words} words` }], structuredOutput: { words } };
  },
});

export default defineExtension({
  name: "word-count",
  // The codemode section lists the namespace in one line; `api("word_count")` shows its tools.
  namespace: { name: "word_count", description: "Counts words in text." },
  tools: [wordCount],
});
