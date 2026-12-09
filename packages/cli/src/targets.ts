import { realpath } from "node:fs/promises";
import { HpiError } from "@elpapi42/headless-pi-sdk";
import type { Client, HarnessInfo } from "@elpapi42/headless-pi-sdk";
import { shellArgument } from "./output.js";

export type TargetOptions = { harness?: string; conversation?: number };

export function explicitTarget<T extends string | number>(
  positional: T | undefined,
  option: T | undefined,
  target: "harness" | "conversation",
): T | undefined {
  if (positional !== undefined && option !== undefined && positional !== option)
    throw new HpiError(
      "invalid_argument",
      `Conflicting ${target} targets. Specify one ${target}.`,
    );
  return option ?? positional;
}

export async function currentDirectory(): Promise<string> {
  try {
    return await realpath(process.cwd());
  } catch {
    throw new HpiError(
      "invalid_cwd",
      "Cannot resolve the current directory. Change directory or provide an explicit harness.",
    );
  }
}

export async function resolveHarness(
  client: Client,
  ref: string | undefined,
  usage: string,
  defaultToDirectory = false,
): Promise<string> {
  if (ref !== undefined) return ref;
  // The default harness, for a daemon whose paths the current directory does not name.
  const preset = process.env.HPI_HARNESS?.trim();
  if (preset) return preset;
  const registered = await client.harnesses.list();
  const selector = usage.startsWith("harness ") ? "" : "-h ";
  if (!client.local) {
    // The current directory is a path on this machine, and the daemon is not this machine's own.
    const candidates = registered.map(({ id, name, cwd }: HarnessInfo) => ({ id, ...(name ? { name } : {}), cwd }));
    const example = `hpi ${usage} ${selector}${candidates[0] ? shellArgument(candidates[0].name ?? candidates[0].id) : "<id|name>"}`;
    throw new HpiError(
      "harness_required",
      `This daemon is not this machine's own, so the current directory does not name one of its harnesses.${
        candidates.length
          ? ` Its harnesses: ${candidates.map((item) => `${item.id}${item.name ? ` (${item.name})` : ""}`).join(", ")}.`
          : " It has no harnesses."
      } Name one: ${example}, or set HPI_HARNESS.${
        defaultToDirectory ? " To start a new one, give an absolute path on the daemon's machine." : ""
      }`,
      { candidates, example },
    );
  }
  const cwd = await currentDirectory();
  const matches = registered.filter((item) => item.cwd === cwd);
  if (matches.length === 1) return matches[0]!.id;
  if (!matches.length && defaultToDirectory) return cwd;
  const candidates = (matches.length ? matches : registered).map(
    ({ id, name, cwd }: HarnessInfo) => ({ id, ...(name ? { name } : {}), cwd }),
  );
  const example = `hpi ${usage} ${selector}${candidates[0] ? shellArgument(candidates[0].id) : "<id|name>"}`;
  const choices = candidates.length
    ? ` Available harnesses: ${candidates.map((item) => `${item.id}${item.name ? ` (${item.name})` : ""}`).join(", ")}.`
    : "";
  throw new HpiError(
    matches.length ? "harness_ambiguous" : "harness_context_missing",
    `${matches.length ? "Multiple harnesses are registered" : "No harness is registered"} for ${cwd}.${choices} Choose explicitly: ${example}${matches.length ? "" : ". To start one here: hpi harness start"}`,
    { cwd, candidates, example },
  );
}

export async function resolveConversation(
  client: Client,
  harness: string,
  id: number | undefined,
  usage: string,
): Promise<number> {
  if (id !== undefined) return id;
  const candidates: number[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.conversations.list(harness, {
      limit: 2 - candidates.length,
      ...(cursor ? { cursor } : {}),
    });
    candidates.push(...page.items.map((item) => item.id));
    cursor = page.next;
  } while (candidates.length < 2 && cursor);
  if (candidates.length === 1 && !cursor) return candidates[0]!;
  const example = candidates.length
    ? `hpi ${usage} -h ${shellArgument(harness)} -c ${candidates[0]}`
    : `hpi conversation create -h ${shellArgument(harness)} --model <provider/model>`;
  throw new HpiError(
    candidates.length ? "conversation_ambiguous" : "conversation_context_missing",
    candidates.length
      ? `Harness ${harness} has multiple conversations (${candidates.join(", ")}${cursor ? ", ..." : ""}). Choose explicitly: ${example}`
      : `Harness ${harness} has no conversations. Create one: ${example}`,
    { harness, candidates, ...(cursor ? { more: true } : {}), example },
  );
}
