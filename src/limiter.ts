/** Outbound pacing towards Wolt and per-user cost budgets (HTTP mode). */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Bounds requests to Wolt: at most `maxInFlight` concurrently and at least `minSpacingMs` between starts.
 * In HTTP mode ONE instance is shared by every WoltClient of the process, so the bound holds for all users together
 * (the server has a single egress IP; Wolt throttling it would hit everyone).
 */
export class OutboundLimiter {
  private inFlight = 0;
  private readonly waiting: Array<() => void> = [];
  private nextStart = 0;
  /** highest concurrency observed (diagnostics/tests) */
  peak = 0;

  constructor(
    readonly maxInFlight = 4,
    readonly minSpacingMs = 120,
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    while (this.inFlight >= this.maxInFlight) await new Promise<void>((r) => this.waiting.push(r));
    this.inFlight++;
    this.peak = Math.max(this.peak, this.inFlight);
    const now = Date.now();
    const wait = this.nextStart - now;
    this.nextStart = Math.max(now, this.nextStart) + this.minSpacingMs;
    try {
      if (wait > 0) await sleep(wait);
      return await fn();
    } finally {
      this.inFlight--;
      this.waiting.shift()?.();
    }
  }
}

/**
 * Per-user token bucket of "cost units" refilled continuously (`perMinute` units per minute, burst = `perMinute`).
 * A call costs roughly the number of Wolt lookups it triggers (see toolCost), not 1, so a few big comparisons
 * exhaust the budget as fast as many small calls.
 */
export class CostBudget {
  private readonly buckets = new Map<string, { units: number; at: number }>();

  constructor(
    readonly perMinute: number,
    private readonly now: () => number = Date.now,
    private readonly maxKeys = 10_000,
  ) {}

  /** Charge `cost` units; returns 0 when allowed, else the seconds to wait before this call would fit. */
  take(key: string, cost: number): number {
    const t = this.now();
    const b = this.buckets.get(key) ?? { units: this.perMinute, at: t };
    b.units = Math.min(this.perMinute, b.units + ((t - b.at) / 60_000) * this.perMinute);
    b.at = t;
    const c = Math.min(cost, this.perMinute); // a single call larger than the burst is allowed on a full bucket
    if (b.units < c) {
      this.buckets.set(key, b);
      return Math.ceil(((c - b.units) / this.perMinute) * 60);
    }
    b.units -= c;
    this.buckets.delete(key);
    this.buckets.set(key, b);
    if (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    return 0;
  }
}

const count = (v: unknown, cap: number) => (Array.isArray(v) ? Math.min(v.length, cap) : 0);

/**
 * Estimated Wolt lookups for one JSON-RPC message: tools/call of resolve_list = lines, compare_venues =
 * lines x venues (+ venue lookups), reorder = items of the order (unknown up front, so a flat 10), everything else 1.
 * Protocol messages (initialize, tools/list, ...) cost 0 - they never reach Wolt.
 */
export function toolCost(message: unknown): number {
  const msgs = Array.isArray(message) ? message : [message];
  let total = 0;
  for (const m of msgs) {
    if (!m || typeof m !== "object") continue;
    const { method, params } = m as { method?: unknown; params?: { name?: unknown; arguments?: Record<string, unknown> } };
    if (method !== "tools/call") continue;
    const args = params?.arguments ?? {};
    switch (params?.name) {
      case "resolve_list":
        total += Math.max(1, count(args.lines, 100));
        break;
      case "compare_venues": {
        const venues = Math.max(1, count(args.venue_slugs, 10) || count(args.venues, 10) || 3);
        total += Math.max(1, count(args.lines, 100)) * venues + venues;
        break;
      }
      case "reorder":
        total += 10;
        break;
      default:
        total += 1;
    }
  }
  return total;
}
