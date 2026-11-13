import { realpath } from "node:fs/promises";
import { PidError } from "@elpapi42/pid-sdk";
import type { Client, HarnessInfo } from "@elpapi42/pid-sdk";
import { shellArgument } from "./output.js";

export type TargetOptions = { harness?: string; conversation?: number };

export function explicitTarget<T extends string | number>(
  positional: T | undefined,
  option: T | undefined,
  target: "harness" | "conversation",
): T | undefined {
  if (positional !== undefined && option !== undefined && positional !== option)
    throw new PidError(
      "invalid_argument",
      `Conflicting ${target} targets. Specify one ${target}.`,
    );
  return option ?? positional;
}

export async function currentDirectory(): Promise<string> {
  try {
    return await realpath(process.cwd());
  } catch {
    throw new PidError(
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
  const cwd = await currentDirectory();
  const registered = await client.harnesses.list();
  const matches = registered.filter((item) => item.cwd === cwd);
  if (matches.length === 1) return matches[0]!.id;
  if (!matches.length && defaultToDirectory) return cwd;
  const candidates = (matches.length ? matches : registered).map(
    ({ id, name, cwd }: HarnessInfo) => ({ id, ...(name ? { name } : {}), cwd }),
  );
  const selector = usage.startsWith("harness ") ? "" : "-h ";
  const example = `pid ${usage} ${selector}${candidates[0] ? shellArgument(candidates[0].id) : "<id|name>"}`;
  const choices = candidates.length
    ? ` Available harnesses: ${candidates.map((item) => `${item.id}${item.name ? ` (${item.name})` : ""}`).join(", ")}.`
    : "";
  throw new PidError(
    matches.length ? "harness_ambiguous" : "harness_context_missing",
    `${matches.length ? "Multiple harnesses are registered" : "No harness is registered"} for ${cwd}.${choices} Choose explicitly: ${example}${matches.length ? "" : ". To start one here: pid harness start"}`,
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
    ? `pid ${usage} -h ${shellArgument(harness)} -c ${candidates[0]}`
    : `pid conversation create -h ${shellArgument(harness)} --model <provider/model>`;
  throw new PidError(
    candidates.length ? "conversation_ambiguous" : "conversation_context_missing",
    candidates.length
      ? `Harness ${harness} has multiple conversations (${candidates.join(", ")}${cursor ? ", ..." : ""}). Choose explicitly: ${example}`
      : `Harness ${harness} has no conversations. Create one: ${example}`,
    { harness, candidates, ...(cursor ? { more: true } : {}), example },
  );
}
