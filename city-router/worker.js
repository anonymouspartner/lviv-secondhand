// City router — serves every city subdomain (kyiv.lvivsecondhand.com, …)
// from the one GitHub Pages site behind www.lvivsecondhand.com.
//
// GitHub Pages can carry a single custom domain, and the app is one static
// shell that picks its city from location.hostname (see index.html, CITIES).
// So this Worker, routed on *.lvivsecondhand.com/*, simply proxies each
// request to the same path on www and hands the response back unchanged.
// The hostname the browser sees is the city's, which is all the app needs.
//
// Safety rails:
//   • Only the city hosts listed below are proxied. Every other host on the
//     zone that reaches this route — www, the apex, and any other proxied
//     record a sibling service may add later (a Tunnel, another Worker) — is
//     passed straight through to whatever its own DNS record points at, so the Worker never
//     loops and never hijacks a sibling service. That also means each city
//     needs its own DNS record: NO wildcard `*` record, or hosts that exist
//     nowhere would land here with no origin behind them.
//   • The city list is a copy of cities.json; keep the two in step
//     (scripts/validate-cities.mjs checks the repo file, this one is hand-kept).
//
//
// SEO: one byte-for-byte copy is not quite enough. Every www page carries a
// static <link rel="canonical"> naming www, so a proxied city homepage told
// Google it was a duplicate of Lviv and was never indexed (Search Console:
// "Alternate page with proper canonical tag"). index.html does rewrite the
// canonical in JavaScript, but Google uses the raw HTML value. So on HTML
// responses this Worker edits <head> as it streams through (HTMLRewriter, no
// buffering):
//   • the city homepage gets a self-canonical and a matching og:url;
//   • any other page that already names a canonical keeps it (www — correct,
//     those pages are Lviv content or shared legal pages);
//   • any page with no canonical gets the www one appended, so Google never
//     has to guess between 11 copies ("Duplicate without user-selected
//     canonical");
//   • Lviv's /store/ and /chain/ pages also get <meta name="robots"
//     content="noindex, follow"> — they are www's pages, not this city's.
// It also answers /robots.txt (www's rules, but this host's sitemap) and
// /sitemap.xml (just this city's homepage — the only page a city host owns).
//
// Security headers: every response for a city host also gets Referrer-Policy,
// X-Frame-Options and Permissions-Policy, each only if www didn't already send
// one (GitHub Pages sets none). So does the apex, whose only job is GitHub
// Pages' 301 to www. HSTS is deliberately NOT set here — it lives in the
// Cloudflare dashboard (SSL/TLS → Edge Certificates) so it covers the whole
// zone and can be tuned/rolled back without a deploy. Any other host is passed
// through untouched.
//
// www does NOT run this Worker. Its DNS record is proxied, but a dashboard-only
// route `www.lvivsecondhand.com/*` with Workers disabled outranks the wildcard
// route (Cloudflare picks the most specific pattern). That keeps every www
// visit off the Workers free-plan daily request limit. www's three security
// headers come from a Cloudflare Transform Rule instead (Rules → Transform
// Rules → Modify Response Header, hostname = www). Do NOT delete that
// dashboard route: all www traffic would start counting against the Worker
// limit, and the city hosts would stop when it runs out. The www entry in
// SITE_HOSTS is only a harmless fallback for that case.
//
// The zone's SSL/TLS mode is pinned to Full (not Automatic, not Full strict):
// GitHub Pages can't renew its certificate reliably behind the proxy, and
// strict mode would turn a lapsed origin certificate into 526 errors.
//
// Deployed by .github/workflows/deploy-city-router.yml. No secrets, no storage.
// Tested by scripts/check-city-router.mjs.

const ORIGIN = 'https://www.lvivsecondhand.com';
const CITY_HOSTS = new Set([
  'kyiv', 'kharkiv', 'dnipro', 'odesa', 'zhytomyr',
  'ternopil', 'lutsk', 'rivne', 'chernivtsi', 'ivano-frankivsk',
].map((s) => `${s}.lvivsecondhand.com`));
// The main site itself: passed straight through, plus the security headers.
// In practice only the apex reaches this (www is excluded by a dashboard route; see top).
const SITE_HOSTS = new Set(['www.lvivsecondhand.com', 'lvivsecondhand.com']);

