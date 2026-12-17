/**
 * Parse what the user pasted from Wolt's login email (docs/wolt-api.md section 3.5):
 *   https://wolt.com/me/magic_login?email=..&email_hash=..&token=..&attribution=..&ref=..
 * or just the token. Only `token` is used. Error messages never contain the token or the link.
 */

export class MagicLinkParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MagicLinkParseError";
  }
}

const WOLT_HOSTS = new Set(["wolt.com", "www.wolt.com"]);
const BARE_TOKEN = /^[A-Za-z0-9._~+/=-]{8,512}$/;

function isSafeLinkWrapper(host: string): boolean {
  return host.endsWith(".safelinks.protection.outlook.com");
}

export function parseMagicLink(input: string): { token: string } {
  let raw = input.trim().replace(/^<|>$/g, "").trim();
  if (raw === "") throw new MagicLinkParseError("Empty input: paste the full login link from the Wolt email.");

  const looksLikeUrl = /^https?:\/\//i.test(raw) || /^(www\.)?wolt\.com\//i.test(raw) || raw.includes("magic_login");
  if (!looksLikeUrl) {
    if (!BARE_TOKEN.test(raw)) {
      throw new MagicLinkParseError("This is neither a wolt.com login link nor a bare token. Paste the full link copied from the Wolt login email.");
    }
    return { token: raw };
  }

  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MagicLinkParseError("Could not parse the link. Copy it again from the email (right-click -> Copy link address) and paste it unchanged.");
  }
  // Outlook "safe links" wrap the real URL in ?url=...
  if (isSafeLinkWrapper(url.hostname.toLowerCase())) {
    const inner = url.searchParams.get("url");
    if (inner) return parseMagicLink(inner);
  }
  const host = url.hostname.toLowerCase();
  if (!WOLT_HOSTS.has(host)) {
    throw new MagicLinkParseError(`The link points to "${host}", not wolt.com. Only login links from Wolt's own email are accepted.`);
  }
  if (!/\/me\/magic_login\/?$/.test(url.pathname)) {
    throw new MagicLinkParseError("This wolt.com link is not a login link (expected a /me/magic_login link from the Wolt login email).");
  }
  if ((url.searchParams.get("new_user") ?? "").toLowerCase() === "true") {
    throw new MagicLinkParseError(
      "This link is for creating a NEW Wolt account. Sign-up is not supported here: finish registration on wolt.com, then request a normal login email.",
    );
  }
  const token = url.searchParams.get("token");
  if (!token) throw new MagicLinkParseError("The link has no token parameter. Copy the whole link from the email, not just part of it.");
  return { token };
}
