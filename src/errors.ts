export const BODY_SNIPPET_LIMIT = 800;

export function truncate(s: string, max = BODY_SNIPPET_LIMIT): string {
  return s.length > max ? `${s.slice(0, max)}... [${s.length - max} more chars]` : s;
}

/** Non-2xx response from a Wolt host. Message carries status, method, host+path and a body snippet. */
export class WoltApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly urlPath: string,
    readonly bodySnippet: string,
    /** larger (20k) redacted body, for the purchase error report */
    readonly fullBody?: string,
  ) {
    super(`Wolt API ${method} ${urlPath} -> HTTP ${status}: ${bodySnippet || "(empty body)"}`);
    this.name = "WoltApiError";
  }
}

/** Authentication is not configured or the session is dead. */
export class WoltAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WoltAuthError";
  }
}

/** Step-by-step login instructions for the model to relay to the user. */
export const LOGIN_STEPS = [
  "Ask the user to open https://wolt.com in a browser, click 'Log in', choose email and enter their email address (the captcha there must be solved by a human, so this step cannot be automated).",
  "Wolt sends a login email. The user must NOT click the link: they should right-click the login button/link in the email and choose 'Copy link address'.",
  "The user pastes that link into the chat; then call login_with_magic_link with it.",
  "Fallback: set WOLT_REFRESH_TOKEN to the `__wrtoken` cookie value of a browser logged in to wolt.com and restart the MCP server (see README).",
];

export const HOW_TO_SET_TOKEN =
  "To log in: ask the user to request a login email on wolt.com (Log in -> email), copy the link from the email " +
  "WITHOUT opening it (right-click -> Copy link address) and paste it here, then call login_with_magic_link. " +
  "Fallback: set WOLT_REFRESH_TOKEN to the `__wrtoken` cookie of a logged-in browser and restart the server. See auth_status for details.";

/** Strip anything that looks like a bearer/refresh token from text before surfacing it. */
export function redact(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 8) out = out.split(s).join("<redacted>");
  }
  return out;
}
