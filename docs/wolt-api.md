# Wolt consumer web API - reconnaissance notes

Recon date: 2026-11-16. Source: wolt.com web client (bundle version `1.16.158`). Second pass (logged-in Chrome session, same day) verified the authenticated endpoints; see the next section.

## Active-order tracking, search behaviour (pass 5, Nov 2026)

**Active order [OBSERVED LIVE, read-only, while a real scheduled order was in progress].**
- `GET consumer-api /order-xp/v1/pages/order-tracking/{PURCHASE_ID}` returned the same thin shape as for a finished order: `{multi_venue_ordering, multi_venue_ordering_disabled, purchase_context:{is_ncd, delivery_drop_off_id, venue_name, venue_id, purchase_status:"in_progress"}, banners:[]}`. No courier or ETA there.
- `GET restaurant-api /v2/order_details/purchase/{id}` (Bearer) for the active order: `status:"ready"` (list page said "In progress"), `delivery_eta:{$date}`, `latest_arrival_time:{$date}` (only in the tracking blob below), `eta_display_variant:"range_latest"`, `client_pre_estimate:"47-67"`, `driver_type:"car"`, `payment_time`, `automatic_rejection_time`, `withdrawal_start_time`, `item_change_log:[]`, `items[{count, end_amount, id, name, options, price, product_hierarchy_level_id, row_number, skip_on_refill, substitution_settings:{allowed_items, is_allowed}}]`, `venue_url` (`https://wolt.com/<lang>/<country>/<city>/venue/<slug>`), and the fee/total fields listed in section 10. The carrier-bag fee appears as an item named "Bag" that is not in the assortment.
- **`GET restaurant-api /v2/order_details/purchase_tracking/{id}`** (Bearer) is the live tracking blob: `{drivers:[{delivering_your_order:true, delivery_eta:{$date}, heading:<degrees>, location:[<lon>,<lat>], tracking_id, vehicle:"car"}], expires_in_seconds:5, order_details:{...same detail object plus latest_arrival_time, eta_display_variant}}`. `expires_in_seconds` is 5; a client should still poll far less often (the MCP server suggests 30 s). Coordinates are assumed `[lon, lat]` like the other GeoJSON in this API.
- Statuses seen in the orders list: "In progress", "Delivered", "Rejected"; in details: `ready` (courier on the way), `delivered`.

**In-venue search quality [OBSERVED].** `POST .../assortment/items/search` matches loosely and returns up to a few hundred items: "cat litter" also returns soft drinks and glitter glue; "John Frieda Dream Curls shampoo" ranked the conditioner above the shampoo; "liquid laundry detergent lavender" returned a single item and "beef for stew" none (the search is literal about multi-word queries). The cross-venue `/v1/pages/search` behaves similarly. Client-side re-ranking of the returned list (all of it, not the first few) plus shorter follow-up queries fixes most of this (see the MCP server's `resolve_list`).

**Throttling [OBSERVED, cause inferred].** After several back-to-back runs of ~100 searches each within a few minutes, a three-venue comparison took ~50 s instead of ~7 s and many lines came back empty: most likely rate limiting (the failing status codes were not captured). The MCP server now spaces requests (~8/s per process, at most 4 in flight), retries 429/5xx reads with 1-6 s backoff, and reports failed searches instead of silently treating them as "not found".

## Weighted items, delivery slots, purchase builder (pass 4, Nov 2026)

Sources: authenticated requests through the MCP server's own client against a test basket at `sklavenitis-ypsonas` (created and deleted again; the user's other baskets untouched), plus a re-read of the current wolt.com bundles (`app-*.js`, `80277-*`, `87091-*`, `2054-*`, `VenueContainerCheckout-*`). Nothing was purchased; no payment-service authorize/payment-plan call was made. Tags: **[OBSERVED LIVE]** = request sent and response seen; **[BUNDLE]** = read from code only.

**1. Sold-by-weight items.**
- Assortment `sell_by_weight_config.input_type` decides the mode [BUNDLE, app item mapper]: `"number_of_items"` -> `sellByType:"by_unit"` (pieces of about `grams_per_step` g, e.g. "Halloumi ~250 g"); `"grams"` -> `sellByType:"by_weight"` (a weight in steps of `grams_per_step`, e.g. Sklavenitis "Tomatoes", step 1000 g). Both have `priceType:"per_kilogram"`, `pricePerKilogram = price_per_kg`, `unitWeightInGrams = grams_per_step`. Weighted items have no options. For "grams" items `max_quantity_per_purchase` and `purchasable_balance` are grams (floored to the step), for "number_of_items" they are pieces.
- Line price [BUNDLE, module 708927]: `round(price_per_kg * grams / 1000)`, grams = `pieces * grams_per_step` (by_unit) or the chosen weight (by_weight).
- **Basket POST [OBSERVED LIVE, accepted]**: weighted line = `{id, count, name, price: <line price>, options: [], substitution_settings:{is_allowed:true}, weighted_item_info:{count, purchased_weight_in_grams, weighted_item_input_type}}` with `count` = pieces for "number_of_items" and `1` for "grams" (same in `weighted_item_info.count`). Accepted examples: tomatoes `count 1, 2000 g, "grams", price 776` (3.88/kg); halloumi `count 2, 500 g, "number_of_items", price 845` (16.90/kg).
- **Basket GET [OBSERVED LIVE]** returns `weighted_item_info:{count, purchased_weight_in_grams}` (no input type) and `options:null`; `price` is the line price.
- **Checkout `purchase_plan.menu_items` [BUNDLE builder 86262 + OBSERVED LIVE, priced 200]**: weighted line = `{id, count: 1, weighted:{count, purchased_weight_in_grams, weighted_item_input_type, price_per_kg, grams_per_step}, options:[], base_price: <price_per_kg>, end_amount: <line price>, category_id, category_ids, exclude_from_credits, exclude_from_discounts, exclude_from_discounts_min_basket, alcohol_permille, restrictions}`. The checkout response then adds a row **"Reserved for weight-based items"** (live: 3.24 on 16.21 of weighted goods, i.e. 20%) that is part of `payable_amount`/`end_amount`.
- `exclude_from_*` = negated `can_be_promoted.{credits, venue, basket}` of the assortment item [BUNDLE].

**2. Delivery time slots.**
- Offered slots come from the anonymous dynamic venue call (`delivery_configs[].tso_schedule`, see 5.4) and again in the checkout response `delivery_configs`.
- **Checkout plan [BUNDLE builder 86262 + OBSERVED LIVE]**: `delivery_config:{method, schedule:"time_slot", time_slot:{time_slot_start, time_slot_end}}` and top-level `time_slot_order:{time_slot_start, time_slot_end}` with the ISO strings exactly as offered (`"2026-11-17T09:30:00+02:00"`). Accepted live; the slot changed the price (delivery 2.39 instead of 3.19 for standard). `schedule` values in the builder: `standard | time_slot | time (preorder_time) | priority | delivery_within_time_range`.
- For a **closed** venue a checkout with `schedule:"standard"` still returned 200 with an enabled call-to-action (the web UI forces scheduling), so the client must enforce choosing a slot itself.
- **Purchase [BUNDLE builder Zi]**: `time_slot_order:{time_slot_start:{$date:<ms>}, time_slot_end:{$date:<ms>}, type:"REGULAR_TSO"}`; restaurant pre-orders use `preorder:true, preorder_time:{$date}`; multi-day venues `type:"DELIVERY_WITHIN_TIME_RANGE"`.

**3. Payment method in the checkout plan [BUNDLE builder 86262 + OBSERVED LIVE].** Once a method is selected the plan carries `payment_methods:[{id, type, title, number (masked), card_bin, card_scheme, budget_left}]` (undefined keys dropped; a wallet is just `{type:"revolutpay", title:"Revolut Pay"}`). The live tree's elements have `title` ("Card", "Revolut Pay", "Cash", ...), `is_selected`, `is_default`, and `method:{type, id?, masked_number, card_bin, scheme, expiry:{month,year}, is_tokenized, cvv_length, ...}`; on this account the preselected method was Revolut Pay (no `id`). `payment_breakdown.parts[].payment_method` is `{id:null, type:"revolutpay"}`. Other plan keys from the builder: `use_cash` (true for cash), `use_credits_and_tokens`, `use_loyalty_points_amount`, `use_promo_surcharge_ids`, `selected_offer_ids` / `pre_considered_discount_ids` (backend-driven offers) or `use_promo_discount_ids` (legacy).

**4. Purchase builder re-read [BUNDLE, `Zi` in app-*.js and the purchase-item builder module 443348].** See section 9 for the full field list. Resolved former guesses:
- `client_nonce` = a random UUID v4 kept per venue in localStorage `WOLT_ORDER_NONCE` (last 5 venues) and reused for every attempt at that venue until an order goes through: an idempotency key, not derived from the venue id.
- Items = full purchase items: `{id, configIndex, count | count:1 + weighted_item_info:{count, purchased_weight_in_grams, price_per_kg, weighted_item_input_type, grams_per_step}, deposit_price?, name:[{value,lang}], exclude_from_credits, exclude_from_discounts_min_basket, from_recommendation, alcohol_percentage (= the permille value), product_hierarchy_tags, vat_category_code, vat_percentage, vat_percentage_decimal, lowest_price?, baseprice (unit price or price per kg), end_amount, restrictions:[{age_limit,type}], options:[{type:"Choice"|"Multichoice"|"Bool", id, name:[{value,lang}], values:[{depositPrice?, count, name:[{value,lang}], price, id}]}], checksum, substitution_settings?:{is_allowed, comment}, original_price?}` (`category` and `exclude_from_discounts` are stripped before sending). Option free selections make the most expensive values free.
- `discounts/offers/surcharges` are copied unchanged from `purchase_validation`; live they are id strings such as `"venue_campaign:<id>"`.
- `menu_items_source:"consumer-assortment"`; `client_pre_estimate` = `"<min>-<max>"` of the standard estimate; `cash_to_expect` only when the user enters a cash amount; `use_self_service_cancellation` = the page's "order is cancellable" flag; `corporate_order_comment` is a required string in the request type.
- `purchase_validation.delivery_price` live = delivery + service + small-order fee of the **standard** schedule (718 both with and without a slot, while `payable_amount` dropped by 80 with the slot); the web client copies it unchanged.

