import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HpiError } from "../protocol.js";

/**
 * The workspace's `.hpi/config.json`. A key is validated only when it is read,
 * so keys and fields nothing reads are ignored. Absent keys return undefined.
 * A section is checked to be an object only when one of its fields is read.
 */
export class Config {
  private constructor(
    readonly file: string,
    private readonly value: () => unknown,
    private readonly path: string,
  ) {}

  static async read(cwd: string): Promise<Config> {
    const file = join(cwd, ".hpi", "config.json");
    let source: string;
    try {
      source = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return new Config(file, () => ({}), "");
      throw new HpiError("invalid_config", `Cannot read ${file}: ${String(error)}`);
    }
    let values: unknown;
    try {
      values = JSON.parse(source);
    } catch (error) {
      throw new HpiError("invalid_config", `Invalid ${file}: ${String(error)}`);
    }
    if (!isObject(values))
      throw new HpiError("invalid_config", `Invalid ${file}: must be a JSON object`);
    return new Config(file, () => values, "");
  }

  /** A nested section. Absent: an empty section. Not an object: invalid once one of its fields is read. */
  section(key: string): Config {
    return new Config(this.file, () => this.get(key), this.at(key));
  }

  string(key: string): string | undefined {
    const value = this.get(key);
    if (value === undefined) return undefined;
    if (!isText(value)) throw this.invalid(key, "a non-empty string");
    return value;
  }

  boolean(key: string): boolean | undefined {
    const value = this.get(key);
    if (value === undefined) return undefined;
    if (typeof value !== "boolean") throw this.invalid(key, "true or false");
    return value;
  }

  integer(key: string, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
    const value = this.get(key);
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
      throw this.invalid(key, `an integer from ${min} to ${max}`);
    return value;
  }

  /** A list of extension names, deduplicated in order. */
  names(key: string): string[] | undefined {
    const value = this.get(key);
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every((item) => isText(item, 1024)))
      throw this.invalid(key, "an array of extension names");
    return [...new Set(value as string[])];
  }

  /** Who may call a tool: a non-empty list of "model" and "tools", deduplicated in order. */
  callers(key: string): ("model" | "tools")[] | undefined {
    const value = this.get(key);
    if (value === undefined) return undefined;
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      !value.every((item) => item === "model" || item === "tools")
    )
      throw this.invalid(key, 'a non-empty array of "model" and "tools"');
    return [...new Set(value as ("model" | "tools")[])];
  }

  /** An error about this key, naming the file and the key's full path. */
  invalid(key: string, expected: string): HpiError {
    return new HpiError(
      "invalid_config",
      `Invalid ${this.file}: ${this.at(key)} must be ${expected}`,
    );
  }

  private get(key: string): unknown {
    const value = this.value();
    if (value === undefined) return undefined;
    if (!isObject(value))
      throw new HpiError("invalid_config", `Invalid ${this.file}: ${this.path} must be an object`);
    return value[key];
  }

  private at(key: string): string {
    return this.path ? `${this.path}.${key}` : key;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isText(value: unknown, max = 65536): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= max && !value.includes("\0");
}
