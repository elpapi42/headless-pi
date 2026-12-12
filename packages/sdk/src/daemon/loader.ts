import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Extension, Registry } from "@earendil-works/pi-durable";
import { HpiError } from "../protocol.js";
import { type BuiltinExtension, type BuiltinHost, builtins } from "./builtins/index.js";
import { Config } from "./config.js";
import { discoverExtensions } from "./extensions.js";

/** A built-in extension as a load created it: the extension it installs, and what it gave the harness. */
export class BuiltinSlot {
  /** The extension `create` returned. */
  created?: Extension;
  /** The extension of this built-in in the registry, once its load is installed. */
  installed?: Extension;
  /** An extension the built-in replaced itself with before its load was installed. */
  private latest?: Extension;
  private readonly closers: (() => Promise<void>)[] = [];
  service?: unknown;

  constructor(
    readonly builtin: BuiltinExtension,
    private readonly registry: Registry,
  ) {}

  host(): BuiltinHost {
    return {
      replace: (extension) => {
        if (!this.installed) {
          this.latest = extension;
          return;
        }
        // A reload or a local extension took its place.
        if (this.registry.snapshot().extension(this.builtin.name) !== this.installed) return;
        this.installed = extension;
        this.registry.install(extension);
      },
      onClose: (close) => void this.closers.push(close),
      provide: (service) => void (this.service = service),
    };
  }

  /** The extension to install: the latest one the built-in gave. */
  current(): Extension {
    this.installed ??= this.latest ?? this.created!;
    return this.installed;
  }

  close(): Promise<unknown> {
    return Promise.allSettled(this.closers.map((close) => close()));
  }
}

/** The workspace's extensions as one load found them, ready to install in a harness's registry. */
export class Load {
  constructor(
    private readonly registry: Registry,
    /** The built-ins of this load, by name, including those kept from the previous load. */
    readonly slots: Map<string, BuiltinSlot>,
    private readonly order: (Extension | BuiltinSlot)[],
    /** `defaultExtensions` of config.json, when set. */
    readonly defaults: string[] | undefined,
  ) {}

  /**
   * Installs the extensions in order, each in place of the installed one with its name, and removes the installed
   * extensions this load does not have. Synchronous, so nothing reads the registry halfway. Returns the built-ins of
   * `previous` this load replaced, for the caller to close.
   */
  install(previous?: Map<string, BuiltinSlot>): BuiltinSlot[] {
    const names = new Set<string>();
    for (const item of this.order) {
      const extension = item instanceof BuiltinSlot ? item.current() : item;
      names.add(extension.name);
      this.registry.install(extension);
    }
    for (const extension of this.registry.snapshot().installed())
      if (!names.has(extension.name)) this.registry.uninstall(extension);
    return [...(previous?.values() ?? [])].filter((slot) => this.slots.get(slot.builtin.name) !== slot);
  }
}

/**
 * Loads the workspace's extensions: the built-ins, in their order, each replaced by a local extension of the same
 * name, then the other local extensions from `.hpi/extensions/`. A built-in marked `keep` is taken from `previous`
 * when it has one. `skip` receives each local extension that fails to load, which is then left out; without it, any
 * failure fails the load, listing every local extension that failed.
 */
export async function load(
  cwd: string,
  registry: Registry,
  options: {
    previous?: Map<string, BuiltinSlot>;
    skip?: (error: HpiError) => void;
    /** Imports a local extension's entry point. */
    importFile?: (file: string) => Promise<unknown>;
  } = {},
): Promise<Load> {
  const importFile = options.importFile ?? ((file: string) => import(pathToFileURL(file).href));
  const config = await Config.read(cwd);
  const failures: HpiError[] = [];
  let skipped = 0;
  const fail = (error: HpiError) => {
    if (!options.skip) return void failures.push(error);
    skipped++;
    options.skip(error);
  };
  const local: Extension[] = [];
  for (const file of await discoverExtensions(join(cwd, ".hpi", "extensions"), fail)) {
    try {
      const module = (await importFile(file)) as { default?: unknown };
      const exports: unknown[] = Array.isArray(module.default) ? module.default : [module.default];
      if (
        exports.some(
          (extension) =>
            !extension || typeof extension !== "object" || typeof (extension as Extension).name !== "string",
        )
      )
        throw new Error("Must default-export a Durable extension or array of extensions");
      local.push(...(exports as Extension[]));
    } catch (error) {
      fail(new HpiError("invalid_extension", `Failed to load extension ${file}: ${String(error)}`));
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new HpiError(
      "invalid_extension",
      failures.map((failure) => failure.message).join("\n"),
      { errors: failures.map((failure) => ({ code: failure.code, message: failure.message })) },
    );

  const slots = new Map<string, BuiltinSlot>();
  const created: BuiltinSlot[] = [];
  const order: (Extension | BuiltinSlot)[] = [];
  try {
    for (const builtin of builtins) {
      // A local extension of the same name takes the built-in's place, and the built-in is never created.
      const replacement = local.find((extension) => extension.name === builtin.name);
      if (replacement) {
        order.push(replacement);
        continue;
      }
      let slot = builtin.keep ? options.previous?.get(builtin.name) : undefined;
      if (!slot) {
        slot = new BuiltinSlot(builtin, registry);
        created.push(slot);
        try {
          slot.created = await builtin.create(cwd, config.section(builtin.name), slot.host());
        } catch (error) {
          if (error instanceof HpiError) throw error;
          throw new HpiError("invalid_extension", `Built-in extension ${builtin.name}: ${String(error)}`);
        }
      }
      slots.set(builtin.name, slot);
      order.push(slot);
    }
    for (const extension of local) if (!order.includes(extension)) order.push(extension);
    let defaults = config.names("defaultExtensions");
    if (defaults !== undefined) {
      const names = new Set(order.map((item) => (item instanceof BuiltinSlot ? item.builtin.name : item.name)));
      const unknown = defaults.filter((name) => !names.has(name));
      // A name may be that of a local extension that was skipped: it is left out, so the harness still starts.
      if (unknown.length > 0 && skipped > 0 && options.skip) {
        for (const name of unknown)
          options.skip(
            new HpiError("unknown_extension", `defaultExtensions names ${JSON.stringify(name)}, which did not load; it is left out`),
          );
        defaults = defaults.filter((name) => names.has(name));
      } else if (unknown.length > 0)
        throw new HpiError(
          "invalid_config",
          `Invalid ${config.file}: defaultExtensions: Unknown extension ${JSON.stringify(unknown[0])}`,
          { name: unknown[0], installed: [...names] },
        );
    }
    return new Load(registry, slots, order, defaults);
  } catch (error) {
    await Promise.all(created.map((slot) => slot.close()));
    throw error;
  }
}