**5. CDN caching of "no basket" [OBSERVED LIVE].** `GET /order-xp/v1/baskets/venue?venue_id=` answers 404 `null` through CloudFront, and that error response is cached for about 10 s (`x-cache: Error from cloudfront`, `Age: 7`): a GET shortly after creating the basket can still say "none" (seen at +6 s, while +0.4 s and +12 s returned the basket). A client that reads, merges and re-POSTs would then drop the earlier items. Mitigation: add a unique query parameter (`&_=<ms>`, accepted by the API) and keep the last written basket locally for a minute.

**6. Misc [OBSERVED LIVE].** Baskets page `timestamp_updated` is epoch seconds. `checkout_rows[].amount` is `{amount, formatted_amount, reason}`; for "Applied offers" `amount` is 0 while `formatted_amount` is "−€1.68", so display the formatted value.

## Corrections after live verification

Format: old (first-pass, bundle-derived) -> new (observed live). Apply these diffs; the body sections below were already edited to match.

1. **Bearer-only works** for a headless client. `fetch(..., {credentials:'omit', headers:{Authorization:'Bearer <ACCESS_TOKEN>'}})` returned 200 on `restaurant-api /v2/delivery/info`, `/v1/user/me`, `consumer-api /order-xp/v1/baskets/count`, `/order-xp/web/v1/pages/baskets`, `/order-xp/web/v1/pages/orders`, `restaurant-api /v2/order_details/*`, and `POST /order-xp/web/v2/pages/checkout`. Same calls with no auth -> 401; with cookies only (no Authorization header) -> 401. Old "UNVERIFIED, may need cookies" -> cookies are not needed and not sufficient.
2. **Access token lifetime = 30 minutes** (JWT `exp - iat` = 1800 s; old: "unobserved, ~1 hour"). `__wtoken` cookie has exactly two fields `accessToken`, `expirationTime` (old: optional `authProvider`; absent here). This account uses the **legacy wauth2 variant, not Pedregal**.
3. `__wtoken` / `__wrtoken` are **readable from page JS (not HttpOnly)**. `__wrtoken` value is a JSON-quoted string of 49 chars (including quotes). JWT claims: `aud, iss, jti, user, iat, exp, amr, sid` (a `user` claim, no `guest_user`).
4. **Saved addresses**: response is `{ "results": [ ... ] }` (old: bare list). Each item: `id` is a **plain 24-hex string** (old: `{"$oid": ...}`), `alias`, `is_verified`, `label_type` (`home|work|other`, old name `favourite_type`), `location{address, address_form_data{...}, city, country (ISO alpha3), postcode, location_type, google_place_coordinates{type:"Point",coordinates:[lon,lat]}, user_coordinates{type:"Point",coordinates:[lon,lat]}, override_google_place_coordinates, drone_info, robot_info}`, `phone_number`, `user_id`, `version`. There is no `delivery_comments`, `geocoded_coordinates`, `manual_override`, `street`, `city_slug` top-level fields.
5. **Checkout request**: `purchase_plan.delivery` is `{delivery_coordinates:{latitude,longitude}, delivery_info_id:"<ADDRESS_ID>"}` (old: only `delivery_coordinates`). `venue` is an **object** `{id, country, currency, self_delivery:false, preorder_config:null}` (old: string id). Added `delivery_config:{method:"homedelivery", schedule:"standard", time_slot:null}`, `selected_offer_ids:[]` (old: `use_promo_discount_ids`, `use_promo_surcharge_ids`), `payment_methods:[]` at first load. Web client sent `use_credits_and_tokens:true` (old example: false). Authenticated header set also includes `App-Locale`.
6. **Basket POST is an upsert** (same basket id returned for the same venue; full item list replaced). Old: "UNVERIFIED, delete then create". No delete needed to change contents.
7. **Basket item `price` is the line total** (unit * count incl. options; count 2 -> 600 where unit 300), not unit price. Option values in basket items carry `price` too: `values:[{id,count,price}]`. `substitution_settings` default is `{is_allowed:true}` (no `comment` key sent).
8. **`GET /order-xp/v1/baskets/venue?venue_id=` returns 404 with body `null` when no basket exists** (200 with the item list otherwise; response also has `customer_comment`, `product_line`, items with `substitution_settings{is_allowed,comment}`).
9. **UI removal of last item does NOT delete the server basket** (client only drops it locally; basket count stayed). Deleting requires `POST /order-xp/v1/baskets/bulk/delete {"ids":[...]}` -> `200`, body `null` (verified live; count decremented).
10. **Orders list response** is `{ "orders": [ ... up to 50 ], "next_page_token": "<opaque>" }` (old: `{expires_in_seconds, order_details[], group_orders[]}`; those two keys belong to `/v2/order_details/by_ids`, which returns `expires_in_seconds: 30`). The page request has no query params for the first page.
11. **Order tracking** `GET /order-xp/v1/pages/order-tracking/{PURCHASE_ID}` works with Bearer: for a terminal order it returned `{multi_venue_ordering, multi_venue_ordering_disabled, purchase_context{is_ncd, delivery_drop_off_id, venue_name, venue_id, purchase_status}, banners[]}`. The active-order shape was observed later (pass 5): the page stays thin, the courier is in `purchase_tracking`.
12. **Checkout payment methods**: `POST payment-service /v1/payment-methods/checkout` body also contains `user_xpay_has_supported_card`, `is_ftu`, `is_gift_order`, `items[{id, alcohol_permille, product_hierarchy_tags, vat_percentage, vat_percentage_decimal}]`, no query string; response is a UI tree (`root_element` list -> `group` -> `payment-method`/`button` elements). `GET restaurant-api /v3/user/me/payment_methods` takes **no query params** (cards at `results.cards[]`, `results.invoices`). Account default method observed was a wallet method (revolutpay), `is_default:true`; saved card was `is_selected:false`.
13. **Checkout response top-level keys** are listed in section 8 (old list was partial; no `skip_reason`, `offers.selectable` is empty here). `payable_amount` equals `purchase_validation.end_amount`.
14. **Not corrected / still unverified**: token refresh (not called, no refresh happened during the session), final purchase (section 9), active-order tracking, the magic-link login flow and the bundle re-check of the purchase builder (see "Items not completed" at the end of this section).

### Items not completed in the second pass
- **Magic-link login (`/me/magic_login`) bundle analysis: NOT DONE.** Chunks containing the string exist (`app-*.js`, `27578-*.js`, `runtime-*.js`), but the tool's output filter blocks JS snippets containing query-string-like text, and I did not try to bypass it. Status: bundle only / unknown. Nothing about the exchange endpoint, binding to the requesting browser, or whether the login email request needs hCaptcha was determined. Section 3.4 remains the only (bundle-derived) login info.
- **Purchase payload builder re-check (section 9): NOT DONE** for the same reason; section 9 remains "derived from bundle, not observed", with the checkout response now observed (so `checkout_id` = checkout response `id`, and `purchase_validation` keys are confirmed as listed in section 8).

## 0. How this was obtained, and confidence levels

The Chrome profile used for recon was **NOT logged in** to Wolt (only `__woltUidProspect`-style cookies; `GET /v1/user/me` returned 401). No login was attempted. Therefore:

| Tag | Meaning |
|---|---|
| **[OBSERVED]** | Request issued (from the page and/or curl) and the response seen. Anonymous only. |
| **[BUNDLE]** | Derived by reading the production JS bundles (all chunks of wolt.com). Not observed live. Paths and body shapes are reliable, response shapes for authenticated endpoints are only as typed in the bundle's io-ts decoders. |
| **[UNVERIFIED]** | Plausible but not confirmed anywhere. |

**Update (second pass):** a logged-in session was available; endpoints now tagged **[OBSERVED LIVE]** (authenticated) are: `/v2/delivery/info`, `/v1/user/me`, basket count/list/venue/create(upsert)/bulk-delete, `POST /order-xp/web/v2/pages/checkout`, `payment-service /v1/payment-methods/checkout`, `/v3/user/me/payment_methods`, `/v2/credits`, orders list, `order_details/by_ids` and `/purchase/{id}`, `order-tracking/{id}` (terminal order only). Still **[BUNDLE]**: token refresh, address create/update/delete, pricing-estimates, promo wallet, active-order tracking, unified tracker, cancel/tips. The final purchase request (section 9) is **derived from bundle, not observed** and was deliberately never called.

Placeholders used: `<ACCESS_TOKEN>`, `<REFRESH_TOKEN>`, `<LAT>`, `<LON>`, `<VENUE_ID>`, `<VENUE_SLUG>`, `<ITEM_ID>`, `<BASKET_ID>`, `<PURCHASE_ID>`, `<ADDRESS_ID>`, `<PAYMENT_METHOD_ID>`.

## 1. Hosts

| Host | Used for |
|---|---|
| `https://consumer-api.wolt.com` | Main API (discovery, search, venue, menu, baskets, checkout page, orders page). Gateway-style paths: `/v1/...`, `/order-xp/...`, `/consumer-api/...`, `/order-tracking/...` |
| `https://restaurant-api.wolt.com` | Legacy API: saved addresses (`/v2/delivery/info`), user (`/v1/user/me`), purchases (`/v2/purchases`), order details (`/v2/order_details/...`), payment methods list (`/v3/user/me/payment_methods`), credits. Many old paths return `410` (e.g. `/v3/venues/slug/...`). |
| `https://authentication.wolt.com` | Token endpoint (`/v1/wauth2/access_token`), logout, SMS/email login flows |
| `https://payment-service.wolt.com` | `/v1/payment-methods/checkout`, `/payment-plans/{id}/authorize`, `/v1/payment-methods/profile` |
| `https://consumer-api-experiment.wolt.com` | Same API behind AWS WAF (browser uses `AwsWafIntegration.fetch`); see section 11 |
| `https://unified-gateway.dashapi.com` | New "Pedregal" identity/order-tracking gateway (`/identity-user/v2/user`, `/identity/v1/oauth/*`); web order tracking v2 uses it |
| `https://imageproxy.wolt.com`, `https://wolt-menu-images-cdn.wolt.com` | Images |

