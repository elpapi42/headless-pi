import { oauthErrorHtml, oauthSuccessHtml } from "@earendil-works/pi-ai/utils/oauth-page";

/**
 * The page a browser gets at the end of a sign-in, when Headless Pi answers the redirect: pi-ai's own page, with
 * text that names no provider or server.
 */
export function signedInPage(): string {
  return oauthSuccessHtml("Signed in. You may now close this page.");
}

export function signInFailedPage(details?: string): string {
  return oauthErrorHtml("Sign-in failed.", details);
}

/** A request the sign-in cannot use: another path, another `state`, a repeat. */
export function refusedPage(message: string): string {
  return oauthErrorHtml(message);
}
