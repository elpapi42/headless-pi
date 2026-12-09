#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { HpiError } from "@elpapi42/headless-pi-sdk";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

const HELP = `Usage: hpi-tui [options] [directory]

A terminal chat for Headless Pi, with the look of the Pi coding agent.

Run it in a project folder. It starts this machine's daemon when it is not running, starts a harness for the folder
when it has none, and opens the folder's last conversation. Sign in and pick a model inside, with /login and /model.

Options:
  -h, --harness <id|name>    The harness to chat with (default: HPI_HARNESS, then the harness of the directory)
  -c, --conversation <id>    Open this conversation (default: the last one opened here)
  --new                      Start with a new conversation
  --model <provider/model>   The model of a new conversation
  --url <url>                The daemon's address (default: HPI_URL, then this machine's daemon)
  --token <token>            The daemon's token, when it requires one (default: HPI_TOKEN)
  -v, --version              Show the version
  --help                     Show this help
`;

function fail(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${error instanceof HpiError ? `${error.code}: ` : ""}${message}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    process.exit(2);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  if (values.version) {
    process.stdout.write(`${version}\n`);
    return;
  }
  if (positionals.length > 1) fail(new Error("Give one directory at most"));
  let conversationId: number | undefined;
  if (values.conversation !== undefined) {
    conversationId = Number(values.conversation);
    if (!Number.isSafeInteger(conversationId) || conversationId < 1) fail(new Error("--conversation takes a conversation ID"));
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    fail(new Error("hpi-tui needs a terminal. For scripts, use the hpi CLI or the SDK."));
  // Loaded after the cheap checks: these bring in the Pi coding agent's whole interface.
  const { connectOrStart, resolveTarget } = await import("./setup.js");
  const log = (message: string) => process.stderr.write(`${message}\n`);
  const client = await connectOrStart(
    { ...(values.url === undefined ? {} : { url: values.url }), ...(values.token === undefined ? {} : { token: values.token }) },
    log,
  );
  let target: Awaited<ReturnType<typeof resolveTarget>>;
  try {
    target = await resolveTarget(
      client,
      { ...(values.harness === undefined ? {} : { harness: values.harness }), ...(positionals[0] === undefined ? {} : { directory: positionals[0] }) },
      log,
    );
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
  const { App } = await import("./app.js");
  await new App({
    target,
    version,
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(values.new ? { fresh: true } : {}),
    ...(values.model === undefined ? {} : { model: values.model }),
  }).run();
}

function parse() {
  return parseArgs({
    allowPositionals: true,
    options: {
      harness: { type: "string", short: "h" },
      conversation: { type: "string", short: "c" },
      new: { type: "boolean" },
      model: { type: "string" },
      url: { type: "string" },
      token: { type: "string" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean" },
    },
  });
}

main().catch(fail);