## 2. Common headers

Defaults the web client sets on every axios client:

```
Platform: Web
ClientVersionNumber: 1.16.158
Client-Version: 1.16.158
App-Language: <locale, e.g. en>        # also "App-Locale" on checkout/orders pages
Accept: application/json
Authorization: Bearer <ACCESS_TOKEN>   # authenticated calls only
```

Additionally (set by a global effect, not on all calls): `App-Currency-Format` (base64 of a formatted number, cosmetic), `x-wolt-web-clientid` (visitor id = value of cookie `__woltUid*`), `w-wolt-session-id` (session id), `x-aws-waf-token` (only on WAF host).

**[OBSERVED] necessary headers for anonymous GETs: none.** Plain `curl` with no headers and no cookies returns 200 for all discovery/menu endpoints in section 5-7. `User-Agent` was not required. `App-Language` changes localization only. Sending `Platform`/`Client-Version` is harmless; recommended for parity.

## 3. Auth (most important)

### 3.1 Where tokens live **[OBSERVED LIVE]**
**Live: access token lifetime 30 min (JWT exp-iat=1800); legacy wauth2 variant (no `authProvider` field); cookies are readable from JS; `__wtoken` has only `accessToken` + `expirationTime`.** Cookies on `.wolt.com` (readable by page JS, i.e. not HttpOnly):

| Cookie | Format |
|---|---|
| `__wtoken` | JSON string: `{"accessToken":"<ACCESS_TOKEN>","expirationTime":<epoch ms>}` (extra optional field `authProvider: "pedregal"`) |
| `__wrtoken` | JSON string of the refresh token: `"<REFRESH_TOKEN>"` (UUID-like, `__wrtoken` is also matched against a UUID regex in dev mode) |
| (another cookie) | `{ token, userContext }` cache of decoded user; not needed |

Cookie TTL is 365 days (refresh token); the access token is a JWT (decoded client-side; contains a `user` or `guest_user` claim). Access token lifetime = `expires_in` from the refresh response (value not observed because no login; **[UNVERIFIED]** but conventionally ~1 hour). The client compares `expirationTime` to `Date.now()` and refreshes proactively / on 401.

Tokens are NOT in localStorage. Non-auth localStorage keys seen: `ss_*`, `avoinspector/*`.

### 3.2 Attaching **[OBSERVED LIVE: Bearer alone is sufficient, cookies alone are not]**
Tested from page context with `credentials:'omit'`: Bearer only -> 200; nothing -> 401; cookies only -> 401. Browser requests carry headers: `Accept, Platform, App-Language, ClientVersionNumber, Client-Version, App-Locale (checkout/orders), App-Currency-Format, x-wolt-web-clientid, w-wolt-session-id, authorization` (+ `Content-Type` on POST); the extras were not needed.
`Authorization: Bearer <ACCESS_TOKEN>` header on requests to consumer-api / restaurant-api / payment-service. The clients also use `withCredentials: true`, but the Bearer header is what authenticates (the discovery code explicitly builds `Authorization: Bearer ${accessToken}`). Unauthenticated calls to authenticated endpoints give 401, e.g.:
- consumer-api `/order-xp/*`: `401 {"message":"Invalid or expired access token"}` **[OBSERVED]**
- `/v1/user/me`: `401 {"msg":"...session expired...","error_code":304,...}` **[OBSERVED]**

### 3.3 Refresh **[BUNDLE + one OBSERVED negative probe; no refresh happened during the live session and it was deliberately not called]**
```
POST https://authentication.wolt.com/v1/wauth2/access_token
Content-Type: application/x-www-form-urlencoded
(no Authorization needed)

grant_type=refresh_token&refresh_token=<REFRESH_TOKEN>
```
Response 200 (decoder in bundle): 
```json
{ "access_token": "<ACCESS_TOKEN>", "refresh_token": "<REFRESH_TOKEN>", "expires_in": <seconds> }
```
The refresh token is **rotated** on each refresh (new `refresh_token` returned; the client saves both). A headless client must persist the new refresh token every time.
Probe with a bogus token **[OBSERVED]**: `401 {"error_code":126,"msg":"invalid credentials"}`. 401/404 are treated as "session dead".
Optional header `h-captcha-response` is sent on first-time (non-refresh) token grants.

Pedregal variant: if the stored `__wtoken` has `authProvider:"pedregal"`, refresh instead goes to `POST https://unified-gateway.dashapi.com/identity/v1/oauth/token` (form: `grant_type=refresh_token&refresh_token=...&client_id=<PEDREGAL_AUTH_SDK_CLIENT_ID>`) with header `Pedregal-Brand: wolt` **[BUNDLE]**. The client id is in the page's `<script id="woltEnv">` JSON (`PEDREGAL_AUTH_SDK_CLIENT_ID`). Which variant a given account uses must be determined by inspecting `__wtoken` of a real session.

Logout: `POST https://authentication.wolt.com/v1/wauth2/logout` body `{"refresh_tokens":["<REFRESH_TOKEN>"]}` with Bearer token.

### 3.4 Login flows (do not automate blindly) **[BUNDLE]**
Endpoints exist for SMS (`/v2/wauth2/consumer-sms/start-phone-number-authentication`, `/v1/wauth2/consumer-sms/validate-number`, `/v1/wauth2/consumer-sms-email-verification*`), email (`/v3/users/email_login`, `/v1/users/start_email_verification`), `/v1/auth/init`, `/v1/auth/complete`, plus `/v1/captcha/site_key*` (hCaptcha) and `/v1/access_confirmation/*`. Interactive login involves a CAPTCHA and OTP: the MCP server should NOT implement login; instead import `__wrtoken` (refresh token) from a logged-in browser once and keep it refreshed.

### 3.5 Magic-link login (bundle only)
**[BUNDLE, static read of the deployed JS, Nov 2026. Nothing was called: no login email requested, no exchange, no refresh.]** Chunks (all on `wolt-com-static-assets.wolt.com`, hashes change per deploy): route table in `app-*.js` and `27578-*.js`; landing page in the lazy chunk `client-js-modules-auth-components-MagicLoginLanding-<hash>.chunk.js` (chunk id 79885, found through the `runtime-*.js` name map); token POST in `27578-*.js` (module 292986); email request in `js-modules-v2-authModal-containers-AuthModalContainer-AuthModalContainer-<hash>.chunk.js`.

