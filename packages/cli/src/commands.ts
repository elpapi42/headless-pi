import { readFileSync } from "node:fs";
import {
  Command,
  CommanderError,
  Help,
  InvalidArgumentError,
  Option,
} from "commander";
import { connect, startDaemon, stopDaemon, restartDaemon, HpiError } from "@elpapi42/headless-pi-sdk";
import type {
  Client,
  ConversationOptions,
  ExtensionSelection,
  ErrorInfo,
  SendOptions,
} from "@elpapi42/headless-pi-sdk";
import { login } from "./auth.js";
import * as output from "./output.js";
import {
  explicitTarget,
  resolveConversation,
  resolveHarness,
} from "./targets.js";
import type { TargetOptions } from "./targets.js";

function positive(value: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new InvalidArgumentError("Expected a positive integer.");
  return Number(value);
}
function pageSize(value: string): number {
  const result = positive(value);
  if (result > 500)
    throw new InvalidArgumentError("Page size must be between 1 and 500.");
  return result;
}
function model(value: string): string {
  if (!/^[^/\s]+\/\S+$/.test(value))
    throw new InvalidArgumentError(
      "Expected provider/model, for example openai/gpt-6-luna.",
    );
  return value;
}
function harnessTarget(command: Command): Command {
  return command.addOption(
    new Option(
      "-h, --harness <id|name>",
      "Explicit harness (default: current directory)",
    ).argParser(
      (value: string, previous?: string) =>
        explicitTarget(previous, value, "harness")!,
    ),
  );
}
function conversationTarget(
  command: Command,
  description = "Explicit conversation (default: the only conversation)",
): Command {
  return harnessTarget(command).addOption(
    new Option("-c, --conversation <id>", description).argParser(
      (value: string, previous?: number) =>
        explicitTarget(previous, positive(value), "conversation")!,
    ),
  );
}
type ExtensionOptions = {
  addExtension?: string[];
  removeExtension?: string[];
  inheritExtensions?: boolean;
};
function extensionName(value: string, previous: string[] = []): string[] {
  if (!value.trim() || value.includes("\0") || value.length > 1024)
    throw new InvalidArgumentError("Expected a nonempty extension name.");
  return [...previous, value];
}
function extensionOptions(command: Command): Command {
  return command
    .option(
      "--add-extension <name>",
      "Add to harness defaults (repeatable; replaces previous conversation policy)",
      extensionName,
    )
    .option(
      "--remove-extension <name>",
      "Remove from harness defaults (repeatable; replaces previous conversation policy)",
      extensionName,
    );
}
function extensionEdits(
  options: ExtensionOptions,
): ExtensionSelection | undefined {
  if (options.addExtension === undefined && options.removeExtension === undefined)
    return;
  return {
    ...(options.addExtension === undefined ? {} : { add: options.addExtension }),
    ...(options.removeExtension === undefined
      ? {}
      : { remove: options.removeExtension }),
  };
}
function commandPath(command: Command): string {
  return command.parent
    ? commandPath(command.parent) + " " + command.name()
    : command.name();
}
function leaves(command: Command): Command[] {
  return command.commands
    .filter((child) => child.name() !== "help")
    .flatMap((child) => (child.commands.length ? leaves(child) : [child]));
}
function helpJson(command: Command): object {
  const inherited: Option[] = [];
  for (let current = command.parent; current; current = current.parent)
    inherited.push(...current.options);
  return {
    command: commandPath(command),
    output: "JSON; watch emits JSONL",
    commands: leaves(command).map((child) =>
      `${commandPath(child).slice(commandPath(command).length + 1)} ${child.usage()}`.trim(),
    ),
    description: command.description(),
    usage: `${commandPath(command)} ${command.usage()}`,
    arguments: command.registeredArguments.map((argument) => ({
      name: argument.name(),
      description: argument.description,
      required: argument.required,
    })),
    options: [
      ...inherited,
      ...command.createHelp().visibleOptions(command),
    ].map((option) => ({
      flags: option.flags,
      description: option.description,
      ...(option.defaultValue === undefined
        ? {}
        : { default: option.defaultValue }),
    })),
  };
}

