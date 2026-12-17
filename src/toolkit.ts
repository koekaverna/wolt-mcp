/** Shared helpers for tool handlers: result building, response size cap, error wrapping, common schemas. */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { HOW_TO_SET_TOKEN, WoltApiError } from "./errors.js";
import { logError } from "./log.js";

/** Hard cap for one tool result (characters of JSON). */
export const MAX_RESULT_CHARS = 30_000;

/**
 * Shrink a result until its JSON fits: repeatedly halve the longest array found anywhere in the object and
 * record what was cut as `<key>_more: n` next to it, plus a top-level `truncated` hint.
 */
export function fitToCap(data: unknown, cap = MAX_RESULT_CHARS): unknown {
  let text = JSON.stringify(data);
  if (text.length <= cap || typeof data !== "object" || data === null) return data;
  const clone = JSON.parse(text) as Record<string, unknown>;
  for (let guard = 0; guard < 40 && text.length > cap; guard++) {
    let best: { parent: Record<string, unknown>; key: string; len: number } | undefined;
    const visit = (o: unknown): void => {
      if (!o || typeof o !== "object") return;
      if (Array.isArray(o)) {
        o.forEach(visit);
        return;
      }
      for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
        if (Array.isArray(v) && v.length > 1) {
          const len = JSON.stringify(v).length;
          if (!best || len > best.len) best = { parent: o as Record<string, unknown>, key: k, len };
        }
        visit(v);
      }
    };
    visit(clone);
    if (!best) break;
    const arr = best.parent[best.key] as unknown[];
    const keep = Math.max(1, Math.floor(arr.length / 2));
    const prevMore = typeof best.parent[`${best.key}_more`] === "number" ? (best.parent[`${best.key}_more`] as number) : 0;
    best.parent[`${best.key}_more`] = prevMore + arr.length - keep;
    best.parent[best.key] = arr.slice(0, keep);
    clone.truncated = `Result exceeded ${cap} characters; lists were shortened (see *_more counts). Narrow the request (fewer lines, a category, a lower limit) to see everything.`;
    text = JSON.stringify(clone);
  }
  return clone;
}

export function ok(data: unknown, structured = false): CallToolResult {
  const fitted = fitToCap(data);
  const r: CallToolResult = { content: [{ type: "text", text: JSON.stringify(fitted) }] };
  if (structured && fitted && typeof fitted === "object" && !Array.isArray(fitted)) r.structuredContent = fitted as Record<string, unknown>;
  return r;
}

export function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/** How the tools are hosted: stdio (one local user) or HTTP (many users behind OAuth). */
export interface ToolOptions {
  mode: "stdio" | "http";
  /** what to tell the user when there is no usable Wolt session */
  loginHint: string;
  /** HTTP mode: revoke this user's connector tokens and delete their data */
  disconnect?: () => Promise<Record<string, unknown>>;
}

export const STDIO_TOOL_OPTIONS: ToolOptions = { mode: "stdio", loginHint: HOW_TO_SET_TOKEN };

export function wrap<A>(name: string, fn: (args: A) => Promise<unknown>, structured = false, loginHint: string = HOW_TO_SET_TOKEN): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return ok(await fn(args), structured);
    } catch (e) {
      const err = e as Error;
      let msg = `${name} failed: ${err.message}`;
      if (e instanceof WoltApiError && (e.status === 401 || e.status === 403)) {
        msg += ` (Authentication was rejected even after a token refresh; the session may be dead. ${loginHint})`;
      } else if (e instanceof WoltApiError && (e.status === 429 || e.status >= 500)) {
        msg += " (Wolt is rate-limiting or having trouble; wait a minute and retry, with fewer lines/venues per call.)";
      }
      // stack traces only for programming errors; input/validation problems are explained in the message
      if (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError || e instanceof SyntaxError) logError(`${name}: ${err.stack ?? err.message}`);
      return fail(msg);
    }
  };
}

/** Run `fn` over items with at most `n` in flight, keeping order. */
export async function mapPool<T, R>(items: T[], n: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

export const latLon = {
  lat: z.number().min(-90).max(90).optional().describe("Latitude (WGS84). Default: the default address from preferences, else WOLT_LAT, else the first saved Wolt address (when logged in)."),
  lon: z.number().min(-180).max(180).optional().describe("Longitude (WGS84). Default: the default address from preferences, else WOLT_LON."),
};
export const venueSlug = z.string().min(1).describe('Venue slug, e.g. "wolt-market-limassol-west1" (from find_venues).');

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
export const LOCAL_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