**(a) Exchange.** The emailed link is `/me/magic_login?email=..&email_hash=..&token=..&attribution=..&ref=..` (optional extras: `new_user`, `user_flow`, `phone_number_verification_required`). The landing component reads `email` (display only), `new_user`, `token`, `user_flow`, `ref`, `attribution`, `phone_number_verification_required`. **`email_hash` is never read by the SPA** (the string occurs in no chunk). It calls the generic auth-SDK login with the `token` value only:
- Landing chunk (~1.2 KB): `login({grantType:"email_login",audience:o._K.WOLT_AUTH_AUDIENCE??"wolt-com",token:e})`, wrapped so that `capabilities:"access_confirmation"` is added (app-*.js ~501.9 KB: `t({...e,capabilities:"access_confirmation"})`).
- `27578-*.js` ~59.0 KB: `callAccessTokenApi(e){let a=new URLSearchParams(Object.fromEntries(Object.entries(e).map(([e,a])=>[snakeCase(e),a])));...g.NG.post("/v1/wauth2/access_token",a)`. `g.NG` is an axios instance with `baseURL=WOLT_AUTH_ENDPOINT` (`https://authentication.wolt.com` in the page's `woltEnv` JSON), no `withCredentials`, default headers `Platform: Web`, `App-Language`, `ClientVersionNumber`, `Client-Version` (static strings, `1.16.158` in this bundle).
- So: `POST https://authentication.wolt.com/v1/wauth2/access_token`, `Content-Type: application/x-www-form-urlencoded`, body `grant_type=email_login&audience=wolt-com&token=<TOKEN>&capabilities=access_confirmation`. Same endpoint and encoding as the refresh in 3.3; only the grant differs. Use the `token` query value as the URL parser decodes it.
- Response (wolt-auth lib, chunk 56678: `y=({access_token,refresh_token,expires_in})=>...`): `{access_token, refresh_token, expires_in}`, identical to refresh. The web client then fetches user info from `unified-gateway.dashapi.com` with the new access token; a headless client does not need that.
- Errors: HTTP 401 and 404 are treated as "wrong credentials" (returned as an error object); other >=400 are service failures. Body shapes the app recognises (`error_code`, `msg`): `{error_code:126,msg:"invalid credentials"}`, `{error_code:404}`, `{error_code:1}` (internal), and **`{error_code:130, access_confirmation_token, access_confirmation_context:{user_first_name, show_option_to_create_new_account, phone_verification_token}}`**. 130 means the API wants a second factor ("access confirmation": `POST /v1/access_confirmation/{email|phone_number}` with `Authorization: Bearer <access_confirmation_token>`, then a login with `grant_type=access_confirmation_token&access_confirmation_token=..`); the web UI switches to a verification screen. Whether a given account/login triggers 130 is server-side and unknown. 429 shows a rate-limit message. For `new_user=true` links the landing page does not exchange but routes into signup (`user_creation_token` flow); a headless client should handle existing users only.
- No hCaptcha header and no cookie is attached to this call by the Wolt override (the SDK's own fetch variant adds `h-captcha-response` only if a `hCaptcha` field is passed, which this code path never does). Server-side enforcement is not visible from the bundle.

**(b) Binding.** Nothing client-side ties redemption to the requesting browser:
- The only requesting-browser state involved is `localStorage["hasActiveMagicLink"]` (boolean, set by the auth modal after sending the email). On the landing page it only picks the UX: flag present => the exchange runs automatically; absent => a "Confirm" button is shown and clicking it runs the same exchange. It is removed afterwards and is not sent to the server.
- No PKCE verifier, `state`, device id or cookie is added to the grant (body is exactly grant_type/audience/token/capabilities, no credentials). A different client can therefore build the same request. Server-side checks (single use, expiry, IP/device risk, access confirmation 130) cannot be seen; expect the token to be single-use and short-lived.
- `attribution` is analytics, not a credential: `[_ga, wolt-uid, telemetry-device-id, continuityVisitorId].map(encodeURIComponent).join(":")` built from the requesting browser's cookies (app-*.js ~822.7 KB). On the landing page, when analytics consent is given, it writes the `_ga`, `wolt-uid` and `telemetry-device-id` cookies so the visitor identity carries across browsers. `ref` is the post-login redirect (`ref ?? stored order-time ref ?? /<lang>/discovery`, applied with `history.replace`). A route-masking helper (27578 module 142022) hides `token` and `ref` from analytics URLs. A headless client can ignore both.

**(c) Requesting the email.** `POST https://authentication.wolt.com/v3/users/email_login` (axios instance `S.f8` = auth endpoint, `withCredentials`), JSON `{attribution, email, user_flow, audience:"wolt-com", ref}` (`user_flow` is `"courier_signup"` or absent), header **`h-captcha-response: <hCaptcha token>`** (AuthModal chunk ~8.5 KB: `j=async({attribution,email,recaptchaResult,ref,userFlow})=>...post("/v3/users/email_login",{attribution:e,email:t,user_flow:n,audience:..,ref:i},{headers:{"h-captcha-response":o}})`). Response `{account_found?: boolean}`. The token comes from `runRecaptcha()`, an **invisible hCaptcha** (`hcaptcha.render(..,{size:"invisible",sitekey:PUBLIC_HCAPTCHA_SITE_KEY})`, app-*.js ~630.5 KB; the key is in `woltEnv`). Only on localhost does the code send an empty value, so the check is server-side; the bundle cannot show whether an empty/invalid token is rejected, but a headless client cannot produce a valid one without solving hCaptcha. Conclusion: **the user must request the email on wolt.com**; only redemption can be headless.

**Plan for the MCP server (not implemented, not tested live):** accept the pasted link, parse with `URL`, take `token` only, POST the form above, persist `access_token`/`refresh_token`/`expires_in` like the refresh path. Treat 401/404 and `error_code` 126/404 as "link invalid or already used", 130 as "extra verification needed: log in on wolt.com and import `__wrtoken` instead", 429 as retry later. Keep the `__wrtoken` import (3.3) as fallback. Never log the link or token.

**Confidence:** endpoint/body/encoding/response: high (read directly, same endpoint and response mapping as the live-verified refresh). Client-side non-binding: high. Server-side binding/expiry/captcha enforcement: unknown. The Pedregal provider only changes refresh, not this grant.

## 4. Delivery location / addresses

- Anonymous location is just query params `lat` and `lon` (decimal degrees, WGS84) on discovery/search/venue-dynamic calls. Coordinates in response GeoJSON are `[lon, lat]`; in `purchase_plan` they are `{latitude, longitude}`.
- Saved addresses **[OBSERVED LIVE]**: `GET https://restaurant-api.wolt.com/v2/delivery/info` (Bearer). Returns `{"results":[{id:"<ADDRESS_ID>" (24-hex string), alias, is_verified, label_type: home|work|other, location:{address, address_form_data:{additional_instructions, apartment, entrance, floor, ...}, city, country:"CYP", postcode, location_type, google_place_coordinates:{type:"Point",coordinates:[lon,lat]}, user_coordinates:{type:"Point",coordinates:[lon,lat]}, override_google_place_coordinates, drone_info, robot_info}, phone_number, user_id, version}]}`. Account had 5 addresses, countries can differ. Anonymous -> `401`. The browser also stores the active location in cookie `activeLocation` (JSON `[lon,lat]`).
- Create/update: `POST /v2/delivery/info` (update adds `previous_version`), delete: `DELETE /v2/delivery/info/{id}`. Not exercised (do not change addresses).
- **Checkout [OBSERVED LIVE]** passes the address as `purchase_plan.delivery = {delivery_coordinates:{latitude,longitude}, delivery_info_id:"<ADDRESS_ID>"}` (coordinates = the address's `user_coordinates`). Basket list takes `lat`/`lon` query params. The final order uses the address by `{ "delivery_info": { "id": {"$oid": "<ADDRESS_ID>"}, "use_last_100m_address_picker": true } }` (section 9, **[BUNDLE]**).
- Geocoding helpers: `POST/GET /v1/google/geocode/json`, `/v2/google/places/autocomplete/json`, `/v1/geo_ip`, `/v1/geo_ip_approximate`, `/v1/cities`, `/v1/cities/{slug}/districts` **[BUNDLE]**.

## 5. Discovery & search

### 5.1 Venue list for a location **[OBSERVED, anonymous, no headers]**
```
GET https://consumer-api.wolt.com/v1/pages/restaurants?lat=<LAT>&lon=<LON>
```
Also `GET /v1/pages/venue-list/restaurants?lat&lon` (identical size). Other tab pages: `/v1/pages/retail`, `/v1/pages/front` (tab names from the bundle). Response is very large (~1.9 MB for one city, ~880 venues).
Shape (trimmed):
```json
{
  "city": "nicosia",
  "city_data": {"country_code_alpha3":"CYP","location":{"coordinates":[lon,lat]},"name":"...","slug":"..."},
  "created": {"$date": 0},
  "expires_in_seconds": 900,
  "filtering": {"filters":[{"id":"primary","name":"","type":"multi-select","values":[{"id":"cafe","name":"Cafe"}]}]},
  "sorting": {...},
  "sections": [
    {"name":"category-list", "template":"banner-small", "items":[ ... ]},
    {"name":"restaurants-delivering-venues", "template":"venue-vertical-list", "items":[
      {
        "template":"venue-large",
        "title":"<venue name>",
        "track_id":"venue-<slug>",
        "link":{"type":"venue-id","target":"<VENUE_ID>","selected_delivery_method":"homedelivery","view_name":"venue"},
        "filtering":{"filters":[{"id":"primary","values":["street_food"]}]},
        "sorting":{"sortables":[{"id":"delivery-price","value":0}]},
        "venue":{
          "id":"<VENUE_ID>","slug":"<VENUE_SLUG>","name":"...","address":"...","city":"","country":"CYP","currency":"EUR",
          "online":true,"delivers":true,
          "estimate":15,"estimate_range":"10-20","estimate_box":{...},
          "price_range":1,"rating":{...},"short_description":"...","tags":[...],"categories":[...],
          "product_line":"restaurant","location":[lon,lat],"promotions":[...],"badges":[...]
        }
      }
    ]}
  ]
}
```
Notes: `delivers` = venue delivers to the given point; `online` = open/accepting. Delivery fee is not in this payload except via `sorting.sortables delivery-price` (minor units); use 5.4 for exact fee. Venue id is a 24-hex Mongo-style string; slug is used for most menu calls. Deprecated variants return `410` (`/v1/pages/search` GET, `restaurant-api /v3/venues/...`).

**Stores and open status [OBSERVED, third pass]:** `/v1/pages/restaurants` contains only `product_line:"restaurant"` venues. Stores are on **`GET /v1/pages/retail?lat&lon`** (same envelope, section `retail-delivering-venues`; Limassol: 556 venues with `product_line` grocery 134, pharmacy, florist, general_merchandise, electronics, pet_supply, alcohol, health_and_beauty, toys_games_and_kids, home_and_diy). For a venue that is merely **closed now**, both `online` and `delivers` are `false`; the page item then has `overlay:"Closed"` and `overlay_v2:{icon:"clock", primary_text:"Schedule order", secondary_text:"Opens tomorrow 5:15 PM", telemetry_status:"scheduled_order__tomorrow", variant:"footer"}` and `venue.estimate_box.template:"closed"`. So `delivers:false` cannot be read as "outside the delivery area" for closed venues.

### 5.2 Search **[OBSERVED, anonymous]**
```
POST https://consumer-api.wolt.com/v1/pages/search
Content-Type: application/json
App-Language: en
{ "q": "burger", "target": "venues" | "items", "lat": <LAT>, "lon": <LON> }
```
(GET returns `410 error_code 430 "update the app"`; POST is required.) Optional body fields: `sorting_and_filtering_v2: {sections:[...]}` (or `sorting_and_filtering_v3`), `search_state` (opaque string echoed from a prior response).
Response: same page envelope as 5.1: `{ "name":"search","search_id","search_state","sections":[{"name":"venues"|"items","template":"search-result-list","title":"...","items":[...]}], "sorting_and_filtering_v2":{...} }`.
- `target:"venues"` -> items have `template:"venue"` with the same `venue` object as 5.1.
- `target:"items"` -> items have `template:"search-menu-item"`, `title` (item name), `link` (venue/item target) and `menu_item` object (id, name, price in minor units, image, venue reference).
The browser sends `q` trimmed to max 50 chars.

### 5.3 Search within a venue **[OBSERVED]**
```
POST https://consumer-api.wolt.com/consumer-api/consumer-assortment/v1/venues/slug/<VENUE_SLUG>/assortment/items/search?language=en
{ "q": "cola" }
```
Returns `{selected_language, categories:[{id,item_ids}], items:[<same item objects as assortment>]}`.

### 5.4 Venue details **[OBSERVED]**
Static (cacheable, no location):
```
GET https://consumer-api.wolt.com/order-xp/web/v1/pages/venue/slug/<VENUE_SLUG>/static
```
-> `{ "venue": {id, name, slug, description, rating{score,volume}, address, city, country, currency, timezone, phone, delivery_methods:["homedelivery","takeaway","eatin"], active_menu, delivery_geo_range{type:"Polygon",coordinates}, opening_times_schedule[], delivery_times_schedule[], product_line, merchant{...}, info{venue_info_order_minimum, venue_info_base_delivery_price} ...}, "venue_raw": {..., allowed_payment_methods:["card",...], opening_times, food_tags, ...} }`

Dynamic (location-dependent: open status, fees, estimates):
```
GET https://consumer-api.wolt.com/order-xp/web/v1/venue/slug/<VENUE_SLUG>/dynamic/?lat=<LAT>&lon=<LON>
```
(lat/lon optional; returns 200 without them.) Trimmed:
```json
{
  "venue": {
    "id":"<VENUE_ID>", "online": true,
    "open_status": {"value":"Open until 01:00","is_open":true,"next_open":"<iso>","next_close":"<iso>"},
    "delivery_open_status": {...same...},
    "delivery_configs": [{"method":"homedelivery","schedule":"standard","label":"Standard","estimate":{"label":"15-25 min","min":15,"mean":20,"max":25},"price":null}],
    "banners": [...], "offer_assistant": {...}
  },
  "venue_raw": {
    "alive": true,
    "preestimate_total": {"min":15,"max":25,"mean":20},
    "delivery_specs": {
      "delivery_enabled": true,
      "order_minimum_no_surcharge": 600,        // minor units: minimum basket without small-order fee
      "order_minimum_possible": 0,
      "original_delivery_price": 125,           // base delivery fee, minor units
      "delivery_pricing": {"base_price":125,"price_ranges":[...],"distance_ranges":[...]},
      "geo_range": {...}
    },
    "discounts": [...], "surcharges": [...], "currency":"EUR", "timezone":"Europe/Athens"
  },
  "is_venue_favourite": false,
  "order_minimum": 600
}
```
The exact fee for a given basket/address comes from the checkout page response (section 8), not from here.

Other: `GET /consumer-api/venue-content-api/v3/web/venue-content/slug/<VENUE_SLUG>` **[OBSERVED]** (collections/navigation); `GET .../slug/<slug>/page/<n>`, `.../collections/<id>` **[BUNDLE]**.

**Scheduled delivery slots [OBSERVED, anonymous]:** the dynamic venue call (5.4) already includes them: `venue.delivery_configs[]` entries with `schedule:"time_slot"` (label "Schedule") carry `tso_schedule:[{day:"Today"|"Tomorrow"|"Wed 18/11", day_short, time_slots:[{time_slot_start, time_slot_end (ISO with offset), time_slot_formatted:"09:30–10:30", discount}]}]` (e.g. `sklavenitis-ypsonas`, hourly slots for the next days). Restaurants with pre-ordering instead expose `venue_raw.preorder_specs {preorder_only, time_step, homedelivery_spec:{earliest_timedelta, latest_timedelta, preorder_times:{monday:[...],...}}, takeaway_spec}`. Placing a scheduled order uses `time_slot_order` / `preorder_time` in the purchase (section 9), not implemented.

## 6. Menu **[OBSERVED, anonymous]**

```
GET https://consumer-api.wolt.com/consumer-api/consumer-assortment/v1/venues/slug/<VENUE_SLUG>/assortment?language=en
```
One call returns the whole menu (~750 KB for a large chain). Related: `/assortment/categories/slug/<cat-slug>`, `/assortment/items?...`, `/assortment/items/discount` **[BUNDLE]**.
```json
{
  "assortment_id": "...", "loading_strategy": "full",
  "primary_language":"en","selected_language":"en","available_languages":[{"language":"el","autotranslated":true}],
  "categories": [ {"id":"...","name":"...","slug":"...","description":"","images":[{"url","blurhash"}],"subcategories":[],"item_ids":["<ITEM_ID>", ...]} ],
  "items": [ {
      "id":"<ITEM_ID>","name":"...","description":"...",
      "price": 160,                    // MINOR UNITS (160 = 1.60 in venue currency)
      "original_price": null, "net_price": null, "unit_info": null,
      "images":[{"url","blurhash"}],
      "disabled_info": null,           // non-null when unavailable
      "available_times":[{"days":[1..7],"start_time":<ms since midnight>,"end_time":<ms>}],
      "allowed_delivery_methods":["homedelivery","takeaway","eatin"],
      "alcohol_permille":0, "restrictions":[], "dietary_preferences":[], "deposit":null,
      "min_quantity_per_purchase":null,"max_quantity_per_purchase":null,
      "sell_by_weight_config":null, "checksum":"...",
      "options": [ {"id":"<ITEM_OPTION_REF_ID>","option_id":"<OPTION_ID>","name":"...",
                    "prerequisite_values":[],
                    "multi_choice_config":{"total_range":{"min":1,"max":1},"max_single_selections":1,"free_selections":0}} ]
  } ],
  "options": [ {"id":"<OPTION_ID>","name":"...","type":"choice"|"multi_choice","default_value":"<VALUE_ID>",
                "values":[{"id":"<VALUE_ID>","name":"...","price":30,"deposit":null,
                           "multi_choice_config":{"total_range":{"min":0,"max":1}}}]} ],
  "variant_groups": []
}
```
Key points:
- Currency: venue `currency` (ISO, e.g. `EUR`); all prices are integers in **minor units**.
- Item `options[]` is a list of references: `option_id` -> entry in top-level `options[]` (join by `options[].id == item.options[].option_id`). Constraints: `multi_choice_config.total_range.{min,max}` (min>=1 means required); per-value `max` limits repeat count; `prerequisite_values` lists value ids that must be selected first (conditional option groups).
- `items` appear in several categories via `item_ids`. Category order = array order. Language: `?language=` optional (default primary language).

### Option selection encoding in a basket/purchase **[OBSERVED LIVE on wolt.com]**
```json
"options": [ { "id": "<ITEM_OPTION_REF_ID>", "values": [ { "id": "<VALUE_ID>", "count": 1 } ] } ]
```
`id` = the item-level reference id (`item.options[].id`), not `option_id`; basket GET returns the same id. Values carry a `count` (quantity of that choice). Checkout `purchase_plan.menu_items[].options` uses the same shape; values also carry the value `price` in baskets and checkout plans [OBSERVED LIVE]. The final `/v2/purchases` uses the full purchase-item form with `values:[{count, name:[{value,lang}], price, id}]` (see pass 4 at the top); the `{<VALUE_ID>: <count>}` map exists only in a pre-purchase consent call.

### 6.1 Lazily loaded ("partial") assortments - grocery/retail **[OBSERVED, anonymous, Nov 2026; Limassol stores]**
Large stores (e.g. `wolt-market-limassol-west1`, `plus-discount-shop-misiaouli`) answer the section-6 assortment call with `"loading_strategy":"partial"`, `items:[]`, and a category tree whose categories carry `subcategories[]` and empty `item_ids`. Products must be fetched separately (endpoints found in the web bundle, chunk with `assortment/categories/slug`):
- **Category page**: `GET /consumer-api/consumer-assortment/v1/venues/slug/<VENUE_SLUG>/assortment/categories/slug/<CATEGORY_SLUG>?language=en[&page_token=<metadata.next_page_token>][&scheduled_order_time=..]` -> `{category:{id,name,slug,...}, categories:[{id,item_ids}...], items:[<assortment item>...], options, variant_groups, metadata:{next_page_token, page}}`. Works for **leaf (sub)categories**; a top-level category that has subcategories returns `items:[]`. `categories[0]` (id == `category.id`) lists all item ids of the category, but `items` contains **only currently available products** (e.g. fabric softeners: 30 ids listed, 1 item returned; those 29 are also absent from search), so a short page means "out of stock", not an error. The second `categories[]` entry is another grouping of the same ids. Pagination was always `next_page_token:null` in the categories probed.
- **Items by id**: `POST .../assortment/items?language=en` body `{"item_ids":[...]}` -> `{selected_language, categories, items, options, variant_groups}`; again only available items.
- **In-venue search** (5.3) returns full item objects and `categories[{id,item_ids}]`, relevance-ordered; it is fairly broad (`q=eggs` -> 320-430 items at Wolt Market, the first ones are the real matches). Also returns `search_id, search_state, sorting_and_filtering, sponsored_content, debug_info`.
- Item price fields (all assortment-shaped responses): `price` (minor units), `unit_info` (pack text: `"12 pcs"`, `"500 g"`, `"2 l"`), `unit_price:{price, unit: kilogram|litre|piece, base:1}` (comparison price per unit), `sell_by_weight_config` (null or `{grams_per_step, input_type:"number_of_items", price_per_kg, net_price_per_kg}`), `min/max_quantity_per_purchase`, `purchasable_balance`, `barcode_gtin`. **For sold-by-weight items `price` equals `price_per_kg`**, i.e. it is per kg, and one step (`grams_per_step`, e.g. 250 g of halloumi at `price`=1980) costs about `price_per_kg * grams_per_step / 1000`. Some stores additionally write unit-price text in `description`.
- Cross-venue item search (5.2, `target:"items"`) carries the equivalent fields in `link.menu_item_details`: `unit_price` (minor), `unit_price_type` (`per-kg|per-l|per-piece`), `unit_size` + `unit_size_type` (`number-of-pieces|weight-in-grams|volume-in-milliliters`), `is_sold_by_weight`, `venue_slug`.

## 7. Basket (server-side baskets, `order-xp`) **[OBSERVED LIVE, except where marked]**

One basket per venue per user. All Bearer-auth; anonymous -> `401`. Headers: `App-Language`. Live-verified: count, list, get-by-venue, POST create/replace (upsert), bulk delete. The user may already have other baskets (7 here); never touch those. The web UI sent exactly this on "add to order": `POST /order-xp/v1/baskets` body `{"items":[{"id":"<ITEM_ID>","count":1,"name":"<name>","price":<LINE TOTAL minor units>,"options":[{"id":"<OPTION_ID>","values":[{"id":"<VALUE_ID>","count":1,"price":<value price>}]}],"substitution_settings":{"is_allowed":true}}],"venue_id":"<VENUE_ID>","currency":"EUR"}` -> `200 {"id":"<BASKET_ID>","venue_id":"<VENUE_ID>"}`. Changing quantity to 2 re-POSTed the full list with `count:2, price:<2x>` and returned the **same** `<BASKET_ID>` (upsert). The UI also re-POSTs the basket when the checkout page opens. Removing the last item in the UI only cleared local state; the server basket remained until `bulk/delete` (200, body `null`).

| Action | Request |
|---|---|
| Basket count | `GET /order-xp/v1/baskets/count` -> `{count}` |
| List baskets (all venues, paged) | `GET /order-xp/web/v1/pages/baskets?lat=<LAT>&lon=<LON>[&start_after_time=<n>]` -> `{start_after_time, baskets:[{id, user_id, total (formatted string), venue:{id,name,slug,country,city_slug,language,product_line,image,open_status,delivery_status,available}, items:[{id,name,image,is_available,count,options,price,substitution_settings,weighted_item_info}], timestamp_updated, expiry_notice, item_availability_notice, add_items_call_to_action, basket_call_to_action:{link: SCHEDULE_PICKUP|SCHEDULE_ORDER|GO_TO_CHECKOUT|START_NEW_BASKET}, telemetry:{venue_estimates,basket_total}}]}` |
| Get basket for a venue | `GET /order-xp/v1/baskets/venue?venue_id=<VENUE_ID>` -> `{id, items:[{id,name,count,options,price,substitution_settings,weighted_item_info}]}` |
| Create / replace basket contents | `POST /order-xp/v1/baskets` body `{ "venue_id":"<VENUE_ID>", "currency":"EUR", "items":[ItemLine...] }` -> `{ "id":"<BASKET_ID>", "venue_id":"<VENUE_ID>" }` |
| Delete basket(s) | `POST /order-xp/v1/baskets/bulk/delete` body `{ "ids":["<BASKET_ID>", ...] }` -> `null` |
| Pricing estimate for a would-be basket | `POST /order-xp/web/v1/pages/venue/pricing-estimates` body `{purchase_plan:{...}}` (same plan shape as section 8) |

`ItemLine`:
```json
{ "id":"<ITEM_ID>", "count":2, "name":"<item name>", "price":<unit price minor units incl. selected options>,
  "options":[{"id":"<OPTION_ID>","values":[{"id":"<VALUE_ID>","count":1}]}],
  "substitution_settings": null | {"is_allowed":true,"comment":"..."},
  "weighted_item_info": null | {"count":1,"purchased_weight_in_grams":500} }
```
There is no per-item add/update/remove endpoint in the web client: the web app keeps the cart client-side and **POSTs the full item list** to `/order-xp/v1/baskets` whenever it changes. **Verified: POST is an upsert** (same `<BASKET_ID>` for the same venue). So "add item" = GET `/baskets/venue?venue_id=` (404 + body `null` when none), merge, POST full list; "remove item" = POST list without it; clear = `bulk/delete` (the UI does not do this itself when emptying). `price` per line = line total incl. options. Basket expires (`expiry_notice`).

## 8. Checkout page **[OBSERVED LIVE]**

Observed plan sent by the web client (delivery, 2x a simple item with one option): top-level `purchase_plan` with keys `courier_tip:0`, `delivery:{delivery_coordinates:{longitude,latitude}, delivery_info_id:"<ADDRESS_ID>"}`, `delivery_method:"homedelivery"`, `delivery_config:{method:"homedelivery",schedule:"standard",time_slot:null}`, `payment_methods:[]`, `menu_items:[{id,count,options:[{id,values:[{id,price,count}]}],base_price,end_amount,category_id,category_ids[],exclude_from_credits,exclude_from_discounts,exclude_from_discounts_min_basket,alcohol_permille,restrictions[]}]`, `selected_offer_ids:[]`, `use_cash:false`, `use_credits_and_tokens:true`, `use_loyalty_points_amount:0`, `venue:{id,country:"CYP",currency:"EUR",self_delivery:false,preorder_config:null}`. `base_price` = unit price, `end_amount` = line total. Replaying the same body from my own fetch with Bearer only returned 200 (pricing call is idempotent/safe; it does not create an order).

Observed response (~12 KB) top-level keys: `id` (the checkout id), `payable_amount`, `checkout_rows[]` (templates `fees_explanation_row`, `amount_row` x3 {label, amount, original_amount, description, discount, display_as_free,...}, `price_total_amount_row`, `wolt_plus_text_banner`), `purchase_validation`, `purchasing_disabled` (null when OK), `call_to_action {value, enabled, link:"GO_TO_CHECKOUT", variant}`, `delivery_configs[]` (observed `homedelivery/standard` and `takeaway/standard`, each `{label, method, schedule, estimate{label,min,mean,max}, price, tso_schedule, ...}`), `tip_config {allow_custom_tip, min_amount, max_amount, tip_amounts[3], tip_options[4]{amount, amount_label, percentage, is_popular}}`, `offers {selectable[], applied[], split_payments_credits_disclaimer_text}`, `payment_breakdown {total, unallocated, parts[]}`, `payment_method_banner`, `stackable_credits {total, breakdown}`, `telemetry {delivery_price, service_fee, small_order_fee, delivery_price_before_user_promotions, service_fee_before_user_promotions, is_free_wolt_plus_delivery}`, `is_age_verification_required`, `toast`, `toasts[]`, `wolt_plus`, `wolt_loyalty_program`, `gifting_config`, `autonomous_delivery`, `b2b_details`, `mosaic_checkout_rows_page`, `use_backend_pricing_for_shadowing_only`, `is_drone_delivery_supported`, `is_robot_delivery_supported`. Example math: items 600 + delivery 185 + service fee 50 = `payable_amount` 835 (minor units); `purchase_validation = {end_amount:835, delivery_price:235 (delivery+service fee combined), credits_amount:null, use_token:null, bag_fee:null, end_amount_rounding:null, wolt_loyalty_currency_amount_converted:null, discounts[], surcharges[], priority_delivery_fee:null, time_slot_order_discount:null, offers[]}`. Note: `delivery_price` in `purchase_validation` already includes the service fee here. A basket below the venue minimum (EUR 6.00) still returned 200 with an enabled CTA; minimum enforcement likely happens on the purchase.

```
POST https://consumer-api.wolt.com/order-xp/web/v2/pages/checkout
Authorization: Bearer <ACCESS_TOKEN>   (Bearer-only verified; 200)
App-Language: en
App-Locale: en
Content-Type: application/json

{ "purchase_plan": {
    "venue": "<VENUE_ID>",
    "delivery_method": "homedelivery" | "takeaway" | "eatin",
    "menu_items": [ MenuItemLine ... ],
    "delivery": { "delivery_coordinates": { "latitude": <LAT>, "longitude": <LON> } },   // omit for pickup
    "courier_tip": 0,                          // minor units
    "use_promo_discount_ids": [ "<discount id>", ... ],
    "use_promo_surcharge_ids": [],
    "payment_methods": [ ... ],                // selected/available payment method descriptors (shape not fully derived)
    "use_cash": false,
    "use_credits_and_tokens": false,
    "use_loyalty_points_amount": 0,
    "is_priority_delivery": false,
    "preorder_time": null,                     // scheduled delivery
    "parent_purchase_id": null,
    "group_order_info": { ... }                // only for group orders
} }
```
`MenuItemLine`:
```json
{ "id":"<ITEM_ID>", "venue_id":"<VENUE_ID>", "count":1, "options":[{"id":"<OPTION_ID>","values":[{"id":"<VALUE_ID>","count":1}]}],
  "base_price":<minor units>, "end_amount":<minor units>, "category_id":"<cat id>", "category_ids":["..."],
  "alcohol_permille":0, "age_limit":null, "restrictions":[{"age_limit":18,"type":"..."}],
  "exclude_from_credits":false, "exclude_from_discounts":false, "exclude_from_discounts_min_basket":false,
  "is_weighted_item":false }
```
Response (decoder, trimmed) - everything the final purchase needs:
```
{ "id": "<checkout_id>",                       // sent as checkout_id in purchase
  "payable_amount": <minor units>,
  "checkout_rows": [ ... ],                    // price breakdown lines
  "delivery_configs": [ ... ],
  "offers": { "applied":[...], "selectable":[{id,label,selected,...}] },   // promo/offers
  "payment_breakdown": {...}, "payment_method_banner": {...},
  "purchase_validation": { end_amount, delivery_price, bag_fee, credits_amount, discounts[], offers[], surcharges[], end_amount_rounding, use_token },
  "purchasing_disabled": {...}, "is_age_verification_required": bool,
  "tip_config": {...}, "stackable_credits": {...}, "toasts":[...], "telemetry":{delivery_price, service_fee, small_order_fee, ...},
  "call_to_action": ..., "skip_reason": ... }
```
The web client is "backend-priced": every figure placed into the final purchase (`end_amount`, `delivery_price`, `discounts`, `offers`, `surcharges`, `bag_fee`, `credits_amount`) is copied from `purchase_validation`. Re-call checkout whenever tip/address/offers/payment selection change.

Payment methods list for checkout **[OBSERVED LIVE]** (the checkout page calls it twice, plus `POST /v1/payment-methods/subscription?available_methods,is_ftu,payment_cycle` with body `{}`; also `GET /v2/credits` -> `{credits:[{credits,currency,expiration_date,is_stackable,venues[]...}], summary:{credits:{EUR:n}...}}`). Request body observed: `{venue_id, available_methods:[applepay,card,cash,cibus,edenred,epassi,flexi_benefit,invoice,klarna,mobilepay,pay_on_delivery,paypal,paypay,paypay_raw,pluxee,rakutenpay,smartum,swish,szep_*,updejeuner,vipps,googlepay,gift_card,meal_benefit,revolutpay], country, delivery_method, user_xpay_has_supported_card, is_ftu, is_gift_order, items:[{id,alcohol_permille,product_hierarchy_tags,vat_percentage,vat_percentage_decimal}]}`. Response tree: `list` -> `group "Credit and debit cards"` (`payment-method` elements with `method:{type:"card", id:"<PAYMENT_METHOD_ID> (32 chars)", is_tokenized, masked_number, expiry, scheme, card_bin, cvv_length, ...}`, `is_selected`, `is_enabled`, `is_default`, plus an "Add new card" button) and `group "Other methods"` (`applepay`, `googlepay`, `cash`, `revolutpay`; wallets have no `method.id`). A selectable payment method id = `element.method.id` for saved cards, `element.method.type` for wallets. Original bundle description: `POST https://payment-service.wolt.com/v1/payment-methods/checkout` body `{venue_id, available_methods, country, corporate_id, delivery_method, preorder_timestamp_seconds, user_selected_payment_methods, user_enabled_gift_card, user_xpay_has_supported_card, is_ftu, is_gift_order, split_payment_v1, is_split_payment_v2, items:[{id,alcohol_permille,product_hierarchy_tags,vat_*}]}` -> UI tree (`root_element.children[]` of `payment-method` elements with `method:{type,id}`, `is_enabled`, `is_default`). Saved cards: `GET https://restaurant-api.wolt.com/v3/user/me/payment_methods` -> `{results:{cards:[...],invoices:[...]}}`; also `GET payment-service /v1/payment-methods/profile?available_methods=...&country=..&is_ftu=..`. Credits balance: `GET restaurant-api /v2/credits`. Promo wallet: `/cx/v1/promo-wallet`, `/cx/v1/promo-wallet/apply`, `/remove`; code redeem `POST restaurant-api /v2/credit_codes/consume`. Tips: `courier_tip` field in plan / `tip_amount` in purchase; post-purchase tips `POST /v2/purchases/{id}/tips`.

## 9. Final order creation - **derived from bundle, not observed; deliberately NOT implemented in the server (ordering was removed, the user pays in the Wolt app)**

```
POST https://restaurant-api.wolt.com/v2/purchases
Authorization: Bearer <ACCESS_TOKEN>
Content-Type: application/json
x-adyen-checkout-sdk-version: <adyen web sdk version string, e.g. "5.x.y">   // sent by web client

{
  "type": "purchase",
  "to_type": "venue",
  "venue_id": "<VENUE_ID>",
  "client_nonce": "<random token derived from venue id>",
  "checkout_id": "<id from checkout page response>",
  "signature": "N/A",
  "signature_datetime": {"$date": <epoch ms now>},
  "pricing_model_version": 2023,
  "language": "en",
  "currency": "EUR",
  "delivery_method": "homedelivery",
  "delivery_info": { "id": {"$oid": "<ADDRESS_ID>"}, "use_last_100m_address_picker": true },   // delivery only
  "items": [ ...purchase item lines, see "Items" below... ],
  "menu_items_source": "consumer-assortment" | "restaurant-api",
  "client_pre_estimate": "15-25",              // "<min>-<max>" string of the delivery estimate, "" if none
  "consumer_comment": "<delivery/courier note>",   // required string ("" if none)
  "corporate_order_comment": "<accountant comment>",   // string in the schema, not null; "" if none
  "end_amount": <minor units, purchase_validation.end_amount>,
  "end_amount_rounding": ..., "delivery_price": <minor units>, "bag_fee": ..., "credits_amount": ...,   // each from purchase_validation; null => key omitted
  "tip_amount": <Math.round(tip) or null>,
  "discounts": ["<id>", ...], "offers": ["<id>", ...], "surcharges": ["<id>", ...],   // arrays of ID STRINGS copied from purchase_validation (default [])
  "use_token": false,                          // purchase_validation.use_token ?? false
  "no_credits_or_tokens": true,                // = NOT use_credits_and_tokens used in the plan
  "payment_method_type": "<method.type>",      // card | applepay | googlepay | cash | revolutpay | ... (type from the payment-methods tree element)
  "payment_method_id": "<method.id or \"\">",  // saved-card id; EMPTY STRING "" for wallets/cash (never omitted, never null)
  "payment_plan": { "portions": [ {"payment_method_type","amount","force_3ds2":false,"payment_method_id"} ] },   // optional, see "Payment encoding"
  "device_channel": "browser",
  "browser_info": { ...adyen browser info (screen, tz, language, userAgent...) },
  "payment_links": { "return_url": "<page url>" },      // 3DS redirect return
  "ravelin_device_id": "<cookie ravelinDeviceId>",
  "device_data": { ... }                                // apple/google pay only
  "use_self_service_cancellation": <bool>,     // always sent, value of the "use_self_service_cancellation" feature flag
  "price_shadowing": ..., "parent_purchase_id": null,
  "preorder": true, "preorder_time": {"$date": ...},                    // only for scheduled
  "time_slot_order": {"time_slot_start":{"$date":..},"time_slot_end":{"$date":..},"type":"REGULAR_TSO" | "DELIVERY_WITHIN_TIME_RANGE"},   // only for time-slot / multi-day venues (the latter sends preorder:true WITHOUT preorder_time)
  "priority_delivery": {"priority_delivery_fee": <minor units>, "original_pre_estimate": "<min>-<max>"},
  "cash_to_expect": <number, minor units, cash method only>,
  "loyalty_program": {"loyalty_card":{"loyalty_code":"..."}}, "wolt_loyalty_program": {"redemption":{"currency_amount_converted":<n>,"program_id":"..."}},
  "customer_tax_id": ..., "gift_info": {...}, "b2b_details": ..., "additional_checkout_options": {"<flag>": true|false},
  "storefront_order": {"website_slug":"..","website_id":".."}               // storefront (white-label) orders only
}
```
Response (`results` object): `{ "results": { "id": {"$oid":"<PURCHASE_ID>"}, "status": "...", "payment_plan"?: {...}, "payment": {"status","authorization":{"type","data":{"bin","jwt","url"}}}, ... } }`.

**Re-check against the current bundle (Nov 2026) [BUNDLE]:** builder = `Zi({...})` in `app-*.js` (~849.3 KB), POST in `client-js-modules-venues-venue-containers-VenueContainerCheckout-<hash>.chunk.js` (~79.7 KB: `ut.post("/v2/purchases",payload,{headers:{"x-adyen-checkout-sdk-version":v}})`; the caller spreads `{...plan, device_data?, use_self_service_cancellation}`). Verified or corrected relative to the text above:
- `checkout_id` = the checkout response `id` (`P.id`), and `end_amount`, `delivery_price`, `bag_fee`, `credits_amount`, `end_amount_rounding`, `discounts`, `offers`, `surcharges`, `use_token` all come from `purchase_validation`, consistent with section 8. `payable_amount` is used only for the payment plan, not sent as a field.
- Corrected: `corporate_order_comment` is a string; `cash_to_expect` is a number; `discounts/offers/surcharges` are string-ID arrays (checkout `offers.applied/selectable` objects are not sent); `payment_method_id` is `""` for wallets; `consumer_comment` is always present.
- Added (were missing): `client_pre_estimate` format, `time_slot_order.type` second value, `priority_delivery` shape, `wolt_loyalty_program`, `additional_checkout_options`, `storefront_order`, `gift_info`, `device_data` (`{collection_reference}` from the Apple/Google Pay pre-purchase action), `ravelin_device_id` (cookie), `browser_info` = `{color_depth, java_enabled, language, screen_height, screen_width, time_zone_offset, user_agent?}`, `payment_links.return_url` = current page URL (with the purchase id appended to the query on 3DS redirect), `parent_purchase_id`. Items: the builder strips `category` and `exclude_from_discounts` from each line.
- Items: the decoder for purchase items (module 36816 in `61244-*.js`) shows each line as the full menu item, not the slim form in section 8: `{id, name:[{lang,value}], baseprice, end_amount, alcohol_percentage, from_recommendation, count, options:[{id, name, type:"Bool"|"Choice"|"Multichoice", values:[{id, name, count, price, baseprice?, depositPrice?}]}], deposit_price?, original_price?, checksum?, product_hierarchy_tags?, restrictions?, substitution_settings?, vat_category_code?, vat_percentage?, vat_percentage_decimal?, exclude_from_credits?, exclude_from_discounts_min_basket?}` (weighted items add `weighted_item_info`, count 1). **`options[].values` is an ARRAY of objects here**; the `{<VALUE_ID>: <count>}` object form exists only in the pre-purchase-consent basket call, so the earlier statement was wrong. The code that assembles `purchaseMenuItems` was not located; whether the server accepts the slim section-8 form is unknown (not tested).

**Payment encoding [BUNDLE; the plan builder was not located].** In the final purchase the selected method is just two top-level strings: `payment_method_type = method.type` and `payment_method_id = method.id ?? ""`, taken from the chosen `payment-method` element of the payment-service tree (section 8). `payment_plan` is added only when one of these holds, in this priority: (1) `payment_breakdown.parts` contains a `pluxee` or `gift_card` part: one portion per part `{payment_method_type, amount: part.amount.amount, force_3ds2:false, payment_method_id: part.payment_method.id ?? ""}`; (2) an additional method plus a wallet balance on the main method with a remaining amount: portions `[main (amount = balance), additional (amount = payable_amount - balance)]`; (3) split-paid group order v2: portions from `payment_breakdown.parts`; (4) feature flag `force_payment_plan_for_checkout_web`: one portion `{type, amount: payable_amount, force_3ds2:false, id}`. Plain saved-card or wallet orders send no `payment_plan`. For the checkout (pricing) call the hook that builds `purchase_plan` receives `activePaymentMethod`, `activeAdditionalPaymentMethod`, `giftCardPaymentMethod`, `isCashUsed`, `useCreditsAndTokens`, `usedLoyaltyPointsAmount`, `deliveryInfoId`, `venueDiscountSelection`, `parentPurchaseId`, `isPriorityDelivery`; the exact `purchase_plan.payment_methods[]` element shape was not found in the downloaded chunks. The live capture in section 8 sent `payment_methods:[]`, `selected_offer_ids:[]`, `delivery_info_id`, `delivery_config`, which differ from the `use_promo_*` names in the section-8 template: trust the live capture.
Remaining unknowns: server-side validation of `client_nonce` (a per-venue random UUID reused across attempts, see pass 4), `signature` is always `"N/A"`, and what the server returns for each error (`error_code` 451 is special-cased in the client as an address/coverage error).

Post-create payment confirmation **[BUNDLE]**:
1. If `results.payment_plan` present: `POST https://payment-service.wolt.com/payment-plans/{plan_id}/authorize` body `{ "browser_info": {...}, "payment_links": {"return_url": "..."} }` headers `App-Language`, `x-adyen-checkout-sdk-version` -> `{id, status: authorization_required|authorization_started|authorization_succeeded|authorization_failed, authorization?, refusal_reason?}`. `authorization_required` means a **3DS2 challenge / redirect / Apple/Google Pay sheet** must be completed in a browser.
2. Poll `GET https://consumer-api.wolt.com/v1/cx-purchases/{PURCHASE_ID}/state` -> `{status: "payment_authorized" | "pending_transaction" | "deferred_payment_failed"}`; also `GET restaurant-api /v1/purchases/{PURCHASE_ID}` -> `{results:[purchase]}`.
3. Cancel: `PUT restaurant-api /v2/purchases/{id}/cancel` (self-service cancellation window). Dropoff instructions: `PATCH /v1/purchases/{id}/delivery/dropoff`. Receipt: `GET v1/purchases/{id}/send_receipt?to=<email>`.

Hard blockers for a headless purchase: card payments use **Adyen (3DS2 / client-side encrypted card data / saved-card token)** and a **Ravelin device id** fraud cookie; saved cards may succeed without a challenge, but the bank can force 3DS, which needs a browser/redirect. Cash/other methods and invoice methods depend on the account. Treat order placement as "prepare in API, confirm payment in browser" unless a saved card is verified to go through without challenge.

## 10. Orders & tracking **[OBSERVED LIVE, including an active order, see pass 5 at the top]**

- History / active list **[OBSERVED LIVE]** (paged): `GET https://consumer-api.wolt.com/order-xp/web/v1/pages/orders` (first page: no params; next: `?page_token=<next_page_token>`), headers `App-Language`, `App-Locale`. Response: `{ "orders":[ {purchase_id, user_id, total (formatted string), status{value:"Delivered"|"Rejected"|..., style}, items[{id,name,image,is_available,unavailability_reason,count,substitution_settings,weighted_item_info,options,end_amount}], venue{id,name,image,brand_logo_image,slug,country,city,product_line,language}, timestamp (string), call_to_action, telemetry, customer_comment, group_order_id} ] (50 per page), "next_page_token":"<opaque>" }`. Statuses seen: Delivered, Rejected (no active order existed).
- Order details **[OBSERVED LIVE]**: `GET restaurant-api /v2/order_details/by_ids?purchases=<id>` -> `{expires_in_seconds:30, group_orders:[], order_details:[...]}`; one purchase `GET /v2/order_details/purchase/{id}` -> the same detail object. Detail keys: `order_id, order_number, status (string), items[{count,end_amount,id,name,options[{id,name,type,values}],price,...}], items_price, subtotal, total_price, total_price_share, delivery_price, delivery_base_price, service_fee, tip, tip_config, discounts, surcharges, credits, tokens, payments, payment_method, payment_name, payment_amount, payment_time, delivery_time, delivery_eta, delivery_location{address,apartment,city,coordinates,street,dropoff_id}, delivery_method, delivery_distance, client_pre_estimate, venue_id, venue_name, venue_address, venue_coordinates, venue_country, venue_phone, venue_timezone, venue_url, venue_product_line, withdrawal_start_time, automatic_rejection_time, is_gift_order, is_priority_delivery, is_marketplace_v2, driver_type, order_adjustment_rows, item_change_log, subscribed, ...`. Poll interval hint = `expires_in_seconds` (30). Original bundle notes: `GET /v2/order_details/by_ids?purchases=<id,id>&group_orders=<id,...>`; one purchase: `GET /v2/order_details/purchase/{id}?...`; tracking blob: `GET /v2/order_details/purchase_tracking/{id}` (header `App-Language`) and `/v2/order_details/go_purchase_tracking/{id}`.
- Tracking page data **[OBSERVED LIVE for terminal and active orders: the page itself is thin in both cases; courier and ETA come from `purchase_tracking`, see pass 5 at the top]**: `GET https://consumer-api.wolt.com/order-xp/v1/pages/order-tracking/{PURCHASE_ID}` (header `App-Language`, Bearer) -> 200 `{multi_venue_ordering:null, multi_venue_ordering_disabled:null, purchase_context:{is_ncd, delivery_drop_off_id, venue_name, venue_id, purchase_status}, banners:[]}`. For richer status of a live order use `order_details` (`status`, `delivery_eta`). Mechanism = **HTTP polling** with the server-provided `expires_in_seconds`; no websocket was found in the tracking chunks (courier-call session endpoints exist: `/order-tracking/v1/courier-call/session`). **[UNVERIFIED]** whether a websocket is used on the newer v2 page.
- New unified tracker (served via unified-gateway): `GET /order-tracking/v1/unified/marketplace/{order_pdrn}?client_timezone=<tz>&hour_cycle=<h12|h24>&current_user.*` (also `.../me-tab/order-pdrns`, `.../unified-tracker/order-pdrns`, `/experience/decision`). Needs `order_pdrn` (Pedregal resource name), not the Mongo purchase id; prefer the `/order-xp/v1/pages/order-tracking/{id}` route.
- Public share: `GET /order-tracking/v1/unified/share/{share_token}`; `GET /order-tracking-api/v1/details/tracking-code/public/{code}`.
- Substitution decisions: `POST restaurant-api /v1/substitution-proposals/{id}/decisions/{decision}`.

## 11. Things that can block a non-browser client

1. **Login** needs hCaptcha + SMS/email OTP (`/v1/captcha/site_key`, `h-captcha-response`). Do not automate; bootstrap from a refresh token captured from a logged-in browser (`__wrtoken`), then refresh via section 3.3. Rotating refresh tokens mean the server must persist the newest one atomically; a concurrent browser session using the same refresh token may invalidate it (**[UNVERIFIED]**, likely).
2. **AWS WAF**: the web client has a second API client (`consumer-api-experiment.wolt.com`, via `AwsWafIntegration.fetch`, header `x-aws-waf-token`) used by some experiments/search paths. All endpoints tested here (including `POST /v1/pages/search`) worked on plain `consumer-api.wolt.com` with curl, no WAF token, so WAF is not currently enforced there. Rate-limiting/bot rules may appear on heavy use; keep requests modest.
3. **Client-version gate**: old/unknown clients get `410 error_code 430` ("update the app") on deprecated routes (GET `/v1/pages/search`, restaurant-api `/v3/venues/...`). Use the routes in this doc; sending `Client-Version` is harmless.
4. **Payments**: Adyen 3DS2 / wallet sheets / Ravelin device fingerprint (section 9). No request signing was found (`"signature": "N/A"`); `client_nonce` and `signature_datetime` are client-generated.
5. **Server-priced checkout**: purchase must echo `checkout_id` and `purchase_validation` values from the latest checkout page call; stale values are likely rejected (error_code 451 is special-cased for address problems).
6. Response size: restaurants page ~2 MB, assortment up to ~750 KB; cache `expires_in_seconds` aware.
7. CORS is irrelevant for server-side use. No cookie is needed for anonymous endpoints. For authenticated endpoints the Bearer header alone **suffices [OBSERVED LIVE]** (`credentials:'omit'`, Authorization only -> 200; cookies alone -> 401). Access tokens last 30 minutes, so a server must refresh (section 3.3, unobserved) or be re-seeded.

## 12. Verified-with-curl summary (anonymous, no headers)

| Call | Result |
|---|---|
| `GET consumer-api /v1/pages/restaurants?lat&lon` | 200 |
| `GET consumer-api /v1/pages/venue-list/restaurants?lat&lon` | 200 |
| `POST consumer-api /v1/pages/search` (`target` venues / items) | 200 |
| `GET consumer-api /order-xp/web/v1/pages/venue/slug/<slug>/static` | 200 |
| `GET consumer-api /order-xp/web/v1/venue/slug/<slug>/dynamic/` | 200 |
| `GET consumer-api /consumer-api/consumer-assortment/v1/venues/slug/<slug>/assortment` | 200 |
| `POST .../assortment/items/search` | 200 |
| `GET consumer-api /consumer-api/venue-content-api/v3/web/venue-content/slug/<slug>` | 200 |
| `GET consumer-api /v1/pages/search?q=` | 410 (deprecated) |
| `GET consumer-api /v1/user/me`, `/order-xp/v1/baskets/count` | 401 |
| `GET restaurant-api /v2/delivery/info` | 401 |
| `POST authentication /v1/wauth2/access_token` (bogus refresh token) | 401 `{"error_code":126,"msg":"invalid credentials"}` |
| `POST consumer-api /order-xp/web/v2/pages/checkout` `{}` | 400 pydantic error ("purchase_plan required") |

An authenticated GET was NOT verified (no logged-in session available).

## 13. Suggested MCP tool mapping

- `search_venues(query, lat, lon)` -> 5.2; `list_venues(lat, lon)` -> 5.1
- `get_venue(slug, lat, lon)` -> 5.4 (static + dynamic)
- `get_menu(slug)` / `search_menu(slug, q)` -> section 6 / 5.3
- `get_basket(venue_id)`, `set_basket(venue_id, items)`, `clear_basket(basket_ids)`, `list_baskets(lat, lon)` -> section 7
- `list_addresses()` -> `/v2/delivery/info`
- `preview_checkout(plan)` -> section 8 (safe, no purchase)
- ordering (section 9) is deliberately not exposed: the server has no purchase or payment code; the user orders in the Wolt app
- `list_orders()`, `get_order_status(purchase_id)` -> section 10 (poll)
- Auth module: load refresh token from secure storage, refresh via 3.3 on 401 or before `expirationTime`, persist rotated refresh token.