/** Command parsing, presentation, and terminal interaction stay above the public SDK. */
export async function run(
  argv: string[],
  signal: AbortSignal,
): Promise<number> {
  const program = new Command("hpi");
  const version = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ).version as string;
  let client: Client | undefined;
  const json = () => program.opts<{ json?: boolean }>().json === true;
  const report = async (value: unknown, human: string) =>
    output.line(json() ? JSON.stringify(value) : human);
  const connected = async (): Promise<Client> => {
    if (signal.aborted) throw new HpiError("cancelled", "Command canceled");
    client ??= await connect();
    if (signal.aborted) {
      await client.close();
      throw new HpiError("cancelled", "Command canceled");
    }
    return client;
  };
  const close = () => {
    void client?.close().catch(() => {});
  };
  program
    .description("Manage persistent local AI harnesses and conversations.")
    .option(
      "--json",
      "Output JSON instead of human-readable text (watch uses JSONL)",
    )
    .option("-v, --version", "Show the installed version")
    .helpOption("--help", "Show help for this command")
    .helpCommand(false)
    .exitOverride()
    .showSuggestionAfterError(true)
    .configureOutput({ writeErr() {} })
    .configureHelp({
      showGlobalOptions: true,
      formatHelp(command, helper) {
        return json()
          ? JSON.stringify(helpJson(command)) + "\n"
          : new Help().formatHelp(command, helper);
      },
    })
    .addHelpText("after", () =>
      json()
        ? ""
        : "\nExamples:\n  hpi daemon start\n  hpi harness start --name worker\n  hpi send 'Inspect this project'\n  hpi send 'Continue' -h worker -c 2\n  hpi auth login openai\n  hpi harness list --json\n\nOmitted targets use the current directory and, when needed, its only conversation.\nRun hpi <command> --help for details. Output is human-readable unless --json is set.",
    );
  const examples = (command: Command, text: string) =>
    command.addHelpText("after", () => (json() ? "" : "\nExamples:\n" + text));
  const group = (name: string, description: string) =>
    program
      .command(name)
      .description(description)
      .action((_options, command: Command) => {
        command.outputHelp();
      });
  program.hook("preAction", async () => {
    if (program.opts().version) {
      await report({ version }, version);
      throw new CommanderError(0, "commander.version", "");
    }
  });
  program.action(() => program.outputHelp());
  program
    .command("help")
    .description("Show help for a command")
    .argument("[command...]", "Command path, for example harness start")
    .action((parts: string[]) => {
      let target = program;
      for (const part of parts) {
        const child = target.commands.find((item) => item.name() === part);
        if (!child)
          throw new HpiError(
            "unknown_command",
            `Unknown command '${parts.join(" ")}'`,
          );
        target = child;
      }
      target.outputHelp();
    });

  const daemon = group("daemon", "Manage the local daemon service");
  examples(
    daemon
      .command("start")
      .description(
        "Start the daemon, configure its systemd user service, and wait for readiness.",
      )
      .option(
        "--state-dir <path>",
        "State directory, saved in the service configuration (first default: ~/.hpi)",
      )
      .action(async (options: { stateDir?: string }) => {
        const info = await startDaemon({ stateDir: options.stateDir });
        await report(
          info,
          `Daemon is ready (PID ${info.pid}).\nState directory: ${output.plain(info.stateDir)}`,
        );
      }),
    "  hpi daemon start\n  hpi daemon start --state-dir /path/to/state",
  );
  examples(
    daemon.command("stop")
      .description("Stop the daemon and uninstall its systemd service. Preserve data and credentials.")
      .action(async () => {
        const result = await stopDaemon();
        await report(result, "Daemon stopped and systemd service uninstalled. Data and credentials preserved.");
      }),
    "  hpi daemon stop\n  hpi daemon stop --json",
  );
  examples(
    daemon.command("restart")
      .description("Restart the installed daemon with its saved configuration and wait for harness recovery.")
      .action(async () => {
        const info = await restartDaemon();
        await report(info, `Daemon restarted and ready (PID ${info.pid}).\nState directory: ${output.plain(info.stateDir)}`);
      }),
    "  hpi daemon restart\n  hpi daemon restart --json",
  );

  const harness = group("harness", "Start, list, stop, or destroy harnesses");
  examples(
    harness
      .command("start")
      .description(
        "Start the current directory, a supplied directory, or an existing harness.",
      )
      .argument("[ref]", "Working directory, six-character harness ID, or name")
      .option("--name <name>", "Unique name for a new harness")
      .action(async (ref: string | undefined, options: { name?: string }) => {
        const api = await connected();
        const target = await resolveHarness(api, ref, "harness start", true);
        const item = await api.harnesses.start(target, { name: options.name });
        await report(item, output.harnessResult("start", item));
      }),
    "  hpi harness start\n  hpi harness start --name worker\n  hpi harness start worker\n  hpi harness start /path/to/project",
  );
  examples(
    harness
      .command("list")
      .description("List desired and observed harness state.")
      .action(async () => {
        const items = await (await connected()).harnesses.list();
        await report(items, output.harnessList(items));
      }),
    "  hpi harness list\n  hpi harness list --json",
  );
  for (const action of ["stop", "destroy"] as const) {
    examples(
      harness
        .command(action)
        .description(
          action === "stop"
            ? "Stop a harness and preserve its execution data."
            : "Delete a harness's managed execution data. Keep its project directory and shared credentials.",
        )
        .argument(
          "[harness]",
          "Harness ID or name (default: current directory)",
        )
        .action(async (ref: string | undefined) => {
          const api = await connected();
          const target = await resolveHarness(api, ref, `harness ${action}`);
          const item = await api.harnesses[action](target);
          await report(item, output.harnessResult(action, item));
        }),
      `  hpi harness ${action}\n  hpi harness ${action} worker`,
    );
  }

  const conversation = group(
    "conversation",
    "Create, fork, configure, or list conversations",
  );
  examples(
    extensionOptions(harnessTarget(conversation.command("create")))
      .description(
        "Create a conversation with a model, or fork an existing conversation and inherit its model.",
      )
      .option("--request-id <id>", "Reuse identical creation options safely after uncertain delivery")
      .option(
        "--model <provider/model>",
        "Model for a new conversation, or an override for a fork",
        model,
      )
      .option(
        "--fork <conversation>",
        "Conversation to fork (default fork point: latest committed entry)",
        positive,
      )
      .option(
        "--at <entry>",
        "Committed entry to fork at; requires --fork",
        positive,
      )
      .action(
        async (
          options: TargetOptions & ExtensionOptions & {
            model?: string;
            fork?: number;
            at?: number;
            requestId?: string;
          },
        ) => {
          if (options.at !== undefined && options.fork === undefined)
            throw new HpiError("invalid_argument", "--at requires --fork");
          if (options.fork === undefined && !options.model)
            throw new HpiError(
              "model_required",
              "A new conversation requires --model <provider/model>",
            );
          const creation: ConversationOptions =
            options.fork === undefined
              ? { model: options.model! }
              : { fork: options.fork, at: options.at, model: options.model };
          creation.extensions = extensionEdits(options);
          creation.requestId = options.requestId;
          const api = await connected();
          const target = await resolveHarness(
            api,
            options.harness,
            "conversation create --model <provider/model>",
          );
          const item = await api.conversations.create(target, creation);
          await report(
            item,
            `Conversation ${item.id} created on harness ${output.plain(target)}.\nModel: ${output.plain(item.model ?? "not configured")}${item.parent ? `\nForked from conversation ${item.parent.conversationId} at entry ${item.parent.at}.` : ""}\nSend a message: hpi send 'Your message' -h ${output.plain(output.shellArgument(target))} -c ${item.id}`,
          );
        },
      ),
    "  hpi conversation create --model openai/gpt-6-luna\n  hpi conversation create -h worker --model openai/gpt-6-luna --add-extension interactions\n  hpi conversation create --fork 2\n  hpi conversation create -h worker --fork 2 --at 8 --remove-extension skills",
  );
  examples(
    extensionOptions(conversationTarget(conversation.command("configure")))
      .description(
        "Change a conversation's model, replace its extension policy, or both. History and id stay; a new model applies at the next model request, also in a run in progress. With no flags, change nothing.",
      )
      .option("--model <provider/model>", "Switch the conversation to this model (see hpi models)")
      .addOption(
        new Option(
          "--inherit-extensions",
          "Clear the conversation policy and inherit harness defaults",
        ).conflicts(["addExtension", "removeExtension"]),
      )
      .action(async (options: TargetOptions & ExtensionOptions & { model?: string }) => {
        const api = await connected();
        const ref = await resolveHarness(
          api, options.harness, "conversation configure",
        );
        const id = await resolveConversation(
          api, ref, options.conversation, "conversation configure",
        );
        const extensions = options.inheritExtensions ? null : extensionEdits(options);
        const item = await api.conversations.configure(ref, id, {
          extensions,
          ...(options.model === undefined ? {} : { model: options.model }),
        });
        const added = extensions?.add?.map(output.plain).join(", ");
        const removed = extensions?.remove?.map(output.plain).join(", ");
        const detail = extensions === undefined
          ? "Extension policy unchanged."
          : extensions === null
            ? "Extensions: inherit harness defaults."
            : `Extensions: harness defaults${added ? ` + ${added}` : ""}${removed ? ` - ${removed}` : ""}.`;
        await report(
          item,
          `Conversation ${id} configured on harness ${output.plain(ref)}.\nModel: ${output.plain(item.model ?? "not configured")}${options.model === undefined ? " (unchanged)" : ""}.\n${detail}`,
        );
      }),
    "  hpi conversation configure -c 2 --model anthropic/claude-opus-5-5\n  hpi conversation configure --add-extension interactions\n  hpi conversation configure -h worker -c 2 --add-extension interactions --remove-extension skills\n  hpi conversation configure -h worker -c 2 --inherit-extensions",
  );
  examples(
    harnessTarget(conversation.command("list"))
      .description(
        "List conversation metadata, including stopped harnesses. Activity is not replayed.",
      )
      .option("--limit <n>", "Page size, from 1 to 500", pageSize, 50)
      .option(
        "--cursor <token>",
        "Opaque next-page cursor from a previous result",
      )
      .action(
        async (options: TargetOptions & { limit: number; cursor?: string }) => {
          const api = await connected();
          const target = await resolveHarness(
            api,
            options.harness,
            "conversation list",
          );
          const page = await api.conversations.list(target, {
            limit: options.limit,
            cursor: options.cursor,
          });
          await report(
            page,
            `Harness ${output.plain(target)}\n${output.conversations(page, target)}`,
          );
        },
      ),
    "  hpi conversation list\n  hpi conversation list -h worker --limit 10 --json",
  );

  examples(
    conversationTarget(program.command("send"))
      .description(
        "Submit a message. By default it starts an idle conversation or queues a follow-up while busy.",
      )
      .usage("<message> [options]")
      .argument("<message>", "Message to send; quote text containing spaces")
      .addOption(
        new Option(
          "--when-busy <mode>",
          "Delivery when the conversation is busy",
        )
          .choices(["follow-up", "steer", "reject"])
          .default("follow-up"),
      )
      .addOption(
        new Option(
          "--when-idle <mode>",
          "Delivery when the conversation is idle",
        )
          .choices(["run", "append", "reject"])
          .default("run"),
      )
      .option(
        "--request-id <id>",
        "Stable ID for retrying the same message without duplicate admission",
      )
      .option(
        "--wait",
        "Wait for settlement; use watch to read the agent's activity",
      )
      .action(async (message: string, options: SendOptions & TargetOptions) => {
        const api = await connected();
        const ref = await resolveHarness(
          api,
          options.harness,
          "send 'Your message'",
        );
        const id = await resolveConversation(
          api,
          ref,
          options.conversation,
          "send 'Your message'",
        );
        const receipt = await api.send(ref, id, message, {
          whenBusy: options.whenBusy,
          whenIdle: options.whenIdle,
          requestId: options.requestId,
          wait: options.wait,
        });
        await report(
          receipt,
          `Harness ${output.plain(ref)}, conversation ${id}\n${output.sent(receipt, ref, id)}`,
        );
      }),
    "  hpi send 'Inspect the project'\n  hpi send 'Continue' -c 2 --wait\n  hpi send 'Continue' -h worker -c 2\n  hpi send 'Reconsider' -h worker -c 2 --when-busy steer --when-idle reject\n  hpi send 'FYI: deploy finished' -c 2 --when-busy steer --when-idle append",
  );
  examples(
    conversationTarget(
      program.command("watch"),
      "Filter one conversation (default: all conversations)",
    )
      .description(
        "Watch committed activity, optionally with history. Ctrl+C closes only this listener.",
      )
      .option(
        "--tree",
        "Include all owned descendant conversations; requires --conversation",
      )
      .option(
        "--from <now|start|cursor>",
        "Start position; a cursor resumes strictly after its activity",
        "now",
      )
      .option(
        "--no-follow",
        "Read a finite snapshot without waiting for new activity",
      )
      .action(
        async (
          options: TargetOptions & {
            from: string;
            follow: boolean;
            tree?: boolean;
          },
        ) => {
          if (options.tree && options.conversation === undefined)
            throw new HpiError(
              "invalid_argument",
              "--tree requires --conversation <id>",
            );
          const api = await connected();
          const target = await resolveHarness(api, options.harness, "watch");
          const subscription = await api.watch(target, {
            conversationId: options.conversation,
            tree: options.tree,
            from: options.from,
            follow: options.follow,
          });
          const unsubscribe = () => {
            void subscription.close().catch(() => {});
          };
          signal.addEventListener("abort", unsubscribe, { once: true });
          try {
            if (!json())
              await output.line(
                `Watching harness ${output.plain(target)}${options.conversation ? `, conversation ${options.conversation}${options.tree ? " and its ownership tree" : ""}` : ", all conversations"}. ${options.from === "start" ? "Retained history." : options.from === "now" ? "New activity only." : "Resuming after cursor."} ${options.follow ? "Press Ctrl+C to stop watching." : "Snapshot only."}`,
                process.stderr,
              );
            for await (const item of subscription)
              await output.line(
                json() ? JSON.stringify(item) : output.activity(item),
              );
          } finally {
            signal.removeEventListener("abort", unsubscribe);
            await subscription.close();
          }
        },
      ),
    "  hpi watch\n  hpi watch -c 2\n  hpi watch -h worker -c 2\n  hpi watch -h worker -c 2 --tree --from start --json\n  hpi watch -h worker --json\n  hpi watch --from start --no-follow --json\n  hpi watch --from <cursor>",
  );
  examples(
    conversationTarget(program.command("compact"))
      .description("Compact native conversation context.")
      .usage("[options]")
      .option("--instructions <text>", "Instructions for the summary")
      .option("--wait", "Wait for the compaction task and summary placement")
      .action(
        async (
          options: TargetOptions & { instructions?: string; wait?: boolean },
        ) => {
          const api = await connected();
          const ref = await resolveHarness(api, options.harness, "compact");
          const id = await resolveConversation(
            api,
            ref,
            options.conversation,
            "compact",
          );
          const receipt = await api.compact(ref, id, {
            instructions: options.instructions,
            wait: options.wait,
          });
          await report(
            receipt,
            `Harness ${output.plain(ref)}, conversation ${id}\n${output.compacted(receipt)}`,
          );
        },
      ),
    "  hpi compact --wait\n  hpi compact -h worker -c 2 --instructions 'Keep the key decisions' --wait\n  hpi compact -h worker -c 2 --wait",
  );
  examples(
    conversationTarget(program.command("abort"))
      .description(
        "Abort conversation work and wait for the native abort to complete.",
      )
      .usage("[options]")
      .option("--background", "Include background tasks")
      .action(async (options: TargetOptions & { background?: boolean }) => {
        const api = await connected();
        const ref = await resolveHarness(api, options.harness, "abort");
        const id = await resolveConversation(
          api,
          ref,
          options.conversation,
          "abort",
        );
        const receipt = await api.abort(ref, id, {
          background: options.background,
        });
        await report(
          receipt,
          `Aborted conversation ${id} on harness ${output.plain(ref)}${options.background ? ", including background tasks" : ""}.`,
        );
      }),
    "  hpi abort\n  hpi abort -h worker -c 2 --background\n  hpi abort -h worker -c 2",
  );
  const auth = group("auth", "Sign in to model providers and manage saved credentials");
  examples(
    auth
      .command("login")
      .description(
        "Sign in to a provider. Human mode uses terminal prompts; JSON mode uses structured stderr and stdin answers.",
      )
      .argument("<provider>", "Provider ID, for example openai or openrouter")
      .option(
        "--account <name>",
        "Sign in a second identity for this provider. Its models are <provider>@<name>/<model>.",
      )
      .action(async (provider: string, options: { account?: string }) => {
        const receipt = await login(
          await connected(),
          provider,
          json(),
          signal,
          options.account,
        );
        await report(
          receipt,
          `Signed in to ${output.plain(receipt.provider)} using ${receipt.type === "oauth" ? "OAuth" : "an API key"}. Credentials are saved in the daemon's private auth directory.`,
        );
      }),
    "  hpi auth login openai\n  hpi auth login openai --account work\n  hpi auth login openrouter\n  hpi auth login openai --json",
  );
  examples(
    auth
      .command("list")
      .description("List saved credentials. Secrets are never shown.")
      .action(async () => {
        const items = await (await connected()).auth.list();
        await report(items, output.credentials(items));
      }),
    "  hpi auth list\n  hpi auth list --json",
  );
  examples(
    auth
      .command("logout")
      .description(
        "Remove a saved credential. A named account stops existing, and conversations that use it fail until you sign in again with the same name.",
      )
      .argument("<provider>", "Provider ID, for example openai or openai@work")
      .action(async (provider: string) => {
        const receipt = await (await connected()).auth.logout(provider);
        await report(
          receipt,
          `Removed the saved credential for ${output.plain(receipt.provider)}.`,
        );
      }),
    "  hpi auth logout openai@work\n  hpi auth logout openrouter --json",
  );
  examples(
    program
      .command("models")
      .description(
        "List the chat models of every configured provider: a saved credential, or configuration in the daemon's environment.",
      )
      .option("--provider <id>", "Only this provider, for example openai@work")
      .action(async (options: { provider?: string }) => {
        const items = await (await connected()).models.list(
          options.provider === undefined ? {} : { provider: options.provider },
        );
        await report(items, output.models(items));
      }),
    "  hpi models\n  hpi models --provider openai\n  hpi models --json",
  );

  signal.addEventListener("abort", close, { once: true });
  try {
    await program.parseAsync(argv, { from: "user" });
    return signal.aborted ? 130 : 0;
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) return 0;
    const detail: ErrorInfo = signal.aborted
      ? { code: "cancelled", message: "Command canceled" }
      : error instanceof HpiError
        ? error.toJSON()
        : error instanceof CommanderError
          ? {
              code:
                error.code === "commander.unknownCommand"
                  ? "unknown_command"
                  : "invalid_argument",
              message: error.message.replace(/^error: /i, ""),
            }
          : {
              code: "operation_failed",
              message:
                error instanceof Error ? error.message : "Operation failed",
            };
    await output.line(
      json() ? JSON.stringify({ error: detail }) : output.failure(detail),
      process.stderr,
    );
    return signal.aborted || detail.code === "auth_cancelled" ? 130 : 1;
  } finally {
    signal.removeEventListener("abort", close);
    await client?.close();
  }
}
