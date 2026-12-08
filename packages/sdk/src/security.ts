import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite } from "./paths.js";
import { HpiError } from "./protocol.js";
/** Who may call the daemon's HTTP API, beyond the checks that are always on. */
export type Security = {
  /** Every request must carry `Authorization: Bearer <token>`. */
  requireToken: boolean;
  /** Allows an address beyond this machine without a token. */
  insecure: boolean;
  /** Browser origins allowed to call the API. */
  allowOrigins: string[];
  /** `Host` values accepted besides this machine's own names, for a proxy or tunnel. */
  allowHosts: string[];
};
export const NO_SECURITY: Security = { requireToken: false, insecure: false, allowOrigins: [], allowHosts: [] };
/** True for an address that only this machine reaches. */
export function isLoopback(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "::1" || /^127(\.\d{1,3}){3}$/.test(name);
}
const HOST = /^(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::(\d{1,5}))?$/;
function splitHost(value: string): { name: string; port?: string } | undefined {
  const match = HOST.exec(value.trim().toLowerCase());
  return match ? { name: match[1]!, ...(match[2] === undefined ? {} : { port: match[2] }) } : undefined;
}
/** A browser origin as browsers send it: `scheme://host[:port]`. */
export function normalizeOrigin(value: unknown): string {
  try {
    if (typeof value !== "string") throw new Error();
    const url = new URL(value.trim());
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.pathname !== "/" || url.search || url.hash || url.username || url.password
    )
      throw new Error();
    return url.origin;
  } catch {
    throw new HpiError("invalid_origin", "An allowed origin is scheme://host[:port], for example https://app.example.com");
  }
}
/** A `Host` value: a hostname or an IP address, with an optional port. */
export function normalizeHost(value: unknown): string {
  const host = typeof value === "string" ? splitHost(value) : undefined;
  if (!host) throw new HpiError("invalid_host", "An allowed host is a hostname or an IP address, with an optional port");
  return host.name + (host.port === undefined ? "" : `:${host.port}`);
}
/** Normalizes settings from options, a unit file, or the command line. */
export function normalizeSecurity(value: Partial<Security> = {}): Security {
  for (const key of ["requireToken", "insecure"] as const)
    if (value[key] !== undefined && typeof value[key] !== "boolean")
      throw new HpiError("invalid_argument", `${key} must be true or false`);
  for (const key of ["allowOrigins", "allowHosts"] as const)
    if (value[key] !== undefined && !Array.isArray(value[key]))
      throw new HpiError("invalid_argument", `${key} must be a list`);
  return {
    requireToken: value.requireToken === true,
    insecure: value.insecure === true,
    allowOrigins: [...new Set((value.allowOrigins ?? []).map(normalizeOrigin))],
    allowHosts: [...new Set((value.allowHosts ?? []).map(normalizeHost))],
  };
}
/** Refuses an address beyond this machine that neither a token nor the owner's explicit choice covers. */
export function checkListen(host: string, security: Security): void {
  if (!isLoopback(host) && !security.requireToken && !security.insecure)
    throw new HpiError(
      "insecure_listen",
      `Listening on ${host} without a token gives anyone who reaches it full control; add --require-token, or --insecure`,
    );
}
/**
 * Whether a request's `Host` names this daemon. A daemon on a loopback address accepts only loopback names and the
 * allowed hosts, so a web page whose domain was pointed at 127.0.0.1 (DNS rebinding) is refused.
 */
export function hostAllowed(header: string | undefined, listenHost: string, security: Security): boolean {
  if (!isLoopback(listenHost)) return true;
  const host = header === undefined ? undefined : splitHost(header);
  if (!host) return false;
  if (isLoopback(host.name)) return true;
  return security.allowHosts.some((allowed) => {
    const entry = splitHost(allowed)!;
    return entry.name === host.name && (entry.port === undefined || entry.port === host.port);
  });
}
const TOKEN = /^[\x21-\x7e]{16,512}$/;
/** Whether a string can be sent as a bearer token. */
export function validToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN.test(value);
}
export function tokenFile(stateDir: string): string {
  return join(stateDir, "token");
}
/** The token saved in a state directory, if any. */
export async function readToken(stateDir: string): Promise<string | undefined> {
  const file = tokenFile(stateDir);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new HpiError("unsafe_token", `The token file ${file} must be a private file owned by the current user`);
  const token = (await readFile(file, "utf8")).trim();
  if (!validToken(token))
    throw new HpiError("invalid_token", `The token file ${file} holds no usable token; delete it or run hpi daemon token --rotate`);
  return token;
}
/** Saves a new random token in a state directory and returns it. */
export async function writeToken(stateDir: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await atomicWrite(tokenFile(stateDir), token + "\n");
  return token;
}
/** Compares a presented token with the daemon's in constant time. */
export function tokenMatches(presented: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}
