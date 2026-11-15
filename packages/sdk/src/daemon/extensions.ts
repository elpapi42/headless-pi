import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { extensionNames, HpiError, record } from "../protocol.js";

export async function defaultExtensions(
  cwd: string,
): Promise<string[] | undefined> {
  const file = join(cwd, ".hpi", "config.json");
  let source: string;
  try {
    source = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new HpiError("invalid_config", `Cannot read ${file}: ${String(error)}`);
  }
  try {
    const config = record(JSON.parse(source));
    for (const key of Object.keys(config))
      if (key !== "defaultExtensions") throw new Error(`Unsupported setting ${key}`);
    return config.defaultExtensions === undefined
      ? undefined
      : extensionNames(config.defaultExtensions, "defaultExtensions");
  } catch (error) {
    throw new HpiError("invalid_config", `Invalid ${file}: ${String(error)}`);
  }
}

function isExtensionFile(file: string): boolean {
  return /\.(?:m?js|m?ts)$/.test(file) && !/\.d\.(?:m?ts)$/.test(file);
}

function invalid(file: string, message: string): HpiError {
  return new HpiError("invalid_extension", `Extension ${file}: ${message}`);
}

async function folderEntries(directory: string): Promise<string[]> {
  const file = join(directory, "package.json");
  let source: string | undefined;
  try {
    source = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw invalid(file, `Cannot read package manifest: ${String(error)}`);
  }
  if (source !== undefined) {
    let manifest: unknown;
    try {
      manifest = JSON.parse(source);
    } catch {
      throw invalid(file, "Package manifest must contain valid JSON");
    }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest))
      throw invalid(file, "Package manifest must be an object");
    const pi = (manifest as Record<string, unknown>).pi;
    if (pi !== undefined) {
      if (!pi || typeof pi !== "object" || Array.isArray(pi))
        throw invalid(file, "pi must be an object");
      if (Object.hasOwn(pi, "extensions")) {
        const entries = (pi as Record<string, unknown>).extensions;
        if (
          !Array.isArray(entries) ||
          entries.some(
            (entry) =>
              typeof entry !== "string" ||
              !entry.trim() ||
              entry.includes("\0") ||
              isAbsolute(entry) ||
              !isExtensionFile(entry),
          )
        )
          throw invalid(
            file,
            "pi.extensions must be an array of relative JavaScript or TypeScript entry-point paths",
          );
        return entries.map((entry: string) => resolve(directory, entry));
      }
    }
  }
  for (const name of ["index.ts", "index.js", "index.mts", "index.mjs"]) {
    const entry = join(directory, name);
    try {
      if ((await stat(entry)).isFile()) return [entry];
      throw invalid(entry, "Entry point must be a file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return [];
}

export async function discoverExtensions(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw invalid(directory, `Cannot read extension directory: ${error.message}`);
    },
  );
  const candidates: string[] = [];
  for (const entry of entries) {
    const file = resolve(directory, entry.name);
    let kind;
    try {
      kind = entry.isSymbolicLink() ? await stat(file) : entry;
    } catch (error) {
      throw invalid(file, `Cannot read extension path: ${String(error)}`);
    }
    if (kind.isFile() && isExtensionFile(entry.name)) candidates.push(file);
    else if (kind.isDirectory()) candidates.push(...(await folderEntries(file)));
  }
  const seen = new Set<string>();
  const files: string[] = [];
  for (const file of candidates.sort()) {
    let canonical: string;
    try {
      if (!(await stat(file)).isFile())
        throw invalid(file, "Entry point must be a file");
      canonical = await realpath(file);
    } catch (error) {
      if (error instanceof HpiError) throw error;
      throw invalid(file, `Cannot read entry point: ${String(error)}`);
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      files.push(file);
    }
  }
  return files;
}
