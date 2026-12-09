import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { atomicWrite, privateDirectory } from "../paths.js";
import { HpiError } from "../protocol.js";

/** The installation's ID for provider sign-ins that want one. It belongs to the daemon, not to a sign-in. */
export async function deviceId(stateDir: string): Promise<string> {
  const file = join(await privateDirectory(join(stateDir, "auth")), ".device-id");
  let value: string;
  try {
    value = (await readFile(file, "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    value = randomUUID();
    await atomicWrite(file, value + "\n");
  }
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value))
    throw new HpiError("invalid_device_id", "The saved provider-login device ID is invalid");
  return value;
}

/** Where a workspace keeps its provider sign-ins. */
export function authFile(workspace: string): string {
  return join(workspace, ".hpi", "auth.json");
}

type AuthFile = { data: Record<string, unknown>; providers: Record<string, Credential> };

const queues = new Map<string, Promise<unknown>>();
const writing = new Set<Promise<unknown>>();

/** Resolves when every write started so far has finished; the daemon waits for it before it exits. */
export async function settledCredentialWrites(): Promise<void> {
  while (writing.size) await Promise.allSettled([...writing]);
}

/**
 * The provider sign-ins of one workspace: `.hpi/auth.json`, `{ "providers": { "<provider ID>": <credential> } }`, with
 * the credentials in plain text and mode 0600. A missing file has no sign-ins. The file is read on every use, so a
 * change made by hand counts at once; other keys of the file are kept. The daemon is its only writer: one store per
 * file, shared by every harness of the workspace, so a token refresh happens once.
 */
export class Credentials implements CredentialStore {
  private tails = new Map<string, Promise<unknown>>();
  readonly file: string;
  constructor(workspace: string) {
    this.file = authFile(workspace);
  }
  private async load(): Promise<AuthFile> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { data: {}, providers: {} };
      throw error;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new HpiError("invalid_auth_file", `${this.file} is not valid JSON`);
    }
    const providers = (data as { providers?: unknown } | null)?.providers ?? {};
    if (!data || typeof data !== "object" || Array.isArray(data) || typeof providers !== "object" || Array.isArray(providers))
      throw new HpiError("invalid_auth_file", `${this.file} must be an object with a "providers" object`);
    return { data: data as Record<string, unknown>, providers: providers as Record<string, Credential> };
  }
  async read(provider: string): Promise<Credential | undefined> {
    const { providers } = await this.load();
    return Object.hasOwn(providers, provider) ? providers[provider] : undefined;
  }
  async list(): Promise<{ providerId: string; type: Credential["type"] }[]> {
    return Object.entries((await this.load()).providers).map(([providerId, credential]) => ({ providerId, type: credential.type }));
  }
  /**
   * Replaces the file under the daemon's lock for it: reads it again, applies `change`, then writes a temporary file
   * and renames it, so sign-ins of different providers never overwrite each other.
   */
  private update(change: (providers: Record<string, Credential>) => boolean): Promise<void> {
    const previous = queues.get(this.file) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        const { data, providers } = await this.load();
        if (!change(providers)) return;
        // The workspace's own directory, not a private one: other files of the workspace live in it.
        await mkdir(dirname(this.file), { recursive: true });
        await atomicWrite(this.file, JSON.stringify({ ...data, providers }, null, 2) + "\n");
      });
    queues.set(this.file, next);
    writing.add(next);
    void next
      .finally(() => {
        writing.delete(next);
        if (queues.get(this.file) === next) queues.delete(this.file);
      })
      .catch(() => {});
    return next;
  }
  /** One at a time per provider: `fn` of a token refresh calls the provider, and must see the credential it replaces. */
  private async serial<T>(provider: string, action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const tail = (this.tails.get(provider) ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        signal?.throwIfAborted();
        return action();
      });
    this.tails.set(provider, tail);
    try {
      return await tail;
    } finally {
      if (this.tails.get(provider) === tail) this.tails.delete(provider);
    }
  }
  modify(
    provider: string,
    fn: (value: Credential | undefined) => Promise<Credential | undefined>,
    options?: { signal?: AbortSignal },
  ): Promise<Credential | undefined> {
    return this.serial(
      provider,
      async () => {
        const current = await this.read(provider);
        const next = await fn(current);
        options?.signal?.throwIfAborted();
        if (next !== undefined)
          await this.update((providers) => {
            providers[provider] = next;
            return true;
          });
        return next ?? current;
      },
      options?.signal,
    );
  }
  async delete(provider: string): Promise<void> {
    await this.serial(provider, () =>
      this.update((providers) => {
        if (!Object.hasOwn(providers, provider)) return false;
        delete providers[provider];
        return true;
      }),
    );
  }
}
