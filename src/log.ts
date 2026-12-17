// stdout is the MCP JSON-RPC channel: everything human-readable goes to stderr.
// Never pass token values to these functions.

const debugEnabled = /^(1|true|yes)$/i.test(process.env.WOLT_DEBUG ?? "");

/**
 * One log record = one line: CR/LF and other control characters (including Unicode line/paragraph separators and
 * bidi overrides) are escaped, so text that came from a client (names, slugs, error messages) cannot forge lines.
 */
// Built from a string so the compiler cannot emit a raw U+2028 into a regex literal (a syntax error).
const UNSAFE = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]", "g");

export function oneLine(msg: string): string {
  return msg.replace(UNSAFE, (c) => {
    if (c === "\n") return "\\n";
    if (c === "\r") return "\\r";
    if (c === "\t") return "\\t";
    return `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

/** Quote a client-supplied value for a log line: truncated, JSON-quoted, control characters escaped. */
export function quoteForLog(value: unknown, max = 60): string {
  const s = typeof value === "string" ? value : String(value);
  return JSON.stringify(s.length > max ? `${s.slice(0, max)}…` : s);
}

export function logInfo(msg: string): void {
  process.stderr.write(`[wolt-mcp] ${oneLine(msg)}\n`);
}

export function logError(msg: string): void {
  process.stderr.write(`[wolt-mcp] ERROR ${oneLine(msg)}\n`);
}

export function logDebug(msg: string): void {
  if (debugEnabled) process.stderr.write(`[wolt-mcp] debug ${oneLine(msg)}\n`);
}
