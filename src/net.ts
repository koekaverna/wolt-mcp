/**
 * Outbound request policy (both modes): the server only ever talks to Wolt's own API hosts over HTTPS,
 * and never follows redirects. Anything else is a bug or an injection attempt and is refused before
 * a connection is made.
 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  "consumer-api.wolt.com",
  "restaurant-api.wolt.com",
  "authentication.wolt.com",
  "payment-service.wolt.com",
  // only for WOLT_AUTH_PROVIDER=pedregal refreshes (docs 3.3)
  "unified-gateway.dashapi.com",
]);

export class BlockedRequestError extends Error {
  constructor(host: string) {
    super(`blocked outbound request to "${host}": not an allowed Wolt API host`);
    this.name = "BlockedRequestError";
  }
}

export function assertAllowedUrl(input: string): URL {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    throw new BlockedRequestError("(invalid URL)");
  }
  if (u.protocol !== "https:" || !ALLOWED_HOSTS.has(u.hostname) || u.port !== "" || u.username || u.password) throw new BlockedRequestError(u.host);
  return u;
}

/** Wrap a fetch so it only reaches allowed hosts and never follows redirects. */
export function guardFetch(f: FetchLike): FetchLike {
  return (input, init) => {
    assertAllowedUrl(input);
    return f(input, { ...init, redirect: "manual" });
  };
}
