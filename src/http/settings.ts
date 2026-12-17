/**
 * Listen address and trusted-proxy settings of the HTTP mode, from explicit env variables.
 *
 * Defaults are the safe host setup: listen on 127.0.0.1 and trust X-Forwarded-* only from loopback (Caddy on the same
 * machine). In a container the server has to listen on the container interface and Caddy's requests arrive from the
 * Docker gateway, so both can be set explicitly — within limits:
 *   - a non-loopback bind address is refused outside a container, and inside one it requires an explicit
 *     WOLT_MCP_TRUST_PROXY (otherwise every client would share the gateway's rate-limit bucket);
 *   - WOLT_MCP_TRUST_PROXY accepts only "loopback", loopback / private IPv4 addresses and private IPv4 ranges no wider
 *     than /16 — never "true", "*", public addresses or catch-all ranges, so a client-supplied X-Forwarded-For can only
 *     be believed when it was set by the proxy on the near side.
 */
import { isIPv4 } from "node:net";

export interface ListenSettings {
  host: string;
  port: number;
  /** value for Express "trust proxy" (comma-separated list) */
  trustProxy: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
}

function inRange(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

const PRIVATE_V4: Array<[string, number]> = [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
];

/** Validates one trust-proxy entry; returns an error message or undefined. */
export function checkTrustEntry(entry: string): string | undefined {
  if (entry === "loopback" || entry === "::1") return undefined;
  const [ip, bitsRaw] = entry.split("/");
  if (!ip || !isIPv4(ip)) return `"${entry}" is not "loopback", "::1" or an IPv4 address/range`;
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return `"${entry}" has an invalid prefix length`;
  if (!PRIVATE_V4.some(([base, b]) => inRange(ip, base, b))) return `"${entry}" is not a loopback or private address`;
  const isLoopback = inRange(ip, "127.0.0.0", 8);
  if (!isLoopback && bits < 16) return `"${entry}" is too wide (at most /16 for private ranges)`;
  if (isLoopback && bits < 8) return `"${entry}" is too wide`;
  return undefined;
}

export function parseListenSettings(env: NodeJS.ProcessEnv, opts: { inContainer: boolean }): ListenSettings {
  const host = (env.WOLT_MCP_HOST ?? "127.0.0.1").trim();
  const portRaw = env.WOLT_MCP_PORT;
  const port = portRaw === undefined || portRaw === "" ? 8790 : Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`WOLT_MCP_PORT must be a TCP port, got "${portRaw}"`);

  const trustRaw = env.WOLT_MCP_TRUST_PROXY?.trim();
  const entries = (trustRaw ?? "loopback").split(",").map((s) => s.trim()).filter(Boolean);
  if (entries.length === 0) throw new Error("WOLT_MCP_TRUST_PROXY is empty");
  for (const e of entries) {
    const err = checkTrustEntry(e);
    if (err) throw new Error(`WOLT_MCP_TRUST_PROXY: ${err}. Name only the reverse proxy (or the Docker gateway it arrives from).`);
  }

  if (!LOOPBACK_HOSTS.has(host)) {
    if (host !== "0.0.0.0" && !isIPv4(host)) throw new Error(`WOLT_MCP_HOST must be a loopback address, 0.0.0.0 or an IPv4 address, got "${host}"`);
    if (!opts.inContainer)
      throw new Error("WOLT_MCP_HOST may be non-loopback only inside a container (whose port is published on the host loopback); on the host expose the server only through the reverse proxy");
    if (!trustRaw) throw new Error("a non-loopback WOLT_MCP_HOST needs an explicit WOLT_MCP_TRUST_PROXY (the Docker gateway the reverse proxy's requests arrive from)");
  }
  return { host, port, trustProxy: entries.join(",") };
}
