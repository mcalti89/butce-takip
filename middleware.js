// Panel-only gate (Vercel Routing Middleware, no dependencies). The same file runs in every one of
// Murat's apps; only the two lists under "This app" differ.
//
// The panel (PANEL_URL, https://panel.muratcalti.com) is the only way in. It signs one ES256 cookie,
// mc_sso, on .muratcalti.com after a Google sign-in. Every request here must pass three checks:
//   1. Address: only this app's own *.muratcalti.com address answers. *.vercel.app and any other
//      host name is sent to the panel.
//   2. Session: a valid panel session for an e-mail in ALLOWED_EMAILS (signature checked against the
//      panel's public key at PANEL_URL/.well-known/jwks.json).
//   3. Inside the panel: a page opened directly in a browser tab (Sec-Fetch-Dest: document) is sent to
//      the panel, which opens the app in its own window. Pages load only inside the panel's frame,
//      and the Content-Security-Policy frame-ancestors header lets only the panel frame them.
// Without PANEL_URL (here also BUDGET_PANEL_URL, the name Bütçe already uses) the gate is off,
// so the app works as before. See CPanel docs/SSO.md.

// ---- This app -------------------------------------------------------------------------------
// Paths that never need a session (PWA files the browser fetches without cookies, cron endpoints
// that check their own secret, ...).
const OPEN = ["/api/receipts-sync", "/api/fx-sync"];
// Paths that may be opened in a browser tab of their own (still with a session), e.g. downloads.
const TOP_LEVEL_OK = [];

export const config = { matcher: "/((?!manifest\\.webmanifest|sw\\.js|icons/|favicon.*).*)" };
// ---------------------------------------------------------------------------------------------

const AUDIENCE = 'muratcalti-apps';
let keyCache = { at: 0, panel: '', keys: [] };

const b64urlBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

async function panelKeys(panel) {
  if (keyCache.panel === panel && Date.now() - keyCache.at < 3600_000) return keyCache.keys;
  const r = await fetch(panel + '/.well-known/jwks.json');
  if (!r.ok) throw new Error('jwks ' + r.status);
  const { keys } = await r.json();
  keyCache = { at: Date.now(), panel, keys };
  return keys;
}

export async function verifyPanelToken(token, panel, allowed, keys) {
  if (!token || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const header = b64urlJson(parts[0]);
  if (header.alg !== 'ES256') return null;
  const jwk = (keys ?? (await panelKeys(panel))).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64urlBytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  const p = b64urlJson(parts[1]);
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
  const email = String(p.email ?? '').toLowerCase();
  if (p.iss !== panel || !aud.includes(AUDIENCE) || !(p.exp > now) || !(p.iat <= now + 60) || !p.sub || p.email_verified !== true) return null;
  if (!allowed.includes(email)) return null;
  return { sub: p.sub, email };
}

const matches = (list, path) => list.some((p) => (p.endsWith('/') ? path.startsWith(p) : path === p));
const next = () => new Response(null, { headers: { 'x-middleware-next': '1' } });

function blocked(body, status, type, panel, extra = {}) {
  return new Response(body, {
    status,
    headers: {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': `frame-ancestors ${panel}; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'`,
      ...extra,
    },
  });
}

/** Decide what happens to a request. Exported for tests. */
export async function decide(request, env = process.env, keys) {
  const panel = (env.PANEL_URL || env.BUDGET_PANEL_URL || '').replace(/\/$/, '');
  if (!panel) return { pass: true };
  const url = new URL(request.url);
  const parent = new URL(panel).hostname.replace(/^[^.]+\./, ''); // muratcalti.com
  if (matches(OPEN, url.pathname)) return { pass: true };

  // 1. Address
  if (!url.hostname.endsWith('.' + parent) || url.protocol !== 'https:') return { to: panel + '/' };

  // 2. Session
  const allowed = (env.ALLOWED_EMAILS ?? '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  const token = (request.headers.get('cookie') ?? '').match(/(?:^|;\s*)mc_sso=([^;]+)/)?.[1];
  let user = null;
  if (token) {
    try { user = await verifyPanelToken(token, panel, allowed, keys); } catch { user = null; }
  }
  const back = panel + '/?return=' + encodeURIComponent(url.toString());
  const dest = request.headers.get('sec-fetch-dest') ?? '';

  // 3. Inside the panel
  if (dest === 'document' && !matches(TOP_LEVEL_OK, url.pathname)) return { to: back };
  if (user) return { pass: true };
  if (request.method === 'GET' && (dest === 'iframe' || dest === 'frame' || (request.headers.get('accept') ?? '').includes('text/html'))) {
    return { breakOut: back };
  }
  return { deny: back };
}

export default async function middleware(request) {
  const panel = (process.env.PANEL_URL || process.env.BUDGET_PANEL_URL || '').replace(/\/$/, '');
  const d = await decide(request);
  if (d.pass) return next();
  if (d.to) return blocked(null, 302, 'text/plain', panel, { location: d.to });
  if (d.breakOut) {
    // Inside the panel's frame without a session: send the whole window to the panel's sign-in.
    const html = `<!doctype html><meta charset="utf-8"><title>Giriş gerekli</title><script>try{window.top.location.href=${JSON.stringify(d.breakOut)}}catch(e){location.href=${JSON.stringify(d.breakOut)}}</script><p>Panelden giriş yapılıyor… <a href="${d.breakOut.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" target="_top">Devam et</a></p>`;
    return blocked(html, 401, 'text/html; charset=utf-8', panel);
  }
  return blocked(JSON.stringify({ error: 'Panelden giriş yapılmalı', login: d.deny }), 401, 'application/json', panel);
}
