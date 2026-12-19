import { readFileSync } from "node:fs";
import {
  Command,
  CommanderError,
  Help,
  InvalidArgumentError,
  Option,
} from "commander";
import { connect, startDaemon, stopDaemon, restartDaemon, daemonToken, HpiError, THINKING_LEVELS } from "@elpapi42/headless-pi-sdk";
import type {
  Client,
  ConversationOptions,
  DaemonInfo,
  ExtensionSelection,
  ErrorInfo,
  SendOptions,
  ThinkingLevel,
} from "@elpapi42/headless-pi-sdk";
import { interactive, login } from "./auth.js";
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
function thinking(value: string): ThinkingLevel {
  if (!(THINKING_LEVELS as readonly string[]).includes(value))
    throw new InvalidArgumentError(`Expected one of: ${THINKING_LEVELS.join(", ")}.`);
  return value as ThinkingLevel;
}
function harnessTarget(command: Command): Command {
  return command.addOption(
    new Option(
      "-h, --harness <id|name>",
      "Explicit harness (default: HPI_HARNESS, then the harness of the current directory)",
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

function pair(value: string, previous: Record<string, string>): Record<string, string> {
  const index = value.indexOf("=");
  if (index <= 0) throw new InvalidArgumentError("Expected NAME=VALUE.");
  return { ...previous, [value.slice(0, index)]: value.slice(index + 1) };
}

type McpAddOptions = {
  harness?: string;
  header: Record<string, string>;
  env: Record<string, string>;
  cwd?: string;
  headersCommand?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  callbackPort?: number;
  scope?: string;
  registration?: "auto" | "dcr" | "cimd";
  authServerMetadataUrl?: string;
  grant?: "client_credentials";
  tokenUrl?: string;
  tokenAuthMethod?: "client_secret_basic" | "client_secret_post";
  timeout?: number;
  device?: boolean;
  login: boolean;
  description?: string;
};

/** The `.hpi/mcp.json` entry for `hpi mcp add`: a URL makes an HTTP server, anything after `--` a stdio command. */
function mcpEntry(target: string[], options: McpAddOptions): Record<string, unknown> {
  if (!target.length) throw new InvalidArgumentError("Give a URL, or a command after --.");
  const timeout = options.timeout === undefined ? {} : { timeout: options.timeout };
  if (target.length === 1 && /^https?:\/\//i.test(target[0]!)) {
    const oauth = Object.fromEntries(
      Object.entries({
        grantType: options.grant,
        clientId: options.oauthClientId,
        clientSecret: options.oauthClientSecret,
        callbackPort: options.callbackPort,
        scope: options.scope,
        clientRegistration: options.registration,
        authServerMetadataUrl: options.authServerMetadataUrl,
        tokenUrl: options.tokenUrl,
        tokenAuthMethod: options.tokenAuthMethod,
      }).filter(([, value]) => value !== undefined),
    );
    if (Object.keys(options.env).length || options.cwd)
      throw new InvalidArgumentError("--env and --cwd are for commands; HTTP servers take --header.");
    return {
      url: target[0],
      ...(Object.keys(options.header).length ? { headers: options.header } : {}),
      ...(options.headersCommand ? { headersCommand: options.headersCommand } : {}),
      ...(Object.keys(oauth).length ? { oauth } : {}),
      ...timeout,
    };
  }
  if (Object.keys(options.header).length || options.headersCommand || options.oauthClientId || options.grant)
    throw new InvalidArgumentError("--header, --headers-command and OAuth options are for URLs; commands take --env.");
  const [command, ...args] = target;
  return {
    command,
    ...(args.length ? { args } : {}),
    ...(Object.keys(options.env).length ? { env: options.env } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...timeout,
  };
}

function ready(title: string, info: DaemonInfo): string {
  const access = [
    ...(info.requireToken === undefined ? [] : [`Token: ${info.requireToken ? "required (show it with: hpi daemon token)" : "not required"}`]),
    ...(info.allowOrigins?.length ? [`Allowed web origins: ${info.allowOrigins.map(output.plain).join(", ")}`] : []),
    ...(info.allowHosts?.length ? [`Allowed hosts: ${info.allowHosts.map(output.plain).join(", ")}`] : []),
  ].map((line) => "\n" + line).join("");
  return `${title} (PID ${info.pid}).${info.url ? `\nAddress: ${output.plain(info.url)}` : ""}\nState directory: ${output.plain(info.stateDir)}${access}`;
}
function list(value: string, previous: string[] | false | undefined): string[] {
  return [...(Array.isArray(previous) ? previous : []), value];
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
    const { url, token } = program.opts<{ url?: string; token?: string }>();
    client ??= await connect({ ...(url === undefined ? {} : { url }), ...(token === undefined ? {} : { token }) });
    if (signal.aborted) {
      await client.close();
      throw new HpiError("cancelled", "Command canceled");
    }
    return client;
  };
  const close = () => {
    void client?.close().catch(() => {});
  };
  /** The address of a daemon that the command names, when it is not this machine's own. */
  const named = (): string | undefined => program.opts<{ url?: string }>().url ?? (process.env.HPI_URL || undefined);
  program
    .description("Manage persistent local AI harnesses and conversations.")
    .option(
      "--json",
      "Output JSON instead of human-readable text (watch uses JSONL)",
    )
    .option("-v, --version", "Show the installed version")
    .option("--url <url>", "The daemon's address (default: HPI_URL, then this machine's daemon)")
    .option("--token <token>", "The daemon's token, when it requires one (default: HPI_TOKEN; this machine's daemon needs none)")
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
      .option(
        "--listen <host:port>",
        "Address the HTTP API listens on, saved in the service configuration (first default: 127.0.0.1:24744)",
      )
      .option("--require-token", "Require the daemon's token on every request. Saved; show the token with hpi daemon token")
      .option("--no-require-token", "Stop requiring the token")
      .option("--insecure", "Allow an address beyond this machine without a token. Saved")
      .option("--no-insecure", "Stop allowing it")
      .option("--allow-origin <origin>", "A web origin whose pages may call the API, for example https://app.example.com. Repeatable; saved, replacing the saved list", list)
      .option("--no-allow-origin", "Allow no web origin")
      .option("--allow-host <host>", "A Host name that a proxy or tunnel forwards, for example hpi.example.com. Repeatable; saved, replacing the saved list", list)
      .option("--no-allow-host", "Allow no extra Host name")
      .action(async (options: {
        stateDir?: string;
        listen?: string;
        requireToken?: boolean;
        insecure?: boolean;
        allowOrigin?: string[] | false;
        allowHost?: string[] | false;
      }) => {
        // Nothing answers at that address before the daemon runs, and its service is installed on its own machine.
        if (named() !== undefined)
          throw new HpiError(
            "local_only",
            `daemon start works only on the daemon's own machine, and ${program.opts().url === undefined ? "HPI_URL" : "--url"} names ${named()}`,
          );
        const info = await startDaemon({
          ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
          ...(options.listen === undefined ? {} : { listen: options.listen }),
          ...(options.requireToken === undefined ? {} : { requireToken: options.requireToken }),
          ...(options.insecure === undefined ? {} : { insecure: options.insecure }),
          ...(options.allowOrigin === undefined ? {} : { allowOrigins: options.allowOrigin || [] }),
          ...(options.allowHost === undefined ? {} : { allowHosts: options.allowHost || [] }),
        });
        await report(info, ready("Daemon is ready", info));
      }),
    "  hpi daemon start\n  hpi daemon start --state-dir /path/to/state\n  hpi daemon start --listen 127.0.0.1:24744\n  hpi daemon start --listen 0.0.0.0:24744 --require-token\n  hpi daemon start --allow-origin https://app.example.com",
  );
  examples(
    daemon.command("token")
      .description("Show the token the daemon requires. Turn the token on with hpi daemon start --require-token.")
      .option("--rotate", "Save a new token and restart the daemon, so the old token stops working")
      .action(async (options: { rotate?: boolean }) => {
        const settings = options.rotate ? { rotate: true } : {};
        const result = named() === undefined ? await daemonToken(settings) : await (await connected()).daemon.token(settings);
        await report(
          result,
          result.rotated ? `The daemon now requires a new token:\n${output.plain(result.token)}` : output.plain(result.token),
        );
      }),
    "  hpi daemon token\n  hpi daemon token --rotate\n  HPI_URL=http://10.0.0.5:24744 HPI_TOKEN=<token> hpi harness list",
  );
  examples(
    daemon.command("status")
      .description("Show the daemon's address, process, state directory, who may call it, and harnesses that failed to recover.")
      .action(async () => {
        const api = await connected();
        const info = await api.health();
        await report(
          info,
          `${ready(info.recovering ? "Daemon is recovering harnesses" : "Daemon is ready", info)}${
            info.errors.length ? `\nHarnesses that failed: ${info.errors.map((item) => output.plain(item.id)).join(", ")}` : ""
          }`,
        );
      }),
    "  hpi daemon status\n  hpi daemon status --url http://10.0.0.5:24744 --token <token>",
  );
  examples(
    daemon.command("stop")
      .description("Stop the daemon and uninstall its systemd service. Preserve data and credentials. With --url or HPI_URL, the daemon at that address stops itself; starting it again takes access to its machine.")
      .action(async () => {
        const url = named();
        const result = url === undefined ? await stopDaemon() : await (await connected()).daemon.stop();
        await report(
          result,
          url === undefined
            ? "Daemon stopped and systemd service uninstalled. Data and credentials preserved."
            : `Daemon at ${output.plain(url)} stopped and its systemd service is being uninstalled. Data and credentials preserved.\nStart it again on its machine with: hpi daemon start`,
        );
      }),
    "  hpi daemon stop\n  hpi daemon stop --json\n  hpi daemon stop --url http://10.0.0.5:24744 --token <token>",
  );
  examples(
    daemon.command("restart")
      .description("Restart the installed daemon with its saved configuration and wait for harness recovery. With --url or HPI_URL, the daemon at that address restarts itself.")
      .action(async () => {
        const url = named();
        const info = url === undefined ? await restartDaemon() : await (await connected()).daemon.restart();
        await report(info, ready(url === undefined ? "Daemon restarted and ready" : `Daemon at ${output.plain(url)} restarted and ready`, info));
      }),
    "  hpi daemon restart\n  hpi daemon restart --json\n  hpi daemon restart --url http://10.0.0.5:24744 --token <token>",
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
  examples(
    harness
      .command("reload")
      .description(
        "Load a running harness's workspace again (.hpi/config.json, SYSTEM.md, AGENTS.md, skills, extensions) without stopping its conversations. If anything fails to load, nothing changes.",
      )
      .argument("[harness]", "Harness ID or name (default: current directory)")
      .action(async (ref: string | undefined) => {
        const api = await connected();
        const target = await resolveHarness(api, ref, "harness reload");
        const result = await api.harnesses.reload(target);
        await report(result, output.harnessReload(result));
      }),
    "  hpi harness reload\n  hpi harness reload worker",
  );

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
        "--thinking <level>",
        `How much the model thinks: ${THINKING_LEVELS.join(", ")} (default: none set; a fork keeps its parent's)`,
        thinking,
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
            thinking?: ThinkingLevel;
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
          if (options.thinking !== undefined) creation.thinkingLevel = options.thinking;
          const api = await connected();
          const target = await resolveHarness(
            api,
            options.harness,
            "conversation create --model <provider/model>",
          );
          const item = await api.conversations.create(target, creation);
          await report(
            item,
            `Conversation ${item.id} created on harness ${output.plain(target)}.\nModel: ${output.plain(item.model ?? "not configured")}${item.thinkingLevel ? `\nThinking: ${item.thinkingLevel}` : ""}${item.parent ? `\nForked from conversation ${item.parent.conversationId} at entry ${item.parent.at}.` : ""}\nSend a message: hpi send 'Your message' -h ${output.plain(output.shellArgument(target))} -c ${item.id}`,
          );
        },
      ),
    "  hpi conversation create --model openai/gpt-6-luna\n  hpi conversation create -h worker --model openai/gpt-6-luna --add-extension interactions\n  hpi conversation create --fork 2\n  hpi conversation create -h worker --fork 2 --at 8 --remove-extension skills",
  );
  examples(
    extensionOptions(conversationTarget(conversation.command("configure")))
      .description(
        "Change a conversation's model, its thinking level, its extension policy, or several of them. History and id stay; a new model or level applies at the next model request, also in a run in progress. With no flags, change nothing.",
      )
      .option("--model <provider/model>", "Switch the conversation to this model (see hpi models)")
      .option("--thinking <level>", `Set how much the model thinks: ${THINKING_LEVELS.join(", ")}`, thinking)
      .addOption(
        new Option(
          "--inherit-extensions",
          "Clear the conversation policy and inherit harness defaults",
        ).conflicts(["addExtension", "removeExtension"]),
      )
      .action(async (options: TargetOptions & ExtensionOptions & { model?: string; thinking?: ThinkingLevel }) => {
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
          ...(options.thinking === undefined ? {} : { thinkingLevel: options.thinking }),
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
          `Conversation ${id} configured on harness ${output.plain(ref)}.\nModel: ${output.plain(item.model ?? "not configured")}${options.model === undefined ? " (unchanged)" : ""}.\nThinking: ${item.thinkingLevel ?? "not set"}${options.thinking === undefined ? " (unchanged)" : ""}.\n${detail}`,
        );
      }),
    "  hpi conversation configure -c 2 --model anthropic/claude-opus-5-5\n  hpi conversation configure -c 2 --thinking high\n  hpi conversation configure --add-extension interactions\n  hpi conversation configure -h worker -c 2 --add-extension interactions --remove-extension skills\n  hpi conversation configure -h worker -c 2 --inherit-extensions",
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
    conversationTarget(program.command("status"))
      .description(
        "Tell whether a conversation is working: busy while it has a run, idle otherwise.",
      )
      .usage("[options]")
      .option(
        "--tree",
        "Count the conversations it owns too, at any depth, background work included, and list each",
      )
      .option(
        "--wait [idle|busy]",
        "Answer when the status is this one (default: idle); at once when it already is",
      )
      .action(
        async (options: TargetOptions & { tree?: boolean; wait?: string | true }) => {
          const wait = options.wait === true ? "idle" : options.wait;
          if (wait !== undefined && wait !== "idle" && wait !== "busy")
            throw new HpiError("invalid_argument", "--wait takes idle or busy");
          const api = await connected();
          const ref = await resolveHarness(api, options.harness, "status");
          const id = await resolveConversation(api, ref, options.conversation, "status");
          const result = await api.status(ref, id, { tree: options.tree, wait });
          await report(result, output.status(result, ref, options.tree === true));
        },
      ),
    "  hpi status\n  hpi status -h worker -c 2\n  hpi status -h worker -c 2 --tree\n  hpi status -h worker -c 2 --wait\n  hpi status -h worker -c 2 --tree --wait busy --json",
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
  const auth = group(
    "auth",
    "Sign a harness in to model providers. The sign-ins are kept in its directory, in .hpi/auth.json, and it uses no others.",
  );
  examples(
    harnessTarget(auth.command("login"))
      .description(
        "Sign in to a provider. Human mode uses terminal prompts; JSON mode uses structured stderr and stdin answers.",
      )
      .argument("<provider>", "Provider ID, for example openai or openrouter")
      .option(
        "--account <name>",
        "Sign in a second identity for this provider. Its models are <provider>@<name>/<model>.",
      )
      .action(async (provider: string, options: { account?: string; harness?: string }) => {
        const api = await connected();
        const harness = await resolveHarness(api, options.harness, "auth login <provider>");
        const receipt = await login(
          api,
          harness,
          provider,
          json(),
          signal,
          options.account,
        );
        await report(
          receipt,
          `Signed in to ${output.plain(receipt.provider)} using ${receipt.type === "oauth" ? "OAuth" : "an API key"}. The credential is saved in .hpi/auth.json of harness ${output.plain(harness)}'s directory.`,
        );
      }),
    "  hpi auth login openai\n  hpi auth login openai -h worker\n  hpi auth login openai --account work\n  hpi auth login openrouter\n  hpi auth login openai --json",
  );
  examples(
    harnessTarget(auth.command("list"))
      .description("List the harness's saved credentials. Secrets are never shown.")
      .action(async (options: { harness?: string }) => {
        const api = await connected();
        const items = await api.auth.list(await resolveHarness(api, options.harness, "auth list"));
        await report(items, output.credentials(items));
      }),
    "  hpi auth list\n  hpi auth list -h worker\n  hpi auth list --json",
  );
  examples(
    harnessTarget(auth.command("logout"))
      .description(
        "Remove a saved credential. A named account stops existing, and conversations that use it fail until you sign in again with the same name.",
      )
      .argument("<provider>", "Provider ID, for example openai or openai@work")
      .action(async (provider: string, options: { harness?: string }) => {
        const api = await connected();
        const receipt = await api.auth.logout(await resolveHarness(api, options.harness, "auth logout <provider>"), provider);
        await report(
          receipt,
          `Removed the saved credential for ${output.plain(receipt.provider)}.`,
        );
      }),
    "  hpi auth logout openai@work\n  hpi auth logout openrouter --json",
  );
  const mcp = group(
    "mcp",
    "Connect a harness to MCP servers. They are kept in its directory, in .hpi/mcp.json, and a running harness picks up changes.",
  );
  examples(
    harnessTarget(mcp.command("add"))
      .description(
        "Add a server and set up what it needs: OAuth sign-in in your browser, a key, or a client secret. A URL adds an HTTP server; a command after -- adds a local one.",
      )
      .argument("<name>", "Server name; its tools are mcp__<name>__<tool>")
      .argument("<target...>", "URL, or -- followed by a command and its arguments")
      .option("--header <name=value>", "HTTP header, for example Authorization=Bearer ${KEY} (repeatable)", pair, {})
      .option("--env <name=value>", "Environment variable of the command (repeatable)", pair, {})
      .option("--cwd <dir>", "Working directory of the command, relative to the harness's directory")
      .option("--headers-command <command>", "Shell command that prints a JSON object of headers, run again after a 401")
      .option("--oauth-client-id <id>", "A client registered with the server's authorization server")
      .option("--oauth-client-secret <secret>", "Its secret")
      .option("--callback-port <port>", "Fixed loopback port of the redirect URI http://127.0.0.1:<port>/callback", positive)
      .option("--scope <scopes>", "OAuth scopes to request, separated by spaces")
      .addOption(new Option("--registration <how>", "How to identify without a client ID").choices(["auto", "dcr", "cimd"]))
      .option("--auth-server-metadata-url <url>", "Authorization server metadata to use instead of discovery")
      .addOption(new Option("--grant <grant>", "OAuth grant for a machine client").choices(["client_credentials"]))
      .option("--token-url <url>", "Token endpoint for client credentials")
      .addOption(new Option("--token-auth-method <method>", "How client credentials authenticate").choices(["client_secret_basic", "client_secret_post"]))
      .option("--timeout <seconds>", "Connection and request timeout (default 60)", positive)
      .option("--device", "Sign in with a device code instead of a browser redirect")
      .option("--no-login", "Save the server without signing in or asking for a key")
      .option("--description <text>", "One line that tells the model what the server is for")
      .action(async (name: string, target: string[], options: McpAddOptions) => {
        const entry = { ...mcpEntry(target, options), ...(options.description?.trim() ? { description: options.description.trim() } : {}) };
        const client = await connected();
        const harness = await resolveHarness(client, options.harness, "mcp add <name> <target>");
        const server = await interactive(json(), signal, (interaction) =>
          client.mcp.add(harness, name, entry, interaction, {
            login: options.login,
            ...(options.device ? { device: true } : {}),
          }),
        );
        await report(server, output.mcpServer(server, "Added"));
      }),
    "  hpi mcp add tracker https://mcp.example.com/mcp\n  hpi mcp add search https://search.example.com/mcp --header 'Authorization=Bearer ${SEARCH_KEY}'\n  hpi mcp add files -- npx -y some-mcp-server --root .\n  hpi mcp add tracker https://mcp.example.com/mcp --device",
  );
  examples(
    harnessTarget(mcp.command("add-json"))
      .description("Add a server from its .hpi/mcp.json entry, then set up what it needs, as add does")
      .argument("<name>", "Server name")
      .argument("<json>", "The entry, for example '{\"url\": \"https://mcp.example.com/mcp\"}'")
      .option("--device", "Sign in with a device code instead of a browser redirect")
      .option("--no-login", "Save the server without signing in or asking for a key")
      .action(async (name: string, text: string, options: { harness?: string; device?: boolean; login: boolean }) => {
        let entry: unknown;
        try {
          entry = JSON.parse(text);
        } catch {
          throw new InvalidArgumentError("The entry must be JSON.");
        }
        const client = await connected();
        const harness = await resolveHarness(client, options.harness, "mcp add-json <name> <json>");
        const server = await interactive(json(), signal, (interaction) =>
          client.mcp.add(harness, name, entry as Record<string, unknown>, interaction, {
            login: options.login,
            ...(options.device ? { device: true } : {}),
          }),
        );
        await report(server, output.mcpServer(server, "Added"));
      }),
    `  hpi mcp add-json tracker '{"url": "https://mcp.example.com/mcp"}'`,
  );
  examples(
    harnessTarget(mcp.command("list"))
      .description("List the harness's servers, with their status when it runs. Secrets are never shown.")
      .action(async (options: { harness?: string }) => {
        const api = await connected();
        const items = await api.mcp.list(await resolveHarness(api, options.harness, "mcp list"));
        await report(items, output.mcpServers(items));
      }),
    "  hpi mcp list\n  hpi mcp list -h worker --json",
  );
  examples(
    harnessTarget(mcp.command("login"))
      .description("Sign in to a server again, in your browser or with a device code")
      .argument("<name>", "Server name")
      .option("--device", "Sign in with a device code instead of a browser redirect")
      .action(async (name: string, options: { harness?: string; device?: boolean }) => {
        const client = await connected();
        const harness = await resolveHarness(client, options.harness, "mcp login <name>");
        const server = await interactive(json(), signal, (interaction) =>
          client.mcp.login(harness, name, interaction, options.device ? { device: true } : {}),
        );
        await report(server, output.mcpServer(server, "Signed in to"));
      }),
    "  hpi mcp login tracker\n  hpi mcp login tracker --device",
  );
  examples(
    harnessTarget(mcp.command("logout"))
      .description("Forget a server's tokens. The provider is not told; revoke access there if needed.")
      .argument("<name>", "Server name")
      .action(async (name: string, options: { harness?: string }) => {
        const api = await connected();
        const server = await api.mcp.logout(await resolveHarness(api, options.harness, "mcp logout <name>"), name);
        await report(server, output.mcpServer(server, "Signed out of"));
      }),
    "  hpi mcp logout tracker",
  );
  examples(
    harnessTarget(mcp.command("describe"))
      .description("Set the one line that tells the model what a server is for, or remove it with an empty text")
      .argument("<name>", "Server name")
      .argument("<description>", "One line, for example 'Our issue tracker: issues, projects and cycles'")
      .action(async (name: string, description: string, options: { harness?: string }) => {
        const api = await connected();
        const server = await api.mcp.describe(await resolveHarness(api, options.harness, "mcp describe <name> <description>"), name, description);
        await report(server, output.mcpServer(server, "Described"));
      }),
    "  hpi mcp describe tracker 'Our issue tracker: issues, projects and cycles'\n  hpi mcp describe tracker ''",
  );
  examples(
    harnessTarget(mcp.command("remove"))
      .description("Remove a server from the harness")
      .argument("<name>", "Server name")
      .action(async (name: string, options: { harness?: string }) => {
        const api = await connected();
        const receipt = await api.mcp.remove(await resolveHarness(api, options.harness, "mcp remove <name>"), name);
        await report(receipt, `Removed MCP server ${output.plain(receipt.name)}.`);
      }),
    "  hpi mcp remove tracker",
  );
  examples(
    harnessTarget(mcp.command("reconnect"))
      .description("Read .hpi/mcp.json again in the running harness, and connect one server, or every one, again")
      .argument("[name]", "Server name")
      .action(async (name: string | undefined, options: { harness?: string }) => {
        const api = await connected();
        const items = await api.mcp.reconnect(await resolveHarness(api, options.harness, "mcp reconnect"), name);
        await report(items, output.mcpServers(items));
      }),
    "  hpi mcp reconnect\n  hpi mcp reconnect tracker",
  );
  examples(
    harnessTarget(program.command("models"))
      .description(
        "List the chat models a harness can use: those of every provider it is signed in to (hpi auth), or that the daemon's environment configures.",
      )
      .option("--provider <id>", "Only this provider, for example openai@work")
      .action(async (options: { provider?: string; harness?: string }) => {
        const api = await connected();
        const items = await api.models.list(
          await resolveHarness(api, options.harness, "models"),
          options.provider === undefined ? {} : { provider: options.provider },
        );
        await report(items, output.models(items));
      }),
    "  hpi models\n  hpi models -h worker\n  hpi models --provider openai\n  hpi models --json",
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
