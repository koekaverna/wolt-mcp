/**
 * Thin Wolt HTTP client: one function per endpoint, see docs/wolt-api.md.
 *
 * Anonymous endpoints are [OBSERVED]. Authenticated endpoints were observed live in a browser session
 * (Bearer header alone is sufficient) EXCEPT: token refresh (tokens.ts), active-order tracking,
 * the active-order details beyond what was observed. Ordering and payment are deliberately not implemented.
 * If something breaks on a real run, fix the path/body right here.
 * All functions return the parsed JSON as `unknown`; shaping happens in format.ts / tools.ts.
 */
import { OutboundLimiter } from "./limiter.js";
import type { Config } from "./config.js";
import { WoltApiError, redact, truncate } from "./errors.js";
import { logDebug } from "./log.js";
import { guardFetch } from "./net.js";
import type { FetchLike, WoltAuth } from "./tokens.js";

export const CONSUMER_API = "https://consumer-api.wolt.com";
export const RESTAURANT_API = "https://restaurant-api.wolt.com";
export const PAYMENT_API = "https://payment-service.wolt.com";

type Method = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

interface RequestOpts {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  auth?: boolean;
  /** Retry once after refreshing on 401 (default true). */
  retryOn401?: boolean;
  headers?: Record<string, string>;
  /** Return null instead of throwing on 404. */
  allow404?: boolean;
  /** Read-only request: retried with backoff on 429/502/503/504 (GETs always are). */
  retryable?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class WoltClient {
  private readonly fetchImpl: FetchLike;
  /**
   * Cap on concurrent requests to Wolt and spacing between them (at most ~8 per second). In stdio mode each client
   * has its own; in HTTP mode the server passes ONE limiter shared by all per-request clients of the process.
   */
  readonly limiter: OutboundLimiter;

  private slot<T>(fn: () => Promise<T>): Promise<T> {
    return this.limiter.run(fn);
  }

  constructor(
    private readonly cfg: Config,
    private readonly tokens: WoltAuth,
    fetchImpl?: FetchLike,
    limiter?: OutboundLimiter,
  ) {
    this.fetchImpl = guardFetch(fetchImpl ?? ((input, init) => fetch(input, init)));
    this.limiter = limiter ?? new OutboundLimiter();
  }

  /** Whether this client has a Wolt session (auth endpoints can be called). */
  isLoggedIn(): Promise<boolean> {
    return this.tokens.isConfigured();
  }

  get language(): string {
    return this.cfg.language;
  }

  private baseHeaders(): Record<string, string> {
    return {
      Accept: "application/json",
      Platform: "Web",
      "Client-Version": this.cfg.clientVersion,
      ClientVersionNumber: this.cfg.clientVersion,
      "App-Language": this.cfg.language,
      "App-Locale": this.cfg.language,
    };
  }

  async request(method: Method, base: string, path: string, opts: RequestOpts = {}): Promise<unknown> {
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const shownPath = `${url.host}${url.pathname}${url.search}`;

    const send = async (token: string | undefined): Promise<Response> => {
      const headers: Record<string, string> = { ...this.baseHeaders(), ...(opts.headers ?? {}) };
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";
      if (token) headers.Authorization = `Bearer ${token}`;
      logDebug(`${method} ${shownPath}`);
      const retryable = method === "GET" || opts.retryable === true;
      for (let attempt = 0; ; attempt++) {
        const res = await this.slot(() =>
          this.fetchImpl(url.toString(), { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined }),
        );
        if (!retryable || attempt >= 3 || ![429, 502, 503, 504].includes(res.status)) return res;
        const ra = Number(res.headers.get("retry-after"));
        await res.body?.cancel().catch(() => undefined);
        const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 8000) : [1000, 3000, 6000][attempt]!;
        logDebug(`HTTP ${res.status} on ${shownPath}; retrying in ${wait} ms`);
        await sleep(wait);
      }
    };

    let token = opts.auth ? await this.tokens.getAccessToken() : undefined;
    let res = await send(token);
    if (res.status === 401 && opts.auth && token && opts.retryOn401 !== false) {
      await res.body?.cancel().catch(() => undefined);
      token = await this.tokens.handleUnauthorized(token);
      res = await send(token);
    }

    const text = await res.text();
    if (res.status === 404 && opts.allow404) return null;
    if (!res.ok) {
      const red = redact(text, this.tokens.secrets());
      throw new WoltApiError(res.status, method, shownPath, truncate(red), truncate(red, 20000));
    }
    if (text.trim() === "") return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new WoltApiError(res.status, method, shownPath, `response is not JSON: ${truncate(text, 300)}`);
    }
  }

  // ---------------------------------------------------------------- anonymous [OBSERVED]

  /** 5.1 Venue list for a location (~2 MB). */
  venueListPage(lat: number, lon: number): Promise<unknown> {
    return this.request("GET", CONSUMER_API, "/v1/pages/restaurants", { query: { lat, lon } });
  }

  /** 5.1 Retail/stores page (groceries, pharmacies, ...; venue.product_line tells which). [OBSERVED] */
  retailListPage(lat: number, lon: number): Promise<unknown> {
    return this.request("GET", CONSUMER_API, "/v1/pages/retail", { query: { lat, lon } });
  }

  /**
   * 6. One category page of a lazily loaded ("partial") assortment. [OBSERVED] Works for leaf
   * (sub)categories; a top-level category with subcategories returns no items. Only available items are
   * returned (item_ids may list more). Paged via metadata.next_page_token -> ?page_token=.
   */
  assortmentCategory(slug: string, categorySlug: string, pageToken?: string): Promise<unknown> {
    return this.request("GET", CONSUMER_API, `/consumer-api/consumer-assortment/v1/venues/slug/${encodeURIComponent(slug)}/assortment/categories/slug/${encodeURIComponent(categorySlug)}`, {
      query: { language: this.cfg.language, page_token: pageToken },
    });
  }

  /** 6. Items by id. [OBSERVED] Returns only currently available items. */
  assortmentItems(slug: string, itemIds: string[]): Promise<unknown> {
    return this.request("POST", CONSUMER_API, `/consumer-api/consumer-assortment/v1/venues/slug/${encodeURIComponent(slug)}/assortment/items`, {
      query: { language: this.cfg.language },
      body: { item_ids: itemIds },
      retryable: true,
    });
  }

  /** 5.2 Search. target = "venues" | "items". */
  search(q: string, target: "venues" | "items", lat: number, lon: number): Promise<unknown> {
    return this.request("POST", CONSUMER_API, "/v1/pages/search", {
      body: { q: q.trim().slice(0, 50), target, lat, lon },
      retryable: true,
    });
  }

  /** 5.3 Search within one venue's assortment. */
  venueItemSearch(slug: string, q: string): Promise<unknown> {
    return this.request("POST", CONSUMER_API, `/consumer-api/consumer-assortment/v1/venues/slug/${encodeURIComponent(slug)}/assortment/items/search`, {
      query: { language: this.cfg.language },
      body: { q },
      retryable: true,
    });
  }

  /** 5.4 Static venue page (no location). */
  venueStatic(slug: string): Promise<unknown> {
    return this.request("GET", CONSUMER_API, `/order-xp/web/v1/pages/venue/slug/${encodeURIComponent(slug)}/static`);
  }

  /** 5.4 Dynamic venue info (open status, fees, estimates) for a location. */
  venueDynamic(slug: string, lat?: number, lon?: number): Promise<unknown> {
    return this.request("GET", CONSUMER_API, `/order-xp/web/v1/venue/slug/${encodeURIComponent(slug)}/dynamic/`, {
      query: { lat, lon },
    });
  }

  /** 6. Full menu. */
  assortment(slug: string): Promise<unknown> {
    return this.request("GET", CONSUMER_API, `/consumer-api/consumer-assortment/v1/venues/slug/${encodeURIComponent(slug)}/assortment`, {
      query: { language: this.cfg.language },
    });
  }

  // ---------------------------------------------------------------- authenticated (observed live unless marked [BUNDLE])

  /** Current user (used by auth_status). */
  userMe(): Promise<unknown> {
    return this.request("GET", RESTAURANT_API, "/v1/user/me", { auth: true });
  }

  /** 4. Saved delivery addresses. */
  deliveryInfo(): Promise<unknown> {
    return this.request("GET", RESTAURANT_API, "/v2/delivery/info", { auth: true });
  }

  /** 7. All baskets (paged). */
  basketsPage(lat: number, lon: number, startAfterTime?: number): Promise<unknown> {
    return this.request("GET", CONSUMER_API, "/order-xp/web/v1/pages/baskets", {
      auth: true,
      query: { lat, lon, start_after_time: startAfterTime },
    });
  }

  /** 7. Basket for one venue. Wolt answers 404 with body `null` when there is none -> returns null. */
  basketForVenue(venueId: string): Promise<unknown> {
    return this.request("GET", CONSUMER_API, "/order-xp/v1/baskets/venue", {
      auth: true,
      // [OBSERVED LIVE] CloudFront caches the 404 "no basket" answer for ~10 s ("Error from cloudfront", Age: 7), so a
      // GET shortly after creating a basket can still say "none". A unique query parameter avoids that cache entry.
      query: { venue_id: venueId, _: Date.now() },
      allow404: true,
    });
  }

  /** 7. Create or replace (upsert) the venue's basket with the full item list; returns the same basket id. */
  createBasket(body: { venue_id: string; currency: string; items: unknown[] }): Promise<unknown> {
    return this.request("POST", CONSUMER_API, "/order-xp/v1/baskets", { auth: true, body });
  }

  /** 7. Delete baskets by id. */
  deleteBaskets(ids: string[]): Promise<unknown> {
    return this.request("POST", CONSUMER_API, "/order-xp/v1/baskets/bulk/delete", { auth: true, body: { ids } });
  }

  /** 8. Server-priced checkout page. Safe: does not create an order. */
  checkoutPage(purchasePlan: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", CONSUMER_API, "/order-xp/web/v2/pages/checkout", {
      auth: true,
      body: { purchase_plan: purchasePlan },
    });
  }

  /** 8. Saved payment methods (cards at results.cards[], results.invoices). No query params. [OBSERVED LIVE] */
  savedPaymentMethods(): Promise<unknown> {
    return this.request("GET", RESTAURANT_API, "/v3/user/me/payment_methods", { auth: true });
  }

  /**
   * 8. Payment methods selectable at checkout, as a UI tree (list -> group -> payment-method elements).
   * Selectable id = element.method.id for saved cards, element.method.type for wallets. [OBSERVED LIVE]
   */
  checkoutPaymentMethods(body: Record<string, unknown>): Promise<unknown> {
    return this.request("POST", PAYMENT_API, "/v1/payment-methods/checkout", { auth: true, body });
  }

  /** 10. Orders page: { orders[], next_page_token }. First page has no params. */
  ordersPage(pageToken?: string): Promise<unknown> {
    return this.request("GET", CONSUMER_API, "/order-xp/web/v1/pages/orders", { auth: true, query: { page_token: pageToken } });
  }

  /** 10. Details of one purchase. */
  orderDetails(purchaseId: string): Promise<unknown> {
    return this.request("GET", RESTAURANT_API, `/v2/order_details/purchase/${encodeURIComponent(purchaseId)}`, { auth: true });
  }

  /** 10. Live tracking of an active order: {drivers:[{delivering_your_order, delivery_eta, heading, location, vehicle}], expires_in_seconds, order_details}. [OBSERVED LIVE, active order] */
  purchaseTracking(purchaseId: string): Promise<unknown> {
    return this.request("GET", RESTAURANT_API, `/v2/order_details/purchase_tracking/${encodeURIComponent(purchaseId)}`, { auth: true });
  }

  /** 10. Tracking page data. Observed only for a terminal order ({purchase_context, banners}); active shape is [BUNDLE]. */
  orderTracking(purchaseId: string): Promise<unknown> {
    return this.request("GET", CONSUMER_API, `/order-xp/v1/pages/order-tracking/${encodeURIComponent(purchaseId)}`, { auth: true });
  }
}
