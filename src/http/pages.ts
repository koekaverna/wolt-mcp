/** The sign-in page (HTML) of the authorization server, with strict security headers. */
import type { Response } from "express";

export const CSRF_COOKIE = "wmcp_csrf";

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Headers for every HTML page: no framing, no external resources, no caching, form posts only to us (+ the redirect target). */
export function securityHeaders(res: Response, formTargets: string[] = []): void {
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; form-action 'self' ${formTargets.join(" ")}; frame-ancestors 'none'; base-uri 'none'`,
  );
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

const STYLE = `
body{font:16px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#202124;background:#fff}
@media (prefers-color-scheme:dark){body{color:#e8eaed;background:#202124}textarea{background:#303134;color:#e8eaed}}
h1{font-size:1.4rem}ol{padding-left:1.2rem}li{margin:.3rem 0}textarea{width:100%;min-height:6rem;font:inherit;box-sizing:border-box}
button{font:inherit;padding:.6rem 1.2rem;margin-top:.8rem;cursor:pointer}.err{border-left:4px solid #d93025;padding:.4rem .8rem;background:rgba(217,48,37,.08)}
.note{font-size:.9rem;opacity:.8}.warn{border-left:4px solid #f9ab00;padding:.4rem .8rem}code{word-break:break-all}`;

export interface LoginPageData {
  pendingId: string;
  csrf: string;
  redirectUri: string;
  secureCookies: boolean;
  error?: string;
}

export function renderLoginPage(res: Response, d: LoginPageData, status = 200): void {
  const target = new URL(d.redirectUri);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
  securityHeaders(res, [target.origin]);
  res.cookie(CSRF_COOKIE, d.csrf, { httpOnly: true, secure: d.secureCookies, sameSite: "lax", path: "/login", maxAge: 15 * 60_000 });
  res.status(status).type("html").send(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Wolt: вход для коннектора</title><style>${STYLE}</style></head><body>
<h1>Подключение Wolt</h1>
<p>Куда вернётся вход: <b>${esc(loopback ? `${target.host} (программа на этом компьютере)` : target.host)}</b>.
Продолжайте, только если сами начали подключение в Claude. Этот сайт получит доступ к вашему аккаунту Wolt: каталог, корзины, история заказов.
Оформлять заказы и платить сервер не умеет.</p>
${loopback ? `<p class="warn">Перенаправление идёт на локальный адрес <code>${esc(target.host)}</code>. Продолжайте, только если сами запустили вход из программы на этом компьютере (например, Claude Code).</p>` : ""}
${d.error ? `<p class="err">${esc(d.error)}</p>` : ""}
<ol>
<li>Откройте <b>wolt.com</b> в браузере, нажмите «Войти» и выберите вход по email. Введите свой адрес.</li>
<li>В письме от Wolt <b>не нажимайте</b> на кнопку входа: ссылка одноразовая. Щёлкните по ней правой кнопкой и выберите «Копировать адрес ссылки» (на телефоне — долгое нажатие → «Копировать ссылку»).</li>
<li>Вставьте ссылку сюда и нажмите «Войти».</li>
</ol>
<form method="post" action="/login" autocomplete="off">
<input type="hidden" name="pending" value="${esc(d.pendingId)}"><input type="hidden" name="csrf" value="${esc(d.csrf)}">
<label for="link">Ссылка из письма Wolt</label>
<textarea id="link" name="link" required maxlength="4000" placeholder="https://wolt.com/me/magic_login?..." spellcheck="false"></textarea>
<button type="submit">Войти</button>
</form>
<p class="note">Ссылка используется один раз, чтобы получить сессию Wolt; её токены хранятся на сервере в зашифрованном виде.
Отключить доступ и удалить данные: инструмент <code>logout</code> в Claude или отключение коннектора.</p>
<p class="note" lang="en">English: request a login email on wolt.com, copy the link from the email without opening it (right-click → Copy link address), paste it above.</p>
</body></html>`);
}

export function renderMessagePage(res: Response, status: number, title: string, text: string): void {
  securityHeaders(res);
  res.status(status).type("html").send(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head><body><h1>${esc(title)}</h1><p>${esc(text)}</p></body></html>`);
}