export default {
  async fetch(request) {
    const url = new URL(request.url);
    const host = url.hostname.toLowerCase();

    if (SITE_HOSTS.has(host)) {
      // www/apex → their own origin (GitHub Pages), body and status untouched.
      const res = await fetch(request);
      const headers = new Headers(res.headers);
      addSecurityHeaders(headers);
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
    if (!CITY_HOSTS.has(host)) return fetch(request); // not ours: own DNS decides

    const read = request.method === 'GET' || request.method === 'HEAD';
    if (read && url.pathname === '/sitemap.xml') return citySitemap(host, request.method);

    // Same path and query on www. Method/body are forwarded for completeness,
    // but the site is static: only GET/HEAD ever do anything.
    const upstream = new Request(`${ORIGIN}${url.pathname}${url.search}`, {
      method: request.method,
      headers: stripHopHeaders(request.headers),
      body: read ? undefined : request.body,
      redirect: 'manual',
    });
    const res = await fetch(upstream, { cf: { cacheEverything: false } });

    // GitHub Pages answers redirects with absolute www URLs (e.g. /store →
    // /store/). Rewrite them onto the city host so the visitor stays there.
    const headers = new Headers(res.headers);
    const loc = headers.get('location');
    if (loc && loc.startsWith(ORIGIN)) headers.set('location', `https://${host}${loc.slice(ORIGIN.length)}`);
    headers.set('x-city-router', host.split('.')[0]);
    addSecurityHeaders(headers);

    if (read && res.ok && url.pathname === '/robots.txt') {
      // www's rules verbatim (one source of truth), pointed at this host's sitemap.
      const text = (await res.text()).replace(/^Sitemap:.*$/gim, `Sitemap: https://${host}/sitemap.xml`);
      headers.delete('content-length');
      headers.delete('etag');
      return new Response(request.method === 'HEAD' ? null : text, { status: res.status, statusText: res.statusText, headers });
    }

    const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    if (request.method !== 'GET' || !res.ok || !(headers.get('content-type') || '').includes('text/html')) return out;
    return headRewriter(host, url.pathname).transform(out);
  },
};

// The <head> edits described at the top of this file.
function headRewriter(host, pathname) {
  const isHome = pathname === '/' || pathname === '/index.html';
  if (isHome) {
    const self = `https://${host}/`;
    return new HTMLRewriter()
      .on('link[rel="canonical"]', { element(el) { el.setAttribute('href', self); } })
      .on('meta[property="og:url"]', { element(el) { el.setAttribute('content', self); } });
  }
  // A page with no canonical of its own: name the www copy. /jobs/index.html
  // and /jobs/ are one page, so the canonical drops a trailing index.html.
  // Lviv's store and chain pages are also noindex here (they keep the www
  // canonical): ten more copies of ~140 Lviv pages are pure crawl waste, and a
  // city host should only ever rank for its own homepage.
  let seen = false;
  const www = `${ORIGIN}${pathname.replace(/\/index\.html$/, '/')}`;
  const lvivOnly = /^\/(store|chain)\//.test(pathname);
  return new HTMLRewriter()
    .on('link[rel="canonical"]', { element() { seen = true; } })
    .on('head', {
      element(el) {
        el.onEndTag((end) => {
          if (!seen) end.before(`<link rel="canonical" href="${escAttr(www)}">`, { html: true });
          if (lvivOnly) end.before('<meta name="robots" content="noindex, follow">', { html: true });
        });
      },
    });
}

// A city host owns exactly one page — its homepage. Everything else it serves
// is the www page under a www canonical, so it does not belong in this sitemap.
function citySitemap(host, method) {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://${host}/</loc>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>
`;
  const headers = new Headers({ 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600', 'x-city-router': host.split('.')[0] });
  addSecurityHeaders(headers);
  return new Response(method === 'HEAD' ? null : xml, { headers });
}

// Set on city-host and www/apex responses; an upstream value always wins. No HSTS (see top).
const SECURITY_HEADERS = {
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'SAMEORIGIN',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(self)',
};
function addSecurityHeaders(headers) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!headers.has(k)) headers.set(k, v);
}

const escAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function stripHopHeaders(h) {
  const out = new Headers(h);
  for (const k of ['host', 'cf-connecting-ip', 'cf-ray', 'cf-visitor', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip']) out.delete(k);
  return out;
}
