import type { MutableModels, Provider } from "@earendil-works/pi-ai";
import { HpiError } from "../protocol.js";
import type { Credentials } from "./auth.js";

/** No built-in provider ID contains this, so an account ID cannot collide with one. */
const SEPARATOR = "@";
const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export type AccountRef = { id: string; base: string; account?: string };

/** Resolve `openai` + `work`, or `openai@work`, to the provider ID that owns the credential. */
export function accountRef(provider: string, account?: string): AccountRef {
  const at = provider.indexOf(SEPARATOR);
  if (account === undefined) {
    if (at < 0) return { id: provider, base: provider };
    account = provider.slice(at + 1);
    provider = provider.slice(0, at);
  } else if (at >= 0)
    throw new HpiError(
      "invalid_account",
      "Name the account once: provider@account, or provider with an account",
    );
  if (!provider || !NAME.test(account))
    throw new HpiError(
      "invalid_account",
      "Account names use lower-case letters, digits, '.', '_' and '-', start with a letter or digit, and have at most 32 characters",
    );
  return { id: provider + SEPARATOR + account, base: provider, account };
}

/**
 * A second identity for one provider. pi-ai keeps one credential per provider ID, so an account is
 * a provider with its own ID that reuses the base provider's authentication and requests.
 */
export function accountProvider(
  base: Provider,
  id: string,
  account: string,
): Provider {
  if (base.refreshModels)
    throw new HpiError(
      "account_unsupported",
      "Providers with a dynamic model list do not support named accounts",
    );
  // Models route requests and read credentials by model.provider, so listed models carry the account ID.
  const own = <T extends { provider: string }>(model: T): T => ({
    ...model,
    provider: id,
  });
  // Provider request code branches on its own ID (ChatGPT sign-in, Copilot headers, Anthropic threads).
  const native = <T extends { provider: string }>(model: T): T => ({
    ...model,
    provider: base.id,
  });
  const { getAllModels, filterModels, filterAllModels } = base;
  const { fetchDeferred, cancelDeferred, generateImages, classify } = base;
  return {
    id,
    name: `${base.name} (${account})`,
    auth: base.auth,
    ...(base.baseUrl === undefined ? {} : { baseUrl: base.baseUrl }),
    ...(base.headers === undefined ? {} : { headers: base.headers }),
    getModels: () => base.getModels().map(own),
    ...(getAllModels && {
      getAllModels: () => getAllModels.call(base).map(own),
    }),
    ...(filterModels && {
      filterModels: (models, credential) =>
        filterModels.call(base, models.map(native), credential).map(own),
    }),
    ...(filterAllModels && {
      filterAllModels: (models, credential) =>
        filterAllModels.call(base, models.map(native), credential).map(own),
    }),
    stream: (model, context, options) =>
      base.stream(native(model), context, options),
    streamSimple: (model, context, options) =>
      base.streamSimple(native(model), context, options),
    ...(fetchDeferred && {
      fetchDeferred: (model, handle, options) =>
        fetchDeferred.call(base, native(model), handle, options),
    }),
    ...(cancelDeferred && {
      cancelDeferred: (model, handle, options) =>
        cancelDeferred.call(base, native(model), handle, options),
    }),
    ...(generateImages && {
      generateImages: (model, context, options) =>
        generateImages.call(base, native(model), context, options),
    }),
    ...(classify && {
      classify: (model, context, options) =>
        classify.call(base, native(model), context, options),
    }),
  };
}

/** An account exists exactly while its credential does. Restore them before any harness runs. */
export async function restoreAccounts(
  models: MutableModels,
  credentials: Credentials,
): Promise<void> {
  for (const { providerId } of await credentials.list()) {
    if (!providerId.includes(SEPARATOR) || models.getProvider(providerId))
      continue;
    try {
      const ref = accountRef(providerId);
      const base = models.getProvider(ref.base);
      if (base)
        models.setProvider(accountProvider(base, ref.id, ref.account!));
    } catch {
      // A credential this version cannot serve stays on disk and must not stop the daemon.
    }
  }
}

export function isAccount(provider: string): boolean {
  return provider.includes(SEPARATOR);
}
