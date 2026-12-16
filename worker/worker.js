// Lviv Second Hand — collector + push Worker
//
// Two jobs, both anonymous and free-tier:
//  1. Usage metrics  — POST / with {type,key,lang}; stored in D1 (no personal data).
//  2. Restock push   — POST /subscribe · /unsubscribe manage Web Push subscriptions
//     (device endpoint + followed stores, each with a predicted next-restock
//     date = last delivery + cycle); a daily cron pushes when that date arrives
//     and rolls it forward by the cycle.
//
// Web Push (VAPID + RFC 8291 aes128gcm) is implemented with Web Crypto — no deps.
// Deployed by .github/workflows/deploy-worker.yml. Secrets: VAPID_PRIVATE.

import { CHANNEL_URL, postUrl, readChannelPrices } from './chain-feed.mjs';
import { SRC, withSrc } from '../shared/attribution.mjs';

const PRIMARY_ORIGIN = 'https://www.lvivsecondhand.com';
const ALLOWED_ORIGINS = new Set([
  'https://www.lvivsecondhand.com',
  'https://lvivsecondhand.com',
  'https://anonymouspartner.github.io', // legacy GitHub Pages origin (transition)
]);
const APP_URL = 'https://www.lvivsecondhand.com/';
// ── Cities ──────────────────────────────────────────────────────────────────
// One app, one Worker, many city subdomains (see cities.json in the repo —
// this is a copy, kept inline so the Worker has no runtime dependency on the
// site). Store ids are globally unique and carry a city prefix (kv1 = Kyiv),
// which is how links in pushes, invoices and redirects find the right host.
// Lviv ids (c*, h*, s*) have no prefix. `promo:false` cities cannot buy
// placements: the app hides the buttons and the checkout routes refuse too.
const CITIES = [
  { slug: 'lviv', host: 'www.lvivsecondhand.com', prefix: '', promo: true },
  { slug: 'kyiv', host: 'kyiv.lvivsecondhand.com', prefix: 'kv', promo: false },
  { slug: 'kharkiv', host: 'kharkiv.lvivsecondhand.com', prefix: 'kh', promo: false },
  { slug: 'dnipro', host: 'dnipro.lvivsecondhand.com', prefix: 'dn', promo: false },
  { slug: 'odesa', host: 'odesa.lvivsecondhand.com', prefix: 'od', promo: false },
  { slug: 'zhytomyr', host: 'zhytomyr.lvivsecondhand.com', prefix: 'zh', promo: false },
  { slug: 'ternopil', host: 'ternopil.lvivsecondhand.com', prefix: 'te', promo: false },
  { slug: 'lutsk', host: 'lutsk.lvivsecondhand.com', prefix: 'lu', promo: false },
  { slug: 'rivne', host: 'rivne.lvivsecondhand.com', prefix: 'rv', promo: false },
  { slug: 'chernivtsi', host: 'chernivtsi.lvivsecondhand.com', prefix: 'cv', promo: false },
  { slug: 'ivano-frankivsk', host: 'ivano-frankivsk.lvivsecondhand.com', prefix: 'if', promo: false },
];
for (const c of CITIES) ALLOWED_ORIGINS.add('https://' + c.host);
const CITY_BY_PREFIX = CITIES.filter((c) => c.prefix).sort((a, b) => b.prefix.length - a.prefix.length);
function cityForStore(id) {
  const s = String(id || '');
  return CITY_BY_PREFIX.find((c) => s.startsWith(c.prefix) && /^\d+$/.test(s.slice(c.prefix.length))) || CITIES[0];
}
// App root for a store's city: 'https://kyiv.lvivsecondhand.com/'.
function appUrlFor(id) { return `https://${cityForStore(id).host}/`; }
function promoAllowed(id) { return cityForStore(id).promo !== false; }
const WORKER_URL = 'https://lviv-metrics.lshanalytic.workers.dev';
// page_view: one per view of a static /store/<id>/, /chain/<slug>/ or /store/
// page (scripts/build-store-pages.mjs). Same insert and same visitor counting
// as every other type; it only gives those pages a name in the events table.
const TYPES = new Set(['store_open', 'filter', 'tab', 'lang', 'action', 'page_view']);
const LANGS = new Set(['en', 'ua']);
const MAX_BATCH = 20;
// Every POST body funnels through this one guard before route dispatch, so it
// has to be sized for the largest legitimate body of any route — a map-
// contribution bundle (see SUB_MAX_JSON below), not just a metrics batch.
// It was left at the metrics-only size when /api/submit was added, so any
// contributor with more than a handful of edits got a silent 413 — same
// status and body as SUB_MAX_JSON's own "too large", so it looked like that
// check firing at 24000 chars when it was actually this one firing at 8192.
const MAX_BODY = 65536;
const VAPID_SUBJECT = 'mailto:lviv.secondhand@example.com';
// Each follow carries the store's predicted next restock date + cycle + name
// (client computes next = last delivery date + inventory cycle). The cron fires
// on/after that date, then rolls it forward by the cycle. No server-side schedule.
function addDaysStr(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function kyivDateStr() {
  // 'YYYY-MM-DD' for "today" in Europe/Kyiv (en-CA yields ISO order).
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date());
}

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.has(origin) ? origin : PRIMARY_ORIGIN,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}
function json(obj, status, origin) { return new Response(obj == null ? null : JSON.stringify(obj), { status: status || 200, headers: { ...cors(origin), 'Content-Type': 'application/json' } }); }
function clean(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }

let _schemaReady = false;
async function ensureSchema(env) {
  if (_schemaReady) return;
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS push_subs (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT UNIQUE NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, stores TEXT NOT NULL DEFAULT '[]', created TEXT NOT NULL DEFAULT (datetime('now')))"
  ).run();
  // Paid in-app promotions, self-fulfilled from the payment callbacks.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS promos (store_id TEXT PRIMARY KEY, tier TEXT NOT NULL, offer TEXT, until TEXT NOT NULL, sub_id TEXT, cadence TEXT, cust_id TEXT, status TEXT NOT NULL DEFAULT 'active', updated TEXT NOT NULL DEFAULT (datetime('now')))"
  ).run();
  // cust_id was added after the table shipped; ignore the error on tables that
  // already have it (SQLite has no ADD COLUMN IF NOT EXISTS).
  try { await env.DB.prepare('ALTER TABLE promos ADD COLUMN cust_id TEXT').run(); } catch {}
  // À la carte purchases the owner fulfils by hand (poster, deal-of-week, push).
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, store_id TEXT NOT NULL, item TEXT NOT NULL, amount INTEGER, currency TEXT, email TEXT, note TEXT, status TEXT NOT NULL DEFAULT 'paid', created TEXT NOT NULL DEFAULT (datetime('now')))"
  ).run();
  // Flash deals (Feature 4). status: 'pending' (awaiting owner approval via the
  // Telegram link) | 'auto' (PIN matched — published immediately) | 'approved'.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS flash_deals (id TEXT PRIMARY KEY, store_id TEXT NOT NULL, tier TEXT NOT NULL, text TEXT NOT NULL, alert INTEGER NOT NULL DEFAULT 0, starts_at TEXT NOT NULL, expires_at TEXT NOT NULL, token TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created TEXT NOT NULL DEFAULT (datetime('now')))"
  ).run();
  // Optional per-store 4-digit PIN a flash-deal buyer can supply to skip
  // moderator approval. Not settable from any UI yet — set directly in D1;
  // absent by design until a self-service flow exists, so every deal falls
  // through to the safe default (owner reviews before it goes live).
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS store_pins (store_id TEXT PRIMARY KEY, pin TEXT NOT NULL)"
  ).run();
  // Telegram chat ids following a store for flash-deal alerts (Feature 5) —
  // separate from the Web Push restock-follow list (push_subs above): this
  // one is opt-in per store, reaches Telegram directly, and only fires on a
  // paid "+ Telegram alert" flash deal, not every restock.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS store_subs (store_id TEXT NOT NULL, chat_id TEXT NOT NULL, created TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (store_id, chat_id))"
  ).run();
  // Telegram chat ids following a store for RESTOCK alerts — the Telegram twin
  // of push_subs. It exists because web push is unavailable on iOS unless the
  // PWA is installed, which left a large share of shoppers with no restock
  // alert at all; store_subs next door is a different thing (paid flash deals).
  // Each row carries its own next/cycle so the daily sweep can roll it forward
  // without needing the store list, exactly as push_subs.stores does.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS tg_restock_subs (chat_id TEXT NOT NULL, store_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', next TEXT NOT NULL, cycle INTEGER NOT NULL DEFAULT 7, created TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (chat_id, store_id))"
  ).run();
  // flash_deals predates its per-deal approval token. Same try/catch idiom as
  // the promos and instagram_ads ALTERs (SQLite has no ADD COLUMN IF NOT EXISTS).
  try {
    await env.DB.prepare(
      "ALTER TABLE flash_deals ADD COLUMN token TEXT NOT NULL DEFAULT ''"
    ).run();
  } catch {}
  // Instagram advertisements awaiting the owner's approval. Nothing here ever
  // publishes on its own: a row reaches 'published' only after a human opens
  // the approve link, which is the whole point of the queue. The image is
  // rendered by a GitHub Action (Workers cannot rasterize) at a path derived
  // from the id, so no callback is needed to learn where it landed.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS instagram_ads (id TEXT PRIMARY KEY, store_id TEXT NOT NULL, ad_text TEXT NOT NULL, tier TEXT NOT NULL DEFAULT '', image_path TEXT NOT NULL, caption_path TEXT NOT NULL, token TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created TEXT NOT NULL DEFAULT (datetime('now')), decided TEXT)"
  ).run();
  // Older rows predate the per-ad token. Same try/catch shape as the promos
  // ALTER above (SQLite has no ADD COLUMN IF NOT EXISTS), deliberately, rather
  // than a second idiom for the same job: the version written as
  // `.run().catch(() => {} ).run()` carried a stray second .run(), which made
  // ensureSchema throw TypeError on every call and took every D1-backed route
  // down with HTTP 500 until it was found.
  try {
    await env.DB.prepare(
      "ALTER TABLE instagram_ads ADD COLUMN token TEXT NOT NULL DEFAULT ''"
    ).run();
  } catch {}
  // Crowdsourced moderation (Feature 6). A web-submitted correction sits as a
  // 'draft' (no contributor identity yet — the web app has no login) until
  // claimed by whoever opens the Telegram deep link, which is the first
  // moment a real chat id exists for it.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS pending_edits (id TEXT PRIMARY KEY, store_id TEXT NOT NULL, updates TEXT NOT NULL, contributor_chat_id TEXT, status TEXT NOT NULL DEFAULT 'draft', created TEXT NOT NULL DEFAULT (datetime('now')))"
  ).run();
  // Points earned by approved edits. >= TRUSTED_POINTS bypasses moderation.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS contributors (chat_id TEXT PRIMARY KEY, name TEXT, points INTEGER NOT NULL DEFAULT 0)"
  ).run();
  // Early-bird broadcast delay (Feature 6): a flash-deal alert queued here
  // for a non-trusted subscriber, sent by the */5 cron once send_at passes.
  // Trusted subscribers skip this table entirely — see broadcastFlashDeal().
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS pending_broadcasts (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, text TEXT NOT NULL, send_at TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0)"
  ).run();
  // Crowdsourced restock confirmations. `fp` is a salted hash of
  // (store, date, client IP) — see reportFingerprint(): it makes one report
  // per person per store per day idempotent without storing an IP or handing
  // the browser a device id it would otherwise have to keep.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS restock_reports (fp TEXT PRIMARY KEY, store_id TEXT NOT NULL, report_date TEXT NOT NULL, created TEXT NOT NULL DEFAULT (datetime('now')))"
  ).run();
  // Which (store, date) pairs already went to the map, so the 3rd and 50th
  // report don't re-dispatch what the 2nd already published.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS restock_published (store_id TEXT NOT NULL, report_date TEXT NOT NULL, created TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (store_id, report_date))"
  ).run();
  // Community submissions awaiting the owner's ✅/❌ in Telegram. One table for
  // all three kinds ('contribution' | 'owner' | 'claim') because the lifecycle
  // is identical — only what approval *does* differs (see /submit/approve).
  // `payload` is the raw JSON the app sent; the issue body is rendered from it
  // on approval rather than accepted from the client, so nobody can post
  // arbitrary markdown into the repo.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY, kind TEXT NOT NULL, store_id TEXT, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', issue_url TEXT, pin TEXT, created TEXT NOT NULL DEFAULT (datetime('now')))"
  ).run();
  // Daily unique visitors. One row per (day, visitor) — see visitorId() for why
  // the id is a day-scoped hash and not a cookie. The events table cannot answer
  // "how many people", only "how many taps", because it stores no identity at
  // all; this is the smallest addition that makes the difference countable.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS visits (day TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (day, vid))"
  ).run();
  // The usage-metrics table the root POST writes to. It was created by hand when
  // the collector shipped and never added here, so it worked only because that
  // one manual command had been run: recreate the D1 database and every beacon
  // would 500 with nothing in the code to explain why.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, day TEXT NOT NULL, type TEXT NOT NULL, key TEXT, lang TEXT)"
  ).run();
  // Барахолка listings (docs/MARKET.md). This table lives here rather than in
  // the bot Worker because the bot has no D1 binding at all — it reaches this
  // Worker over the METRICS service binding, which is also the only way it can:
  // a Worker fetching another Worker on the same zone by its public URL gets
  // 404 / error 1042.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS listings (id TEXT PRIMARY KEY, seller_id TEXT NOT NULL, seller_username TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL, price_uah INTEGER NOT NULL, size TEXT, condition TEXT, area TEXT, photo_ids TEXT NOT NULL, status TEXT NOT NULL, channel_msg_id INTEGER, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, nudged_at TEXT, ig_ok INTEGER, city TEXT NOT NULL DEFAULT 'lviv', ships_nationwide INTEGER NOT NULL DEFAULT 0, carriers TEXT, cod INTEGER, reports_cleared_at TEXT)"
  ).run();
  // The sweep runs every five minutes and asks exactly one question — which
  // live listings are due — so it gets the index that answers it. Without this
  // it is a full scan of every listing ever made, every five minutes, forever.
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS idx_listings_due ON listings (status, expires_at)"
  ).run();
  // `src` (where the visitor arrived from) was added after this table already
  // existed in production, so CREATE TABLE above will not add it — an ALTER
  // must, and it throws harmlessly once the column is there. Same shape as the
  // promos.cust_id migration.
  try { await env.DB.prepare('ALTER TABLE events ADD COLUMN src TEXT').run(); } catch {}
  // `ig_ok` records that the seller was told, at the moment they published,
  // that the listing also goes to Instagram. It is deliberately a stored fact
  // rather than a config flag: rows created before the wizard said so have no
  // 1 in this column and can never be mirrored, however the code later
  // changes. Same migration shape as events.src above.
  try { await env.DB.prepare('ALTER TABLE listings ADD COLUMN ig_ok INTEGER').run(); } catch {}
  // Nationwide shipping (docs/MARKET.md, "Shipping"). Same idempotent-ALTER
  // shape. Every listing made before these columns existed was made in Lviv —
  // the bot only ever served Lviv then — so the DEFAULT is the backfill: SQLite
  // fills it into every existing row as the column is added, in one statement,
  // and an old row reads as "Lviv, no shipping", which is exactly what it was.
  // carriers is a JSON array of LISTING_CARRIERS codes, NULL when not shipping;
  // cod is 1/0 when shipping, NULL when not. reports_cleared_at is set when an
  // admin restores a listing that complaints hid, so only newer complaints count.
  try { await env.DB.prepare("ALTER TABLE listings ADD COLUMN city TEXT NOT NULL DEFAULT 'lviv'").run(); } catch {}
  try { await env.DB.prepare('ALTER TABLE listings ADD COLUMN ships_nationwide INTEGER NOT NULL DEFAULT 0').run(); } catch {}
  try { await env.DB.prepare('ALTER TABLE listings ADD COLUMN carriers TEXT').run(); } catch {}
  try { await env.DB.prepare('ALTER TABLE listings ADD COLUMN cod INTEGER').run(); } catch {}
  try { await env.DB.prepare('ALTER TABLE listings ADD COLUMN reports_cleared_at TEXT').run(); } catch {}
  // Buyer browsing asks "live listings in this city" — after the ALTERs, since
  // on an existing database the column only exists once they have run.
  await env.DB.prepare(
    "CREATE INDEX IF NOT EXISTS idx_listings_city ON listings (status, city)"
  ).run();
  // One row per (listing, person) — the primary key is what makes "three
  // reports from distinct users" true: a second tap by the same person is a
  // no-op, not a second vote.
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS listing_reports (listing_id TEXT NOT NULL, reporter_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (listing_id, reporter_id))"
  ).run();
  // Today's prices as a chain published them on its own Telegram channel (see
  // worker/chain-feed.mjs and refreshChainFeed below). One row per chain, always
  // overwritten, never accumulated — this is a cache of one day's fact, not a
  // history. `checked` spaces out the polling and `alerted` keeps the drift
  // alarm to once a day; both are written even when a poll finds nothing, which
  // is why they live here rather than being derived from `updated`.
  // The payments ledger — one row per payment, any provider. See claimPayment().
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS payments (id TEXT PRIMARY KEY, provider TEXT NOT NULL, kind TEXT NOT NULL, store_id TEXT NOT NULL, intent TEXT NOT NULL DEFAULT '{}', text TEXT, amount INTEGER, email TEXT, status TEXT NOT NULL DEFAULT 'created', created TEXT NOT NULL DEFAULT (datetime('now')), paid TEXT)"
  ).run();
  await env.DB.prepare(
    "CREATE TABLE IF NOT EXISTS chain_feed (chain TEXT PRIMARY KEY, post_id INTEGER, day TEXT, prices TEXT, raw TEXT, checked TEXT, alerted TEXT, updated TEXT NOT NULL DEFAULT (datetime('now')))"
  ).run();
  // Today's chain-wide promotion, when the chain posts one ("знижки від 10% до
  // 30%"). Kept apart from `prices` and dated on its own, because it comes from a
  // different post and a day can have either without the other.
  try { await env.DB.prepare('ALTER TABLE chain_feed ADD COLUMN promo TEXT').run(); } catch {}
  try { await env.DB.prepare('ALTER TABLE chain_feed ADD COLUMN promo_day TEXT').run(); } catch {}
  _schemaReady = true;
}

// ── Барахолка: the listings store (docs/MARKET.md) ───────────────────────────
// The bot collects listings and publishes approved ones; this Worker owns the
// data and the clock. Nothing here touches money — there is none in the design.
const LISTING_TTL_DAYS = 30;   // a listing removes itself after this
const LISTING_NUDGE_DAYS = 25; // "ще актуально?" this many days in
const LISTING_SOLD_GRACE_DAYS = 1; // a sold post lingers this long, marked, then goes
// hidden: taken off the feed by LISTING_REPORT_HIDE_AT complaints, waiting for
// the admin. removed: the admin took it down after complaints.
const LISTING_STATUSES = new Set(['pending', 'live', 'sold', 'expired', 'rejected', 'hidden', 'removed']);
// Shipping is the seller's own arrangement with a carrier. We record which ones
// they are willing to use and whether they accept накладений платіж — nothing
// here creates a waybill, quotes a price or touches the money.
// TODO(nova-poshta): cost estimate / branch lookup via the Nova Poshta API is
// deliberately out of scope (docs/MARKET.md, "Shipping").
const LISTING_CARRIERS = ['novaposhta', 'ukrposhta', 'meest'];
const LISTING_CITIES = new Set(CITIES.map((c) => c.slug));
const LISTING_REPORT_HIDE_AT = 3;      // distinct people, then it leaves the feed
const LISTING_NEW_SELLER_DAYS = 30;    // "новий продавець" until this old here
// Kept in step with the seven categories in docs/MARKET.md. Validated rather
// than trusted: the value reaches a channel post, and an unbounded set would
// let a caller invent a category that no reader recognises.
const LISTING_CATEGORIES = new Set(['women', 'men', 'shoes', 'kids', 'accessories', 'sport', 'other']);

const isoDaysFromNow = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

// The seller trust line. Telegram does not tell a bot how old an account is,
// so "new" is measured from the seller's first listing HERE: under
// LISTING_NEW_SELLER_DAYS, or nothing marked sold yet. `sold` counts the
// seller's own «Продано» taps — self-reported, which the card does not hide.
function trustFrom(sold, first) {
  const n = Number(sold) || 0;
  return { sold: n, is_new: n === 0 || !first || first > isoDaysFromNow(-LISTING_NEW_SELLER_DAYS) };
}
async function sellerTrust(env, sellerId) {
  const r = await env.DB.prepare(
    "SELECT COUNT(CASE WHEN status = 'sold' THEN 1 END) AS sold, MIN(created_at) AS first FROM listings WHERE seller_id = ?"
  ).bind(String(sellerId)).first();
  return trustFrom(r && r.sold, r && r.first);
}
// The listing as anyone may see it: everything on the channel card, nothing
// that is not. seller_id (a Telegram user id) and the photo file ids stay here.
function publicListing(r, trust) {
  let carriers = [];
  try { carriers = JSON.parse(r.carriers || '[]'); } catch {}
  return {
    id: r.id, category: r.category, title: r.title, price_uah: r.price_uah,
    size: r.size || null, condition: r.condition || null,
    city: r.city || 'lviv', area: r.area || null,
    ships_nationwide: r.ships_nationwide === 1, carriers: Array.isArray(carriers) ? carriers : [],
    cod: r.ships_nationwide === 1 ? r.cod === 1 : null,
    seller_username: r.seller_username, channel_msg_id: r.channel_msg_id || null,
    created_at: r.created_at, trust: trust || null,
  };
}

// ── Store promotions ─────────────────────────────────────────────────────────
// The rate card (docs/ADVERTISING.md) in kopiyky, keyed by tier+cadence. A
// purchase (GET /promote → LiqPay) carries the store id in the prepared payment;
// the signed callback writes/expires the promo in D1; the app reads the live set
// from GET /promos and renders the gold pin/badge/offer. Must agree with
// PROMO_PLANS in index.html — scripts/check-payments.mjs checks it.
const PROMO_AMOUNTS = {
  verified_monthly:   25000, verified_annual:   250000,
  featured_monthly:   60000, featured_annual:   600000,
  spotlight_monthly: 120000, spotlight_annual: 1200000,
};
const PROMO_TIERS = new Set(['verified', 'featured', 'spotlight']);
const PROMO_CADENCES = new Set(['monthly', 'annual', 'run1', 'run7', 'run30']);

// Ad-hoc runs: pay once for a fixed window, no subscription and nothing to cancel.
// A 30-day run costs the same as one month, a 7-day run a third. Kopiyky.
const PROMO_RUNS = {
  verified_run1:   {  amount:  5000, days: 1  },
  verified_run7:   {  amount: 10000, days: 7  },
  verified_run30:  {  amount: 25000, days: 30 },
  featured_run1:   {  amount: 10000, days: 1  },
  featured_run7:   {  amount: 20000, days: 7  },
  featured_run30:  {  amount: 60000, days: 30 },
  spotlight_run1:  {  amount: 20000, days: 1  },
  spotlight_run7:  {  amount: 40000, days: 7  },
  spotlight_run30: { amount: 120000, days: 30 },
};
const isRun = (c) => c === 'run1' || c === 'run7' || c === 'run30';

// À la carte one-offs. These are *orders*, not placements: the app has no surface to
// render them into (the poster is physical, deal-of-week and sponsored push are not
// built), so the purchase is recorded for the owner to fulfil by hand. Kopiyky.
const ORDER_ITEMS = {
  deal:   { amount: 30000, label: 'Deal of the week' },
  poster: { amount: 15000, label: 'Poster placement' },
  push:   { amount: 40000, label: 'Sponsored push' },
};

// The shopper-facing offer line ("-10% з застосунком"). It is typed in the app
// and held with the prepared payment, so only a completed payment makes it
// public. Cleaned on the way in — angle brackets stripped, whitespace
// collapsed, length capped — and escaped again on render.
const OFFER_MAX = 48;
// Read a free-text field off a completed Stripe Checkout Session. Kept for the
// webhook, which still processes events for purchases made through Stripe
// (none are sold through it any more — see docs/STRIPE_RETIREMENT.md).
function readCustomField(o, key) {
  const list = (o && o.custom_fields) || [];
  for (const f of list) if (f && f.key === key) return (f.text && f.text.value) || '';
  return '';
}
function cleanText(raw, max) {
  const s = String(raw || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  return s.slice(0, max || OFFER_MAX);
}
function cleanOffer(raw) { return cleanText(raw, OFFER_MAX); }
// A contact address, shape-checked only. Anything else is dropped rather than
// stored, since it is shown to the owner as the way to reach the buyer.
function cleanEmail(raw) {
  const s = String(raw || '').trim().slice(0, 120);
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s) ? s : '';
}

// ── Flash deals (Feature 4) ──────────────────────────────────────────────────
// A short-lived sale, not a placement tier: pay once for a 3h/24h window, the
// deal text goes live immediately, and it self-expires (the app hides it
// client-side once `expires_at` passes — see index.html).
const FLASH_DEAL_TIERS = {
  '3h':        { amount: 3000,  hours: 3,  alert: false, label: 'Flash deal — 3 hours' },
  '24h':       { amount: 6000,  hours: 24, alert: false, label: 'Flash deal — 24 hours' },
  '24h_alert': { amount: 12000, hours: 24, alert: true,  label: 'Flash deal — 24 hours + Telegram alert' },
};
const DEAL_MAX = 120;

// Mirrors scripts/patch-store.js's dispatchMapPatch() — see that file's
// comment for why this is reimplemented rather than imported (node:fs isn't
// portable to the Workers runtime). A flash deal needs its own GH_PAT on
// this Worker (separate from the bot Worker's copy of the same secret).
async function dispatchMapPatch(env, storeId, updates) {
  if (!env.GH_PAT) throw new Error('GH_PAT not configured');
  const res = await fetch('https://api.github.com/repos/anonymouspartner/lviv-secondhand/dispatches', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GH_PAT}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'lviv-secondhand-worker',
    },
    body: JSON.stringify({ event_type: 'update_map_data', client_payload: { store_id: storeId, updates } }),
  });
  if (res.status !== 204) throw new Error(`dispatch failed: ${res.status}`);
}

// Fields a contribution is allowed to patch. Still excludes id, which is the
// store's identity and can never be reassigned. lat/lng are included: a pin in
// the wrong place is one of the commonest faults on this map — c37 sat 240 m
// from its door, c21 was on the wrong unit of a strip — and correcting an
// address without being able to move the marker fixes the half nobody navigates
// by. The approval message shows how far a pin moves, so a slip is visible
// before it ships. Listing fields out means a new one added to the edit form
// doesn't silently become auto-appliable.
const AUTO_PATCH_FIELDS = [
  'name', 'addressEn', 'address', 'phone', 'pricing', 'cycle',
  'dailyDrop', 'restockDay', 'restock_date', 'note', 'hours', 'lat', 'lng',
];

// Turns an approved contribution's corrections into one batch. Conservative
// about *which fields* may be carried, not about whether each value is right —
// that judgment was made when the moderator read the itemised list and tapped
// approve.
function contributionPatches(payload) {
  const list = Array.isArray(payload && payload.overrideList) ? payload.overrideList.slice(0, 200) : [];
  const patches = [];
  for (const o of list) {
    if (!o || typeof o.id !== 'string' || !/^[a-z0-9]{1,12}$/i.test(o.id)) continue;
    const changes = o.changes && typeof o.changes === 'object' ? o.changes : {};
    const updates = {};
    for (const k of AUTO_PATCH_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(changes, k)) updates[k] = changes[k];
    }
    if (Object.keys(updates).length) patches.push({ store_id: o.id, updates });
  }
  return patches;
}

// Stores proposed for addition, trimmed to the fields stores.json holds. The
// applier still refuses anything landing within 60 m of an existing pin — a
// duplicate store is corrupt data rather than a correction, and it is the one
// failure this map keeps hitting — so this only filters fields.
function contributionAdds(payload) {
  const list = Array.isArray(payload && payload.custom) ? payload.custom.slice(0, 50) : [];
  return list.map((c) => {
    const out = { name: String((c && c.name) || '').slice(0, 120), lat: Number(c && c.lat), lng: Number(c && c.lng) };
    for (const k of ['address', 'addressEn', 'phone', 'pricing', 'cycle', 'note', 'hours', 'restockDay', 'restock_date', 'dailyDrop']) {
      if (c && c[k] !== undefined && c[k] !== null && c[k] !== '') out[k] = c[k];
    }
    return out;
  }).filter((c) => c.name);
}

// Ids proposed for removal. The moderator saw every one of these by name in the
// approval message, which is what makes removing them on one tap defensible.
function contributionRemoves(payload) {
  const list = Array.isArray(payload && payload.removed) ? payload.removed.slice(0, 50) : [];
  return list.map((r) => r && r.id).filter((id) => typeof id === 'string' && /^[a-z0-9]{1,12}$/i.test(id));
}

async function dispatchContribution(env, body) {
  if (!env.GH_PAT) throw new Error('GH_PAT not configured');
  const res = await fetch('https://api.github.com/repos/anonymouspartner/lviv-secondhand/dispatches', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GH_PAT}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'lviv-secondhand-worker',
    },
    body: JSON.stringify({ event_type: 'update_map_data', client_payload: body }),
  });
  if (res.status !== 204) throw new Error(`dispatch failed: ${res.status}`);
}

// Same GitHub dispatch mechanism as dispatchMapPatch, different event. Split
// rather than parameterised because the two carry unrelated payloads and are
// consumed by different workflows; folding them together would only hide which
// one a caller meant.
async function dispatchGitHub(env, eventType, payload) {
  if (!env.GH_PAT) throw new Error('GH_PAT not configured');
  const res = await fetch('https://api.github.com/repos/anonymouspartner/lviv-secondhand/dispatches', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GH_PAT}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'lviv-secondhand-worker',
    },
    body: JSON.stringify({ event_type: eventType, client_payload: payload }),
  });
  if (res.status !== 204) throw new Error(`dispatch ${eventType} failed: ${res.status}`);
}

// Queues one paid advertisement for the owner's approval. Returns the row id.
//
// Both artefacts live at paths derived from the id and are written by the
// GitHub Action, which has stores.json and so can name the shop properly — this
// Worker only knows store ids. Committing the caption beside the image is what
// makes "you approve exactly what publishes" true: the Telegram message quotes
// that file, and the publish step reads the same file back.
// Creates the queue row and its approval token. Split out from
// queueInstagramAd so the hand-run test path (POST /api/ad/register) can make a
// real, approvable row without also firing the render dispatch it is already
// inside of.
//
// The token is what authorises approval, INSTEAD of ADMIN_KEY. The approval link
// travels through Telegram, where it is screenshot, forwarded and stored on
// someone else's servers — so it must not carry a credential that also opens
// /orders (buyer emails), /admin/test and every other admin route. A leaked
// token approves one already-known ad and nothing else.
async function createAdRow(env, { storeId, text, tier }) {
  await ensureSchema(env);
  const id = 'ad_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const token = newToken();
  const imagePath = `marketing/instagram/ads/${id}.jpg`;
  const captionPath = `marketing/instagram/ads/${id}.txt`;
  await env.DB.prepare(
    'INSERT INTO instagram_ads (id, store_id, ad_text, tier, image_path, caption_path, token, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, storeId, text, tier || '', imagePath, captionPath, token, 'pending').run();
  return { id, token, imagePath, captionPath };
}

// One generator for every approval token, so a second call site cannot quietly
// ship a weaker one. 160 bits of crypto randomness, hex, no separators.
function newToken() {
  return crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 8);
}

// Length-independent comparison. The token is 128+ bits of randomness so
// guessing is not the threat, but comparing secrets in constant time costs
// nothing and removes the question.
function safeEqual(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

async function queueInstagramAd(env, { storeId, text, tier }) {
  const { id, token, imagePath, captionPath } = await createAdRow(env, { storeId, text, tier });
  // The Action renders, commits, waits for Pages, then messages the owner with
  // the approve/reject links below. It publishes nothing.
  await dispatchGitHub(env, 'instagram_ad', {
    ad_id: id, store_id: storeId, text, tier: tier || '',
    image_path: imagePath, caption_path: captionPath, token,
  });
  return id;
}

// Stripe renders its hosted checkout in the buyer's browser locale unless told
// otherwise, so the app passes its own language through. Stripe has NO Ukrainian
// locale -- sending 'uk' is rejected outright and the session fails to create, which
// broke checkout for the app's default language. Ukrainian therefore maps to 'auto'
// (Stripe's own detection -- the best available), and only locales Stripe actually
// supports are ever sent verbatim.
const STRIPE_LOCALES = new Set(['auto', 'bg', 'cs', 'da', 'de', 'el', 'en', 'en-GB', 'es', 'es-419',
  'et', 'fi', 'fil', 'fr', 'fr-CA', 'hr', 'hu', 'id', 'it', 'ja', 'ko', 'lt', 'lv', 'ms', 'mt',
  'nb', 'nl', 'pl', 'pt', 'pt-BR', 'ro', 'ru', 'sk', 'sl', 'sv', 'th', 'tr', 'vi', 'zh', 'zh-HK', 'zh-TW']);
const stripeLocale = (v) => (STRIPE_LOCALES.has(v) ? v : 'auto');

// ── Owner notification ───────────────────────────────────────────────────────
// An à la carte extra is delivered by hand, so a silent sale is a missed one. Ping
// the owner on Telegram the moment money lands. Inert without BOT_TOKEN + OWNER_ID,
// and never allowed to affect the webhook: it is fired through waitUntil so Stripe's
// response is not held up, and any failure is swallowed (Stripe would otherwise retry
// a delivery whose order row was already written).
function tgNotify(env, ctx, text) {
  if (!env.BOT_TOKEN || !env.OWNER_ID) return;
  const p = fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // No parse_mode: the body carries buyer-supplied text, and plain text cannot be
    // made to render as markup.
    body: JSON.stringify({ chat_id: env.OWNER_ID, text, disable_web_page_preview: true }),
  }).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
}
// Same as tgNotify but to an arbitrary chat id — used to broadcast a flash
// deal to a store's Telegram subscribers (store_subs). Same no-parse_mode
// reasoning: the deal text is buyer-supplied.
function tgSend(env, chatId, text) {
  if (!env.BOT_TOKEN) return Promise.resolve();
  return fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  }).catch(() => {});
}
const uah = (kop) => (kop == null ? '?' : '₴' + (kop / 100).toLocaleString('uk-UA'));
const storeLink = (id) => `${appUrlFor(id)}?store=${encodeURIComponent(id)}`;
// Links in messages the bot sends to subscribers (flash deals, restock alerts)
// carry src=tgbot like every other bot message (docs/ATTRIBUTION.md). Owner
// pings keep the bare storeLink: the owner's own taps are not a channel.
const subscriberLink = (link) => withSrc(link, SRC.tgbot);

// ── Customer-portal readiness ────────────────────────────────────────────────
// /billing only reaches Stripe once a real subscription exists, so before the first
// sale there is no way to tell a working setup from a key missing Billing Portal
// Sessions or a portal configuration that was never saved. Ask Stripe with a customer
// id that cannot exist: nothing is created, and the error names the problem.
const PORTAL_HINTS = {
  key_missing_permission: 'Add "Billing Portal Sessions: Write" to the restricted key at dashboard.stripe.com/apikeys',
  portal_not_configured:  'Save a portal configuration at dashboard.stripe.com/settings/billing/portal',
  ready:                  'Manage billing will work as soon as a store has an active subscription',
  no_stripe_key:          'STRIPE_API_KEY is not set on this Worker',
};
async function probePortal(env) {
  if (!env.STRIPE_API_KEY) return { state: 'no_stripe_key', status: 0, msg: '' };
  const form = new URLSearchParams();
  form.set('customer', 'cus_lvivSelfTestNoSuchCustomer');
  form.set('return_url', APP_URL);
  try {
    const res = await fetch('https://api.stripe.com/v1/billing_portal/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.STRIPE_API_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    const msg = (data && data.error && data.error.message) || '';
    let state = 'unknown';
    if (res.ok) state = 'ready';                                   // shouldn't happen, but harmless
    else if (res.status === 403 || /permission|not permitted/i.test(msg)) state = 'key_missing_permission';
    else if (/configuration/i.test(msg)) state = 'portal_not_configured';
    else if (/no such customer|resource_missing/i.test(msg)) state = 'ready';
    return { state, status: res.status, msg };
  } catch { return { state: 'fetch_failed', status: 0, msg: '' }; }
}
// Verify Stripe's `Stripe-Signature` header (HMAC-SHA256 over `${t}.${payload}`).
async function verifyStripeSig(payload, header, secret) {
  const parts = {};
  for (const kv of String(header).split(',')) { const i = kv.indexOf('='); if (i > 0) parts[kv.slice(0, i)] = kv.slice(i + 1); }
  const t = parts.t, v1 = parts.v1;
  if (!t || !v1) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false; // reject >5 min skew (replay)
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${payload}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (hex.length !== v1.length) return false;
  let diff = 0; for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ v1.charCodeAt(i);
  return diff === 0;
}

// ── Field-scout "bounty" token (see docs/FIELD_AGENT.md agent_mode flow) ──
// Signs a short, self-contained, tamper-evident token identifying a store —
// `storeId.expBase36.mac` — small enough to fit inside Telegram's 64-character
// /start deep-link payload limit (a truncated 6-byte MAC keeps it short; this
// only ever pre-fills a suggestion an agent still confirms field-by-field via
// Telegram's own keyboard flow, so a short MAC is an acceptable trade-off).
// The bot Worker verifies it with the *same* BOUNTY_SECRET — see
// telegram-bot/worker.js's verifyBountyToken().
const BOUNTY_TOKEN_TTL_MIN = 30;
const TG_BOT_USERNAME = 'Secondhandlvivbot';

function b64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signBountyToken(env, storeId) {
  const expB36 = Math.floor(Date.now() / 60000 + BOUNTY_TOKEN_TTL_MIN).toString(36);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.BOUNTY_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${storeId}.${expB36}`));
  const mac = b64url(new Uint8Array(sig).slice(0, 6));
  return `${storeId}.${expB36}.${mac}`;
}

// ── Payments: one fulfilment path for every provider ─────────────────────────
// Each payment provider has its own event shape. An adapter (stripePayment()
// below; LiqPay's in docs/FOP.md §3) turns one into a normalised payment:
//
//   { id, provider, kind: 'promo' | 'order' | 'flashDeal', storeId,
//     tier, cadence, item, pin, text, amount (kopiyky), currency, email,
//     subRef, custRef }
//
// and from there every provider takes the same road: claimPayment() records
// it exactly once, fulfil() delivers it. Renewals and cancellations of a
// subscription go through renewPromo()/cancelPromo() by the provider's
// subscription reference. So promotions, orders, flash deals, the owner's
// Telegram pings and the Instagram queue behave identically whichever provider
// took the money.

// The payments table is the ledger: one row per payment, keyed by the
// provider's own id for it. A provider that cannot carry free text through its
// checkout (LiqPay) writes the row as 'created' — with the offer line or deal
// text — before redirecting, and the paid event flips it; Stripe carries the
// text itself, so its row is first written already 'paid'. Either way the
// row's existence in 'paid' is what makes fulfilment happen once: providers
// redeliver events, and without this a redelivered purchase pinged the owner
// again and queued a second Instagram ad.
const changed = (r) => !!(r && r.meta && r.meta.changes > 0);
const INTENT_KEYS = ['tier', 'cadence', 'item', 'pin', 'subRef', 'custRef', 'currency'];

// Returns the payment to fulfil, or null when it was already fulfilled.
//
// A row can be claimed from three states: 'created' (prepared before checkout,
// waiting for money), 'failed' (an earlier attempt on the same checkout was
// declined, and the buyer then paid with another card), and 'fulfil_failed'
// (the money arrived but delivery threw — see fulfilOnce(); the provider's
// redelivery, or a second /paid, retries it). Only 'paid' is final.
async function claimPayment(env, pay) {
  const flipped = await env.DB.prepare(
    "UPDATE payments SET status = 'paid', paid = datetime('now') WHERE id = ? AND status IN ('created', 'failed', 'fulfil_failed')"
  ).bind(pay.id).run();
  if (changed(flipped)) {
    // Prepared before checkout: what the buyer chose and wrote lives in the
    // row; the provider's event adds only what it alone knows.
    const row = await env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(pay.id).first();
    let intent = {};
    try { intent = JSON.parse((row && row.intent) || '{}'); } catch {}
    const stored = { kind: row.kind, storeId: row.store_id, text: row.text, amount: row.amount, email: row.email, ...intent };
    const fresh = Object.fromEntries(Object.entries(pay).filter(([, v]) => v != null && v !== ''));
    return { ...stored, ...fresh };
  }
  // Already recorded and already paid: a redelivery, or a second /paid. Nothing
  // to fulfil, and only a payment never seen before may be written below.
  const seen = await env.DB.prepare('SELECT status FROM payments WHERE id = ?').bind(pay.id).first();
  if (seen) return null;
  const intent = {};
  for (const k of INTENT_KEYS) if (pay[k] != null) intent[k] = pay[k];
  const inserted = await env.DB.prepare(
    "INSERT INTO payments (id, provider, kind, store_id, intent, text, amount, email, status, created, paid) " +
    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid', datetime('now'), datetime('now')) ON CONFLICT(id) DO NOTHING"
  ).bind(pay.id, pay.provider, pay.kind, pay.storeId, JSON.stringify(intent), pay.text || null,
    pay.amount == null ? null : pay.amount, pay.email || null).run();
  return changed(inserted) ? pay : null;
}

// Deliver a claimed payment, and if delivery throws, put the row where a retry
// can claim it again ('fulfil_failed') and tell the owner — then rethrow, so
// the webhook answers 5xx and the provider redelivers. Without this, a payment
// marked 'paid' whose delivery failed was paid-for and silently undelivered,
// with nothing left that could retry it.
async function fulfilOnce(env, ctx, pay) {
  try {
    await fulfil(env, ctx, pay);
  } catch (e) {
    try { await env.DB.prepare("UPDATE payments SET status = 'fulfil_failed' WHERE id = ?").bind(pay.id).run(); } catch {}
    tgNotify(env, ctx,
      `⚠️ PAID BUT NOT DELIVERED — will retry\n\n` +
      `Payment: ${pay.id} (${pay.provider})\nStore: ${pay.storeId}\nWhat:  ${pay.kind}${pay.tier ? ' · ' + pay.tier : ''}${pay.item ? ' · ' + pay.item : ''}\n` +
      `Error: ${String((e && e.message) || e).slice(0, 200)}\n\n` +
      (pay.provider === 'invoice'
        ? 'Send /paid again to retry.'
        : 'The payment provider will redeliver the event and it will be retried. If this repeats, deliver it by hand.'));
    throw e;
  }
}

// Deliver a paid, claimed payment.
async function fulfil(env, ctx, pay) {
  if (pay.kind === 'order') return fulfilOrder(env, ctx, pay);
  if (pay.kind === 'flashDeal') return fulfilFlashDeal(env, ctx, pay);
  if (pay.kind === 'promo') return fulfilPromo(env, ctx, pay);
}

// À la carte purchases are orders for the owner to fulfil, not placements.
async function fulfilOrder(env, ctx, pay) {
  const note = cleanOffer(pay.text) || null;
  await env.DB.prepare(
    "INSERT INTO orders (id, store_id, item, amount, currency, email, note, status, created) VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', datetime('now')) " +
    'ON CONFLICT(id) DO NOTHING'
  ).bind(pay.id, pay.storeId, pay.item, pay.amount == null ? null : pay.amount, pay.currency || null, pay.email || null, note).run();
  tgNotify(env, ctx,
    `🧾 NEW ORDER — you need to fulfil this\n\n` +
    `Item:  ${ORDER_ITEMS[pay.item].label}\n` +
    `Store: ${pay.storeId}\n` +
    `Paid:  ${uah(pay.amount)}\n` +
    `Email: ${pay.email || '—'}\n` +
    (note ? `Note:  ${note}\n` : '') +
    `\n${storeLink(pay.storeId)}`);
}

const PROMO_GRACE_DAYS = (cad) => (cad === 'annual' ? 372 : 34); // period + a few days' grace

async function fulfilPromo(env, ctx, pay) {
  const { storeId, tier } = pay;
  const cadence = PROMO_CADENCES.has(pay.cadence) ? pay.cadence : 'monthly';
  // Re-clean rather than trusting the round-trip: the text came back from a
  // provider, and could have been set by any caller holding the key.
  const offer = cleanOffer(pay.text) || null;
  // A run ends exactly when it was bought to end; a subscription runs to the next
  // invoice plus a few days' grace. A run has no subscription, so no portal either.
  const run = PROMO_RUNS[`${tier}_${cadence}`];
  const until = addDaysStr(kyivDateStr(), run ? run.days : PROMO_GRACE_DAYS(cadence));
  // A store has one placement row. If it still carries a live subscription that
  // this purchase is not, overwriting the row would leave that subscription
  // charging with nothing left to renew — the store would pay twice. Say so.
  const prev = await env.DB.prepare("SELECT sub_id, until FROM promos WHERE store_id = ? AND status = 'active'").bind(storeId).first();
  if (prev && prev.sub_id && prev.sub_id !== (pay.subRef || null) && prev.until >= kyivDateStr()) {
    tgNotify(env, ctx,
      `⚠️ ${storeId} still has a subscription (${prev.sub_id}) that this purchase replaces.\n\n` +
      `Cancel it in ${prev.sub_id.startsWith('lp_') ? 'LiqPay (order ' + prev.sub_id + ')' : 'Stripe'}, or the store will be charged twice.`);
  }
  await env.DB.prepare(
    "INSERT INTO promos (store_id, tier, offer, until, sub_id, cadence, cust_id, status, updated) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', datetime('now')) " +
    "ON CONFLICT(store_id) DO UPDATE SET tier=excluded.tier, offer=excluded.offer, until=excluded.until, sub_id=excluded.sub_id, cadence=excluded.cadence, cust_id=excluded.cust_id, status='active', updated=datetime('now')"
  ).bind(storeId, tier, offer, until, pay.subRef || null, cadence, run ? null : (pay.custRef || null)).run();
  // A paid tier also queues an Instagram advertisement — on PURCHASE only.
  //
  // Deliberately not on renewal (renewPromo, below). A subscription bills
  // every month, so queueing there would hand you one approval per paying
  // store per month, forever, each showing the same offer the last one did.
  // That is a chore rather than a feature, and recurring presence is what the
  // weekly deals post already provides.
  //
  // And only when the store supplied an offer line. It is optional at
  // checkout, and inventing copy for someone else's paid advertisement is not
  // ours to do — so a tier bought without one gets the on-map placement it
  // paid for, and the notification below says why no ad appeared.
  if (offer) {
    ctx.waitUntil(
      queueInstagramAd(env, { storeId, text: offer, tier })
        .catch((e) => tgNotify(env, ctx, `⚠️ Could not queue the Instagram ad for ${storeId}: ${e.message}`))
    );
  }
  // A promotion fulfils itself on the map, so this is mostly information —
  // except Spotlight, whose deal-of-the-week slot and Telegram mention are
  // arranged by hand (offer §3.2, §6.6).
  const handWork = tier === 'spotlight'
    ? `\n🖐 Spotlight — to do by hand during the paid period: put the store in the deal-of-the-week post, and mention it in the Telegram bot/channel.\n`
    : '';
  tgNotify(env, ctx,
    (handWork ? `💸 PROMOTION PAID — live on the map, plus work for you\n\n` : `💸 PROMOTION PAID — already live, nothing to do\n\n`) +
    `Store: ${storeId}\n` +
    `Plan:  ${tier} · ${run ? run.days + '-day run' : cadence}\n` +
    `Paid:  ${uah(pay.amount)}\n` +
    (offer ? `Offer: ${offer}\n` : '') +
    `Until: ${until}\n` +
    handWork +
    (offer
      ? `\n📣 An Instagram ad is being prepared — you'll get it here to approve.`
      : `\n📣 No Instagram ad: this purchase carried no offer line. Ask the store for one and queue it by hand (Actions → Queue an Instagram ad).`) +
    `\n\n${storeLink(storeId)}`);
}

// Renewal: extends the placement, queues no advertisement. See the comment in
// fulfilPromo for why.
//
// A LiqPay charge that renews nothing means a store is being billed for a
// placement that no longer exists — the subscription was replaced, refunded or
// ended here but is still alive at LiqPay. That is money to give back, so the
// owner is told rather than the charge being dropped. Not for Stripe: the Stripe
// account is shared with another product (Capybara), whose subscription
// invoices reach this webhook too and are rightly matched by nothing here.
async function renewPromo(env, ctx, subRef) {
  if (!subRef) return;
  const row = await env.DB.prepare('SELECT cadence FROM promos WHERE sub_id = ?').bind(subRef).first();
  const until = addDaysStr(kyivDateStr(), PROMO_GRACE_DAYS(row && row.cadence));
  const res = await env.DB.prepare("UPDATE promos SET until = ?, status = 'active', updated = datetime('now') WHERE sub_id = ?").bind(until, subRef).run();
  if (!changed(res) && String(subRef).startsWith('lp_')) {
    tgNotify(env, ctx,
      `⚠️ A subscription was charged but matches no placement\n\n` +
      `Subscription: ${subRef}\n\n` +
      `The store paid for nothing. Cancel the subscription at the provider and refund this charge.`);
  }
}

// Take a placement down now — a Stripe subscription ending at period end, or a
// refund/chargeback.
async function cancelPromo(env, subRef) {
  if (!subRef) return;
  await env.DB.prepare("UPDATE promos SET status = 'canceled', updated = datetime('now') WHERE sub_id = ?").bind(subRef).run();
}

// The subscription stopped (the store or the owner cancelled it mid-period):
// no more renewals, but the placement keeps the time already paid for, as the
// public offer (§8.1) promises. Detaching sub_id is what stops a later stray
// charge from silently extending it — renewPromo would report that instead.
async function endSubscription(env, subRef) {
  if (!subRef) return null;
  const row = await env.DB.prepare('SELECT store_id, until FROM promos WHERE sub_id = ?').bind(subRef).first();
  await env.DB.prepare("UPDATE promos SET sub_id = NULL, updated = datetime('now') WHERE sub_id = ?").bind(subRef).run();
  return row;
}

// A flash deal (see GET /flash-deal). Unlike a promo tier, a flash deal isn't
// self-fulfilling: it only reaches the map once approved — automatically if
// the buyer supplied a PIN on file for that store, otherwise via the owner
// tapping the link in their Telegram notification (GET /flash-deal/approve).
async function fulfilFlashDeal(env, ctx, pay) {
  const { storeId, id } = pay;
  const tier = FLASH_DEAL_TIERS[pay.tier];
  const text = cleanText(pay.text, DEAL_MAX);
  if (!text) return; // required at checkout; nothing sane to publish without it
  const startsAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + tier.hours * 3600000).toISOString();

  const pin = clean(pay.pin, 4);
  const pinRow = pin ? await env.DB.prepare('SELECT pin FROM store_pins WHERE store_id = ?').bind(storeId).first() : null;
  const pinOk = !!(pinRow && pinRow.pin === pin);

  // The approval token is minted with the row, so the only copy that ever
  // leaves the Worker is the one inside the link sent to the owner.
  const dealToken = newToken();
  await env.DB.prepare(
    "INSERT INTO flash_deals (id, store_id, tier, text, alert, starts_at, expires_at, token, status, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now')) " +
    'ON CONFLICT(id) DO NOTHING'
  ).bind(id, storeId, pay.tier, text, tier.alert ? 1 : 0, startsAt, expiresAt, dealToken, pinOk ? 'auto' : 'pending').run();

  const updates = { flashDeal: { text, startsAt, expiresAt, alert: tier.alert } };
  if (pinOk) {
    try {
      await dispatchMapPatch(env, storeId, updates);
      tgNotify(env, ctx,
        `⚡ FLASH DEAL PAID — auto-published (PIN verified)\n\n` +
        `Store: ${storeId}\nText:  ${text}\nUntil: ${expiresAt}\nPaid:  ${uah(pay.amount)}\n\n${storeLink(storeId)}`);
      if (tier.alert) await broadcastFlashDeal(env, ctx, storeId, text, expiresAt);
    } catch (e) {
      tgNotify(env, ctx, `⚠️ Flash deal for ${storeId} was PIN-verified but failed to dispatch — check the map-update workflow logs.\n\n${storeLink(storeId)}`);
    }
    return;
  }

  // A paid flash deal also queues an Instagram advertisement. Queued, not
  // posted: it lands in instagram_ads as 'pending' and reaches the feed only
  // if the owner approves it, which is deliberately a separate decision from
  // approving the deal for the map — the same words can be fine on a store
  // page and wrong on a public feed.
  ctx.waitUntil(
    queueInstagramAd(env, { storeId, text, tier: 'flash' })
      .catch((e) => tgNotify(env, ctx, `⚠️ Could not queue the Instagram ad for ${storeId}: ${e.message}`))
  );

  // Per-deal token, not ADMIN_KEY. This link goes through Telegram, where it is
  // screenshot, forwarded and stored on servers we do not control — so it must
  // not carry the credential that also opens /orders (buyer email addresses),
  // /admin/test and /billing-selftest. No secret to configure, either: the
  // token exists because the row does, so the link is never missing.
  const approveLink = `${WORKER_URL}/flash-deal/approve?id=${encodeURIComponent(id)}&t=${encodeURIComponent(dealToken)}`;
  tgNotify(env, ctx,
    `⚡ FLASH DEAL PAID — needs your review before it goes live\n\n` +
    `Store: ${storeId}\nTier:  ${tier.label}\nText:  ${text}\nWould run until: ${expiresAt}\nPaid:  ${uah(pay.amount)}\n\n` +
    `Tap to approve & publish:\n${approveLink}\n\n` +
    `${storeLink(storeId)}`);
}

// ── Stripe adapter ───────────────────────────────────────────────────────────
// A completed Checkout Session → a normalised payment, or null when it is not
// one of ours. Metadata is validated here, once, because it could have been set
// by any caller holding the key, not just our own /promote, /order and
// /flash-deal.
function stripePayment(o) {
  const md = o.metadata || {};
  const storeId = o.client_reference_id || md.storeId;
  if (!storeId) return null;
  const base = {
    id: o.id, provider: 'stripe', storeId,
    amount: o.amount_total == null ? null : o.amount_total,
    currency: o.currency || null,
    email: (o.customer_details && o.customer_details.email) || null,
  };
  if (md.kind === 'flashDeal') {
    if (!FLASH_DEAL_TIERS[md.tier]) return null;
    return { ...base, kind: 'flashDeal', tier: md.tier, pin: md.pin || null, text: readCustomField(o, 'dealText') };
  }
  if (md.item) {
    if (!ORDER_ITEMS[md.item]) return null;
    return { ...base, kind: 'order', item: md.item, text: readCustomField(o, 'note') || md.note || '' };
  }
  if (!PROMO_TIERS.has(md.tier)) return null;
  return {
    ...base, kind: 'promo', tier: md.tier, cadence: md.cadence,
    text: readCustomField(o, 'offer') || md.offer || '',
    subRef: o.subscription || null, custRef: o.customer || null,
  };
}

// Apply a verified Stripe event: a purchase, a renewal, or a cancellation.
async function applyStripeEvent(env, ev, ctx) {
  const o = (ev && ev.data && ev.data.object) || {};
  const type = ev && ev.type;
  if (type === 'checkout.session.completed') {
    const pay = stripePayment(o);
    if (!pay) {
      // Not one of the Worker's own checkouts. Most are the other product on
      // this shared Stripe account (Capybara, charged in USD) and are none of
      // our business. A paid one in hryvnias, though, can only be one of this
      // site's old Payment Links, which are still live at Stripe but no longer
      // offered anywhere: someone paid and nothing was delivered.
      if (String(o.currency || '').toLowerCase() === 'uah' && o.payment_status === 'paid') {
        tgNotify(env, ctx,
          `⚠️ A STRIPE PAYMENT ARRIVED THROUGH AN OLD PAYMENT LINK\n\n` +
          `Paid:  ${uah(o.amount_total)}\nEmail: ${(o.customer_details && o.customer_details.email) || '—'}\nSession: ${o.id}\n\n` +
          `The site no longer sells through Stripe, so nothing was delivered. Arrange it by hand, or refund it in the Stripe dashboard.`);
      }
      return;
    }
    const claimed = await claimPayment(env, pay);
    if (claimed) await fulfilOnce(env, ctx, claimed);
  } else if (type === 'invoice.paid' || type === 'invoice.payment_succeeded') {
    // From API version 2025-03-31.basil the invoice no longer carries
    // `subscription`; it moved to parent.subscription_details.subscription.
    // Which shape arrives depends on the webhook endpoint's API version, so
    // read both — reading only the old one renewed nothing on a newer endpoint.
    const sd = o.parent && o.parent.subscription_details;
    await renewPromo(env, ctx, o.subscription || (sd && sd.subscription));
  } else if (type === 'customer.subscription.deleted' ||
             (type === 'customer.subscription.updated' && ['canceled', 'unpaid', 'incomplete_expired'].includes(o.status))) {
    await cancelPromo(env, o.id);
  }
}

// ── LiqPay adapter (PrivatBank) ──────────────────────────────────────────────
// The second provider behind fulfil(). Off until PAY_PROVIDER = "liqpay" and
// both keys are set; until then every checkout goes to Stripe exactly as before.
// See docs/FOP.md §3.
//
// LiqPay differs from Stripe in three ways that shape this code:
//   · Its checkout cannot collect free text, so the offer line, flash-deal text
//     and contact email are collected in the app and held in a 'created'
//     payments row. Only the paid callback flips that row, so — as with Stripe
//     — nothing the buyer wrote is published until money has moved.
//   · Its checkout is a signed form POST, not a URL, so the routes answer with
//     a tiny page that submits that form for the buyer.
//   · Amounts are hryvnias, not kopiyky. Kopiyky stay the unit everywhere
//     else; conversion happens only at the boundary, in this block.
const LIQPAY_CHECKOUT_URL = 'https://www.liqpay.ua/api/3/checkout';
const liqpayKeys = (env) => !!(env.LIQPAY_PUBLIC_KEY && env.LIQPAY_PRIVATE_KEY);
// The site sells through LiqPay only. Stripe is no longer used for new
// checkouts (docs/STRIPE_RETIREMENT.md): with PAY_PROVIDER unset, or the keys
// missing, there is simply no card checkout ('none') and the app hides the buy
// buttons — sales go by bank-transfer invoice. The Stripe webhook still runs.
const payProvider = (env) => (env.PAY_PROVIDER === 'liqpay' && liqpayKeys(env) ? 'liqpay' : 'none');
// Sandbox keys pay with LiqPay's public test cards. A sandbox payment proves the
// signing, the callback and the ledger, and is announced to the owner as a test —
// but it never publishes anything (see applyLiqpayCallback), because the test
// card numbers are public: on a live site anyone could otherwise buy a real
// placement with them. For the same reason the app is not offered checkout
// while the keys are sandbox keys; the owner tests by opening the purchase
// links directly (docs/FOP.md §3.8).
const liqpaySandbox = (env) => String(env.LIQPAY_PUBLIC_KEY || '').startsWith('sandbox_');
// SHOW_BUY_IN_SANDBOX = "1" shows checkout on sandbox keys too — for LiqPay's
// merchant review, whose reviewer must find a way to pay on the site before
// the shop gets its live keys. Safe: a sandbox payment is a test card, charges
// nothing and publishes nothing (applyLiqpayCallback), and the app labels the
// buttons as test mode. Once live keys are in, the flag no longer matters.
const showBuyInSandbox = (env) => String(env.SHOW_BUY_IN_SANDBOX || '').trim() === '1';
const checkoutReady = (env) => payProvider(env) === 'liqpay' && (!liqpaySandbox(env) || showBuyInSandbox(env));

function b64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function utf8FromB64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
// Ask LiqPay how a checkout ended — for the return page only, which must not
// guess. A decline can come back with no callback at all (the sandbox's
// AntiFraud rejection sent none), leaving the payment 'created', and the buyer
// must not be told it was paid. 'paid' | 'failed' | 'pending'.
const LIQPAY_API_URL = 'https://www.liqpay.ua/api/request';
async function liqpayOrderStatus(env, orderId) {
  if (!liqpayKeys(env)) return 'pending';
  try {
    const data = b64Utf8(JSON.stringify({ action: 'status', version: 3, public_key: env.LIQPAY_PUBLIC_KEY, order_id: orderId }));
    const signature = await liqpaySign(env.LIQPAY_PRIVATE_KEY, data);
    const res = await fetch(LIQPAY_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ data, signature }).toString(),
      signal: AbortSignal.timeout(5000),
    });
    const r = await res.json();
    const st = String((r && r.status) || '');
    if (['success', 'subscribed', 'wait_compensation', 'sandbox'].includes(st)) return 'paid';
    // 'error' also covers payment_not_found: the buyer left without paying.
    if (['failure', 'error', 'reversed'].includes(st) || (r && r.result === 'error')) return 'failed';
  } catch {}
  return 'pending';
}
// LiqPay's signature: base64(sha1(private_key + data + private_key)).
async function liqpaySign(privateKey, data) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(privateKey + data + privateKey));
  let bin = '';
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return btoa(bin);
}
const liqpayLang = (v) => (v === 'en' ? 'en' : 'uk');
// "YYYY-MM-DD HH:MM:SS" in UTC, the format subscribe_date_start takes.
const liqpayNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

// Fiscal receipts (ПРРО «Каса»). LiqPay fiscalises a card payment only when the
// checkout carries rro_info: one line per item, each pointing at a product
// ("товар") the owner created in the LiqPay cabinet under РРО → Каса → Товари,
// plus the emails the receipt goes to. LIQPAY_RRO_GOODS (wrangler.toml var) is a
// JSON map from what is being sold to that product's id:
//   {"default": 123456}                         — one product for every sale
//   {"featured_monthly": 1, "flash_3h": 2, …}   — or one per item, falling back
//                                                  to "default" for the rest
// Keys: <tier>_<cadence> for placements (verified_run7, spotlight_annual…),
// flash_<tier> for flash deals (flash_3h, flash_24h, flash_24h_alert),
// order_<item> for extras (order_deal, order_poster, order_push).
// Unset, empty or unreadable → no rro_info, i.e. exactly the checkout as before
// the register was connected. A sale with no matching id is logged, not blocked:
// a missing receipt is fixable afterwards, a refused payment is a lost sale.
function rroGoodsKey(intent) {
  if (intent.kind === 'promo') return `${intent.tier}_${intent.cadence}`;
  if (intent.kind === 'flashDeal') return `flash_${intent.tier}`;
  if (intent.kind === 'order') return `order_${intent.item}`;
  return intent.kind || '';
}
function liqpayRroInfo(env, intent) {
  const raw = String(env.LIQPAY_RRO_GOODS || '').trim();
  if (!raw) return null;
  let map;
  try { map = JSON.parse(raw); } catch { console.warn('LIQPAY_RRO_GOODS is not valid JSON — no fiscal receipt'); return null; }
  if (!map || typeof map !== 'object') return null;
  const key = rroGoodsKey(intent);
  const goods = map[key] != null ? map[key] : map.default;
  if (goods == null || String(goods).trim() === '') {
    console.warn(`LIQPAY_RRO_GOODS has no product for "${key}" and no "default" — no fiscal receipt`);
    return null;
  }
  // LiqPay rejects a quoted id or price: numbers where they are numbers.
  const id = /^\d+$/.test(String(goods).trim()) ? Number(goods) : String(goods).trim();
  const uah = intent.amount / 100;
  const info = { items: [{ id, amount: 1, price: uah, cost: uah }] };
  if (intent.email) info.delivery_emails = [intent.email];
  return info;
}

const TIER_LABEL = { verified: 'Verified+', featured: 'Featured', spotlight: 'Spotlight' };
const CADENCE_LABEL = { monthly: 'місяць', annual: 'рік', run1: '1 день', run7: '7 днів', run30: '30 днів' };

// Prepare the payment and answer with the page that hands the buyer to LiqPay.
// `intent` is a normalised payment minus what only the provider can know.
async function liqpayCheckout(env, intent, { lang, description, subscribe }) {
  await ensureSchema(env);
  const id = 'lp_' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const meta = {};
  for (const k of INTENT_KEYS) if (intent[k] != null) meta[k] = intent[k];
  await env.DB.prepare(
    "INSERT INTO payments (id, provider, kind, store_id, intent, text, amount, email, status) VALUES (?, 'liqpay', ?, ?, ?, ?, ?, ?, 'created')"
  ).bind(id, intent.kind, intent.storeId, JSON.stringify(meta), intent.text || null, intent.amount, intent.email || null).run();

  const params = {
    version: 3,
    public_key: env.LIQPAY_PUBLIC_KEY,
    action: subscribe ? 'subscribe' : 'pay',
    amount: intent.amount / 100,
    currency: 'UAH',
    description,
    order_id: id,
    language: liqpayLang(lang),
    // The order id rides in the path, not the query: the buyer came back from
    // the sandbox test with nothing after the domain, so anything in the query
    // string cannot be relied on to survive LiqPay's return. The thanks screen
    // to show is read back from the prepared payment.
    result_url: `${WORKER_URL}/liqpay-return/${id}`,
    server_url: `${WORKER_URL}/liqpay-callback`,
  };
  if (subscribe) {
    params.subscribe_date_start = liqpayNow();
    params.subscribe_periodicity = subscribe; // 'month' | 'year'
  }
  const rro = liqpayRroInfo(env, intent);
  if (rro) params.rro_info = rro;
  const data = b64Utf8(JSON.stringify(params));
  const signature = await liqpaySign(env.LIQPAY_PRIVATE_KEY, data);
  // data and signature are base64, so they are safe inside an attribute as-is.
  //
  // A confirmation step, not an auto-submit: the text and email ride on the
  // checkout link, and LiqPay's own page shows neither, so this is the one
  // place the payer sees what will be published under their store and where
  // the receipt goes — before paying, whoever wrote the link.
  const ua = liqpayLang(lang) === 'uk';
  const line = (label, value) => `<div class="row"><span>${label}</span><b>${htmlEsc(value)}</b></div>`;
  const html = `<!doctype html><html lang="${ua ? 'uk' : 'en'}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">` +
    `<title>${ua ? 'Перевірте замовлення' : 'Check your order'}</title>` +
    `<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f2f4f6;color:#1a1a2e;margin:0;padding:24px 16px}` +
    `main{max-width:460px;margin:0 auto;background:#fff;border-radius:16px;padding:20px;border:1px solid #e5e7eb}` +
    `h1{font-size:19px;margin:0 0 14px}.row{display:flex;flex-direction:column;gap:2px;margin:0 0 12px}.row span{color:#6b7280;font-size:13px}` +
    `.row b{overflow-wrap:anywhere}.note{color:#6b7280;font-size:13px;margin:14px 0}` +
    `button{width:100%;background:#1b5e38;color:#fff;border:0;border-radius:12px;padding:14px 22px;font-size:16px;font-weight:700;cursor:pointer}</style></head><body><main>` +
    `<h1>${ua ? 'Перевірте замовлення' : 'Check your order'}</h1>` +
    line(ua ? 'Послуга' : 'Service', description) +
    line(ua ? 'До сплати' : 'Amount', `₴${(intent.amount / 100).toLocaleString('uk-UA')}${subscribe ? (ua ? (subscribe === 'year' ? ' / рік' : ' / місяць') : (subscribe === 'year' ? ' / year' : ' / month')) : ''}`) +
    (intent.text ? line(ua ? 'Текст, який побачать покупці після оплати' : 'Text shoppers will see once paid', intent.text) : '') +
    (intent.email ? line(ua ? 'Email для чека і звʼязку' : 'Email for the receipt and contact', intent.email) : '') +
    `<p class="note">${ua ? 'Якщо щось не так — закрийте цю сторінку і змініть дані в застосунку. ' : 'If anything is wrong, close this page and change it in the app. '}` +
    `<a href="${APP_URL}offer.html">${ua ? 'Умови (публічна оферта)' : 'Terms of sale'}</a></p>` +
    `<form method="POST" action="${LIQPAY_CHECKOUT_URL}" accept-charset="utf-8">` +
    `<input type="hidden" name="data" value="${data}"><input type="hidden" name="signature" value="${signature}">` +
    `<button type="submit">${ua ? 'Оплатити через LiqPay' : 'Pay with LiqPay'}</button></form></main></body></html>`;
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

// A verified LiqPay callback. Every successful charge — the first one and each
// later subscription charge — carries its own payment_id, and each is recorded
// in the ledger under it, so a redelivered callback does nothing twice. The
// first charge fulfils the prepared payment; any later charge on a paid
// subscription renews it.
async function applyLiqpayCallback(env, ctx, d) {
  const id = String(d.order_id || '');
  if (!id) return;
  const row = await env.DB.prepare("SELECT * FROM payments WHERE id = ? AND provider = 'liqpay'").bind(id).first();
  if (!row) return; // not a checkout we prepared
  let intent = {};
  try { intent = JSON.parse(row.intent || '{}'); } catch {}
  const status = String(d.status || '');
  const isSub = row.kind === 'promo' && (intent.cadence === 'monthly' || intent.cadence === 'annual');

  const what = `${row.kind}${intent.tier ? ' · ' + intent.tier : ''}${intent.cadence ? ' · ' + intent.cadence : ''}${intent.item ? ' · ' + intent.item : ''}`;

  if (status === 'failure' || status === 'error') {
    // Declined. Recoverable: the buyer may try again on the same checkout, and
    // a later success on this order still fulfils (claimPayment takes 'failed').
    // Once a subscription is already paid, a failed charge is a failed renewal:
    // tell the owner, since the placement will lapse at `until` if none follows.
    if (row.status === 'paid' && isSub) {
      tgNotify(env, ctx, `⚠️ A LiqPay subscription renewal failed\n\nStore: ${row.store_id}\nWhat:  ${what}\nOrder: ${id}\n\nThe placement lapses at its current end date unless a later charge succeeds.\n\n${storeLink(row.store_id)}`);
    } else {
      await env.DB.prepare("UPDATE payments SET status = 'failed' WHERE id = ? AND status = 'created'").bind(id).run();
    }
    return;
  }
  if (status === 'unsubscribed') {
    // Cancelled mid-period — by the store or in the LiqPay dashboard. It keeps
    // the time already paid for (offer §8.1); it just stops renewing.
    if (isSub) {
      const p = await endSubscription(env, id);
      tgNotify(env, ctx, `🛑 LiqPay subscription cancelled\n\nStore: ${row.store_id}\nWhat:  ${what}\nOrder: ${id}\n\n` +
        (p ? `No more renewals. The placement stays until ${p.until}, as already paid for.` : 'No placement was attached to it.') + `\n\n${storeLink(row.store_id)}`);
    }
    return;
  }
  if (status === 'reversed') {
    // A refund or chargeback. A subscription's placement comes down and is
    // detached, so a later charge cannot silently re-activate it — but the
    // subscription itself is still alive at LiqPay until it is cancelled
    // there, and that is the owner's to do.
    if (isSub) { await cancelPromo(env, id); await endSubscription(env, id); }
    tgNotify(env, ctx,
      `↩️ PAYMENT REVERSED (refund or chargeback)\n\n` +
      `Store: ${row.store_id}\nWhat:  ${what}\nOrder: ${id}\n\n` +
      (isSub
        ? `The placement has been taken down. The subscription is still active at LiqPay — cancel order ${id} in the LiqPay dashboard, or the store will be charged again.`
        : 'Check whether the placement or deal should be taken down.') +
      `\n\n${storeLink(row.store_id)}`);
    return;
  }
  if (status === 'wait_accept') {
    // The buyer's money is held but the shop is not activated yet; LiqPay
    // returns it if the shop is not activated in time. Nothing to deliver
    // until it settles — but the owner needs to know a buyer is waiting.
    tgNotify(env, ctx, `⏳ LiqPay is holding a payment: the shop is not activated yet\n\nStore: ${row.store_id}\nWhat:  ${what}\nOrder: ${id}\n\nFinish the shop activation in LiqPay; the purchase is delivered when the payment settles.`);
    return;
  }
  // 'wait_compensation' is a successful payment that LiqPay pays out in its
  // daily settlement rather than at once — paid, from the buyer's side.
  const sandbox = liqpaySandbox(env);
  const paid = sandbox
    ? status === 'sandbox' || status === 'success' || status === 'subscribed'
    : status === 'success' || status === 'subscribed' || status === 'wait_compensation';
  if (!paid) return; // processing, 3-D Secure and the like: a final status follows

  const amount = d.amount == null ? null : Math.round(Number(d.amount) * 100);
  // Every successful charge is recorded under its own payment_id. This is what
  // makes a redelivered callback, or LiqPay's second notice for the same
  // charge, do nothing twice.
  const chargeId = `lp_pay_${d.payment_id || id}`;
  const charge = await claimPayment(env, {
    id: chargeId, provider: 'liqpay', kind: 'charge', storeId: row.store_id, amount,
  });

  if (row.status !== 'paid') {
    // The first successful charge on this checkout — or a retry after a
    // decline or a failed delivery, which is why the charge record above is
    // not consulted here: claimPayment's own transition is the guard.
    const claimed = await claimPayment(env, { id, provider: 'liqpay', amount, subRef: isSub ? id : null });
    if (!claimed) return;
    if (sandbox) {
      tgNotify(env, ctx, `🧪 LiqPay SANDBOX payment received — nothing was published\n\nStore: ${row.store_id}\nWhat:  ${what}\nPaid:  ${uah(amount)} (test)\nOrder: ${id}\n\nSigning, callback and ledger work. Switch to the live keys to sell.`);
      return;
    }
    await fulfilOnce(env, ctx, claimed);
  } else if (charge && isSub && sandbox) {
    // A sandbox renewal proves the recurring callback arrives on the
    // subscription's own order id; it renews nothing, like every test payment.
    tgNotify(env, ctx, `🧪 LiqPay SANDBOX renewal received — nothing was published\n\nStore: ${row.store_id}\nWhat:  ${what}\nPaid:  ${uah(amount)} (test)\nOrder: ${id}\n\nRenewals reach the right subscription. Live, this would extend the placement.`);
  } else if (charge && isSub && !sandbox) {
    // The charge is already recorded as handled, so if the renewal throws it
    // must be put back where the redelivery can claim it again — otherwise the
    // retry finds it handled, renews nothing, and the store has paid for a
    // month the placement never gets.
    try {
      await renewPromo(env, ctx, id);
    } catch (e) {
      try { await env.DB.prepare("UPDATE payments SET status = 'fulfil_failed' WHERE id = ?").bind(chargeId).run(); } catch {}
      tgNotify(env, ctx,
        `⚠️ A LiqPay renewal was paid but not applied — will retry\n\nStore: ${row.store_id}\nOrder: ${id}\n` +
        `Error: ${String((e && e.message) || e).slice(0, 200)}\n\nLiqPay will redeliver it. If this repeats, extend the placement by hand.`);
      throw e;
    }
  }
}

// ── Invoices: payment by bank transfer (рахунок + акт) ───────────────────────
// For a store that would rather pay as a business than by card — most are a
// ФОП themselves and expense the placement. See docs/FOP.md §5.
//
// The owner creates an invoice from the bot (/invoice), sends the store the
// link, and marks it paid (/paid) once the transfer shows in the bank. Marking
// it paid goes through the same claimPayment() → fulfil() as a card payment,
// so the placement, the owner's ping and the Instagram queue behave the same.
// The invoice is a 'created' payments row with provider 'invoice'; the page is
// rendered from that row and the seller details in [vars], and opened by a
// per-invoice token, like the flash-deal approval link.
const SELLER_FIELDS = ['SELLER_NAME', 'SELLER_TAX_ID', 'SELLER_ADDRESS', 'SELLER_IBAN', 'SELLER_TAX_STATUS'];
const missingSeller = (env) => SELLER_FIELDS.filter((k) => !String(env[k] || '').trim());

// What an invoice is for, priced from the same constants the checkouts use.
function invoiceLine(tier, cadence, item) {
  if (item) {
    const it = ORDER_ITEMS[item];
    return it ? { kind: 'order', item, amount: it.amount, title: INVOICE_ITEM_TITLES[item] } : null;
  }
  if (!PROMO_TIERS.has(tier) || !PROMO_CADENCES.has(cadence)) return null;
  const run = PROMO_RUNS[`${tier}_${cadence}`];
  const amount = run ? run.amount : PROMO_AMOUNTS[`${tier}_${cadence}`];
  if (!amount) return null;
  return { kind: 'promo', tier, cadence, amount, title: `Рекламне розміщення «${TIER_LABEL[tier]}» у застосунку Lviv Second Hand, ${CADENCE_LABEL[cadence]}` };
}
const INVOICE_ITEM_TITLES = {
  deal: 'Рекламна послуга «Пропозиція тижня» у застосунку Lviv Second Hand',
  poster: 'Виготовлення та розміщення QR-плаката в магазині',
  push: 'Спонсороване сповіщення в застосунку Lviv Second Hand',
};

// Hryvnias in words, as a Ukrainian invoice states the total. Covers up to
// 999 999 ₴, far above any price on the rate card.
function uahWords(kop) {
  const n = Math.floor(kop / 100), k = kop % 100;
  const ones = ['', 'один', 'два', 'три', 'чотири', 'пʼять', 'шість', 'сім', 'вісім', 'девʼять'];
  const onesF = ['', 'одна', 'дві', 'три', 'чотири', 'пʼять', 'шість', 'сім', 'вісім', 'девʼять'];
  const teens = ['десять', 'одинадцять', 'дванадцять', 'тринадцять', 'чотирнадцять', 'пʼятнадцять', 'шістнадцять', 'сімнадцять', 'вісімнадцять', 'девʼятнадцять'];
  const tens = ['', '', 'двадцять', 'тридцять', 'сорок', 'пʼятдесят', 'шістдесят', 'сімдесят', 'вісімдесят', 'девʼяносто'];
  const hundreds = ['', 'сто', 'двісті', 'триста', 'чотириста', 'пʼятсот', 'шістсот', 'сімсот', 'вісімсот', 'девʼятсот'];
  const form = (x, f1, f2, f5) => { const t = x % 100, o = x % 10; if (t >= 11 && t <= 14) return f5; if (o === 1) return f1; if (o >= 2 && o <= 4) return f2; return f5; };
  const triad = (x, fem) => {
    const w = [hundreds[Math.floor(x / 100)]];
    const t = x % 100;
    if (t >= 10 && t < 20) w.push(teens[t - 10]);
    else { w.push(tens[Math.floor(t / 10)]); w.push((fem ? onesF : ones)[t % 10]); }
    return w.filter(Boolean).join(' ');
  };
  const parts = [];
  const th = Math.floor(n / 1000), rest = n % 1000;
  if (th) parts.push(triad(th, true), form(th, 'тисяча', 'тисячі', 'тисяч'));
  if (rest || !th) parts.push(rest ? triad(rest, true) : 'нуль');
  parts.push(form(n, 'гривня', 'гривні', 'гривень'));
  const words = parts.filter(Boolean).join(' ');
  return words.charAt(0).toUpperCase() + words.slice(1) + ` ${String(k).padStart(2, '0')} ${form(k, 'копійка', 'копійки', 'копійок')}`;
}

const htmlEsc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const kyivDateOf = (utc) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date(String(utc).replace(' ', 'T') + 'Z'));
const uaDate = (iso) => { const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${d}.${m}.${y}`; };
const uahPlain = (kop) => (kop / 100).toLocaleString('uk-UA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function createInvoice(env, { storeId, tier, cadence, item, buyer }) {
  const line = invoiceLine(tier, cadence, item);
  if (!line) return { ok: false, reason: 'unknown_plan' };
  const missing = missingSeller(env);
  if (missing.length) return { ok: false, reason: 'seller_not_configured', missing };
  await ensureSchema(env);
  const year = kyivDateStr().slice(0, 4);
  const token = newToken();
  for (let attempt = 0; attempt < 3; attempt++) {
    const c = await env.DB.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider = 'invoice' AND id LIKE ?").bind(`inv-${year}-%`).first();
    // Re-read on every attempt: a row that won a race is already in the count,
    // so adding the attempt number too would skip a number.
    const number = `${year}-${String(((c && c.n) || 0) + 1).padStart(3, '0')}`;
    const id = `inv-${number}`;
    const intent = { tier: line.tier, cadence: line.cadence, item: line.item, number, token, title: line.title, buyer: cleanText(buyer, 160) || `Магазин ${storeId}`, issued: kyivDateStr() };
    const res = await env.DB.prepare(
      "INSERT INTO payments (id, provider, kind, store_id, intent, amount, status) VALUES (?, 'invoice', ?, ?, ?, ?, 'created') ON CONFLICT(id) DO NOTHING"
    ).bind(id, line.kind, storeId, JSON.stringify(intent), line.amount).run();
    if (changed(res)) {
      const url = `${WORKER_URL}/invoice?id=${encodeURIComponent(id)}&t=${token}`;
      return { ok: true, id, number, amount: line.amount, title: line.title, url, actUrl: url + '&doc=act', purpose: invoicePurpose(number, intent.issued) };
    }
  }
  return { ok: false, reason: 'number_clash' };
}
const invoicePurpose = (number, issued) => `Оплата за рекламні послуги згідно з рахунком № ${number} від ${uaDate(issued)}, без ПДВ`;

// The bot's /paid. Accepts the number as printed ("2026-001") or the id.
async function markInvoicePaid(env, ctx, ref) {
  const id = String(ref || '').startsWith('inv-') ? String(ref) : `inv-${ref}`;
  await ensureSchema(env);
  const row = await env.DB.prepare("SELECT status FROM payments WHERE id = ? AND provider = 'invoice'").bind(id).first();
  if (!row) return { ok: false, reason: 'unknown_invoice' };
  const claimed = await claimPayment(env, { id, provider: 'invoice' });
  if (!claimed) return { ok: true, state: 'already_paid', id };
  try {
    await fulfilOnce(env, ctx, claimed);
  } catch {
    return { ok: false, reason: 'fulfil_failed', id };
  }
  return { ok: true, state: 'fulfilled', id };
}

function renderInvoice(env, row, doc) {
  let it = {};
  try { it = JSON.parse(row.intent || '{}'); } catch {}
  const act = doc === 'act';
  // payments.paid is UTC (datetime('now')); the invoice is dated in Kyiv time,
  // so the act is too — otherwise an invoice paid just after Kyiv midnight
  // would get an act dated the day before.
  const date = act ? (row.paid ? kyivDateOf(row.paid) : kyivDateStr()) : it.issued;
  const title = act ? `Акт надання послуг № ${it.number}` : `Рахунок на оплату № ${it.number}`;
  const amount = row.amount;
  const seller = [
    `<b>${htmlEsc(env.SELLER_NAME)}</b>`,
    `РНОКПП ${htmlEsc(env.SELLER_TAX_ID)}`,
    htmlEsc(env.SELLER_ADDRESS),
    `IBAN ${htmlEsc(env.SELLER_IBAN)}, ${htmlEsc(env.SELLER_BANK || 'АТ КБ «ПриватБанк»')}`,
    htmlEsc(env.SELLER_TAX_STATUS),
  ].join('<br>');
  const body = act
    ? `<p>Ми, що нижче підписалися, Виконавець і Замовник, склали цей акт про те, що Виконавець надав, а Замовник прийняв такі послуги:</p>`
    : '';
  const tail = act
    ? `<p>Послуги надано в повному обсязі та в строк. Сторони претензій одна до одної не мають.</p>
       <div class="sign"><div>Виконавець<br><br>_______________ ${htmlEsc(env.SELLER_NAME)}</div><div>Замовник<br><br>_______________</div></div>`
    : `<p><b>Призначення платежу:</b> ${htmlEsc(invoicePurpose(it.number, it.issued))}</p>
       <p class="muted">Рахунок дійсний протягом 5 банківських днів. Оплата цього рахунку означає згоду з умовами <a href="${APP_URL}offer.html">публічної оферти</a>. Послуга починає надаватися після зарахування коштів.</p>
       <div class="sign"><div>Виконавець<br><br>_______________ ${htmlEsc(env.SELLER_NAME)}</div></div>`;
  return `<!doctype html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${htmlEsc(title)} — Lviv Second Hand</title>
<style>
 body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1a1a2e;background:#fff;margin:0;padding:24px 16px;font-size:15px;line-height:1.5}
 main{max-width:760px;margin:0 auto} h1{font-size:20px;margin:0 0 4px} .muted{color:#6b7280;font-size:13px}
 .parties{display:grid;grid-template-columns:max-content 1fr;gap:10px 16px;margin:18px 0}
 .parties dt{font-weight:700} .parties dd{margin:0;overflow-wrap:anywhere}
 table{border-collapse:collapse;width:100%;margin:12px 0} th,td{border:1px solid #d1d5db;padding:6px 8px;text-align:left;vertical-align:top}
 td.n{text-align:right;white-space:nowrap} th{background:#f3f4f6}
 .total{text-align:right;margin:6px 0 14px} .sign{display:flex;gap:40px;flex-wrap:wrap;margin-top:28px}
 .print{margin:18px 0;background:#1b5e38;color:#fff;border:0;border-radius:10px;padding:10px 16px;font-size:15px;font-weight:700}
 @media (max-width:520px){.parties{grid-template-columns:1fr;gap:2px}.parties dd{margin-bottom:8px}}
 @media print{.print{display:none} body{padding:0}}
</style></head><body><main>
<h1>${htmlEsc(title)}</h1><div class="muted">від ${uaDate(date)}</div>
${body}
<dl class="parties"><dt>${act ? 'Виконавець' : 'Постачальник'}</dt><dd>${seller}</dd><dt>${act ? 'Замовник' : 'Покупець'}</dt><dd>${htmlEsc(it.buyer)}</dd></dl>
<table><thead><tr><th>№</th><th>Найменування послуги</th><th>К-сть</th><th>Ціна, ₴</th><th>Сума, ₴</th></tr></thead>
<tbody><tr><td>1</td><td>${htmlEsc(it.title)}</td><td class="n">1</td><td class="n">${uahPlain(amount)}</td><td class="n">${uahPlain(amount)}</td></tr></tbody></table>
<div class="total"><b>Разом: ${uahPlain(amount)} ₴</b>, без ПДВ</div>
<p>Всього на суму: <b>${htmlEsc(uahWords(amount))}</b>, без ПДВ.</p>
${tail}
<button class="print" onclick="print()">Друкувати / зберегти PDF</button>
</main></body></html>`;
}

// Pings every Telegram chat following this store (store_subs — see /api/sub)
// once its "+ Telegram alert" flash deal is actually live. Capped at 500
// recipients per deal (matches the defensive caps used elsewhere, e.g. the
// 200-store cap on a single push subscription's follow list).
async function broadcastFlashDeal(env, ctx, storeId, text, expiresAt) {
  if (!env.BOT_TOKEN) return;
  const res = await env.DB.prepare('SELECT chat_id FROM store_subs WHERE store_id = ? LIMIT 500').bind(storeId).all();
  const rows = (res && res.results) || [];
  if (!rows.length) return;
  const hoursLeft = Math.max(1, Math.round((new Date(expiresAt) - Date.now()) / 3600000));
  const msg = `⚡ Спалах-знижка: ${text}\nЗникає приблизно через ${hoursLeft} год. · Flash deal: ${text} — ends in about ${hoursLeft}h\n\n${subscriberLink(storeLink(storeId))}`;
  // Early-bird perk (Feature 6): a trusted contributor (>= TRUSTED_POINTS)
  // hears about it the moment it's live; everyone else waits EARLY_BIRD_DELAY_MIN.
  const trusted = [], standard = [];
  for (const r of rows) {
    const c = await env.DB.prepare('SELECT points FROM contributors WHERE chat_id = ?').bind(r.chat_id).first();
    (c && c.points >= TRUSTED_POINTS ? trusted : standard).push(r.chat_id);
  }
  const tasks = [Promise.all(trusted.map((id) => tgSend(env, id, msg)))];
  if (standard.length) {
    const sendAt = new Date(Date.now() + EARLY_BIRD_DELAY_MIN * 60000).toISOString();
    tasks.push(Promise.all(standard.map((id) =>
      env.DB.prepare('INSERT INTO pending_broadcasts (id, chat_id, text, send_at) VALUES (?, ?, ?, ?)')
        .bind(crypto.randomUUID(), id, msg, sendAt).run()
    )));
  }
  const p = Promise.all(tasks);
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p); else await p;
}

// ── Барахолка lifecycle ──────────────────────────────────────────────────────
// Stale listings are what kill a барахолка: someone asks about a jacket sold
// three weeks ago, gets no reply, and stops trusting the feed. So expiry is not
// housekeeping here, it is the feature.
//
// Rides the existing five-minute cron rather than adding one. Two passes:
//   1. Live listings past expires_at → delete the channel post, mark expired,
//      tell the seller.
//   2. Live listings at day 25 → ask the seller once whether it is still
//      available, so the answer arrives before the post disappears.
//
// Every Telegram call is best-effort: a failed delete or DM must not stop the
// database from being marked, or the sweep would retry the same rows forever.
async function sweepListings(env) {
  if (!env.DB) return;
  await ensureSchema(env);
  const today = kyivDateStr();

  // Both 'live' (ran its 30 days) and 'sold' (grace period over): each needs
  // the channel post gone, and only the message to the seller differs. A
  // 'hidden' listing the admin never got to runs out the same clock — its post
  // is already blanked, and expiry is the same outcome as for a live one.
  const due = await env.DB.prepare(
    "SELECT id, seller_id, title, channel_msg_id, status FROM listings WHERE status IN ('live','sold','hidden') AND expires_at <= ? LIMIT 50"
  ).bind(today).all();
  for (const r of (due && due.results) || []) {
    if (r.channel_msg_id && env.BOT_TOKEN && env.TG_CHANNEL) {
      await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/deleteMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: env.TG_CHANNEL, message_id: r.channel_msg_id }),
      }).catch(() => {});
    }
    const wasSold = r.status === 'sold';
    // A sold row keeps its status — it is a record of a completed sale, not an
    // expiry. Only a listing that timed out becomes 'expired'.
    if (!wasSold) await env.DB.prepare("UPDATE listings SET status = 'expired' WHERE id = ?").bind(r.id).run();
    // No parse_mode: the title is seller-supplied.
    if (!wasSold) {
      await tgSend(env, r.seller_id,
        `\u23f3 \u0412\u0430\u0448\u0435 \u043e\u0433\u043e\u043b\u043e\u0448\u0435\u043d\u043d\u044f \u0437\u043d\u044f\u0442\u043e \u0447\u0435\u0440\u0435\u0437 30 \u0434\u043d\u0456\u0432: ${r.title}\n\n\u0429\u0435 \u0430\u043a\u0442\u0443\u0430\u043b\u044c\u043d\u043e? \u041d\u0430\u0434\u0456\u0448\u043b\u0456\u0442\u044c /sell \u0449\u0435 \u0440\u0430\u0437.`
      ).catch(() => {});
    }
  }

  const soon = await env.DB.prepare(
    "SELECT id, seller_id, title FROM listings WHERE status = 'live' AND nudged_at IS NULL AND expires_at <= ? LIMIT 50"
  ).bind(isoDaysFromNow(LISTING_TTL_DAYS - LISTING_NUDGE_DAYS)).all();
  for (const r of (soon && soon.results) || []) {
    // Marked before the send, not after: a Telegram hiccup must cost one missed
    // nudge, not a nudge every five minutes until the listing expires.
    await env.DB.prepare('UPDATE listings SET nudged_at = ? WHERE id = ?').bind(today, r.id).run();
    await tgSend(env, r.seller_id,
      `\u2753 \u0429\u0435 \u0430\u043a\u0442\u0443\u0430\u043b\u044c\u043d\u043e? ${r.title}\n\n\u042f\u043a\u0449\u043e \u043f\u0440\u043e\u0434\u0430\u043b\u0438 \u2014 /sold. \u0406\u043d\u0430\u043a\u0448\u0435 \u043e\u0433\u043e\u043b\u043e\u0448\u0435\u043d\u043d\u044f \u0437\u043d\u0438\u043a\u043d\u0435 \u0447\u0435\u0440\u0435\u0437 5 \u0434\u043d\u0456\u0432.`
    ).catch(() => {});
  }
}

// Sweeps due pending_broadcasts — called every 5 minutes (see scheduled()
// below and worker/wrangler.toml's crons). Capped per run so one sweep can't
// run away; anything left over is picked up by the next one.
async function sweepPendingBroadcasts(env) {
  if (!env.BOT_TOKEN) return;
  await ensureSchema(env);
  const now = new Date().toISOString();
  const res = await env.DB.prepare('SELECT id, chat_id, text FROM pending_broadcasts WHERE sent = 0 AND send_at <= ? LIMIT 300').bind(now).all();
  const rows = (res && res.results) || [];
  for (const r of rows) {
    await tgSend(env, r.chat_id, r.text);
    await env.DB.prepare('UPDATE pending_broadcasts SET sent = 1 WHERE id = ?').bind(r.id).run();
  }
}

// ── Crowdsourced moderation (Feature 6) ──────────────────────────────────────
// "✏️ Suggest changes" on the app submits a correction anonymously (the app
// has no login) as a 'draft' pending_edits row — POST /api/edit/stash. It
// only becomes attributable to a real Telegram identity once someone opens
// the deep link the app hands them (POST /api/edit/claim, called by the bot):
// a trusted contributor's own claim auto-publishes it on the spot; anyone
// else's sends it to the moderator channel for a human "✅/❌" tap
// (POST /api/edit/resolve, ADMIN_KEY-gated — same trust boundary as
// /flash-deal/approve).
const TRUSTED_POINTS = 500;
const EDIT_POINTS = 10;
const EARLY_BIRD_DELAY_MIN = 15;
const UPDATES_MAX_JSON = 4000; // bytes — generous for a store's editable fields

// ── Crowdsourced restock confirmations ───────────────────────────────────────
// The cycle tracker is what the app is for, but it needs a delivery date per
// store and almost none have one — historically they arrived only when the
// owner hand-carried them through a GitHub issue. Anyone opening a store page
// is standing in or near that store, so one tap ("fresh stock today?") is the
// cheapest possible way to collect it.
//
// Two independent reports for the same (store, date) publish it to the live
// map through the same dispatch path the flash-deal and edit flows use. One
// report is not enough — the app has no login, so a single tap would let one
// person rewrite public data — but the owner is pinged on the first one and
// can publish it by hand from Telegram if they trust it.
const RESTOCK_CONFIRM_THRESHOLD = 2;
const RESTOCK_MAX_DAYS_OFF = 2;   // reject reports dated far from today

// Identifies a reporter well enough to stop double-counting, without keeping
// anything that identifies them afterwards. The IP is hashed, never stored, and
// salted so the digests can't be reversed by trying candidate IPs. Deliberately
// not a client-side id: the privacy policy promises the app sends no device
// identifier, and this keeps that true.
async function reportFingerprint(env, storeId, date, ip) {
  const salt = env.ADMIN_KEY || env.BOUNTY_SECRET || 'lviv-restock';
  const raw = `${storeId}|${date}|${ip}|${salt}`;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Day-scoped visitor id, same construction as reportFingerprint above and for
// the same reason: we need to tell two people apart *within one day* without
// keeping anything that identifies either of them.
//
// The IP and user-agent go into a SHA-256 with the day and a server-side salt,
// and only the digest is stored. The raw IP is never written anywhere. Because
// the day is inside the hash, the same person browsing on two days produces two
// unrelated ids — so this counts daily uniques and cannot be turned into a
// profile, a history, or a cross-day identity. There is deliberately no cookie
// and no client-generated id, which would outlive the day and would contradict
// the "no device identifier" promise in privacy.html §2.
async function visitorId(env, day, ip, ua) {
  const salt = env.ADMIN_KEY || env.BOUNTY_SECRET || 'lviv-visits';
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${day}|${ip}|${ua}|${salt}`));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Publishes a confirmed date to the map. Guarded by restock_published so it
// runs at most once per (store, date) no matter how many reports arrive.
async function publishRestockDate(env, storeId, date) {
  const already = await env.DB.prepare('SELECT 1 FROM restock_published WHERE store_id = ? AND report_date = ?')
    .bind(storeId, date).first();
  if (already) return false;
  await dispatchMapPatch(env, storeId, { restock_date: date });
  await env.DB.prepare('INSERT INTO restock_published (store_id, report_date) VALUES (?, ?) ON CONFLICT DO NOTHING')
    .bind(storeId, date).run();
  return true;
}

// ── Community submissions → owner approval → GitHub issue ────────────────────
// Contributions and owner submissions used to open a pre-filled GitHub issue in
// the contributor's browser, which meant every contributor needed a GitHub
// account and anything they typed landed in the repo unreviewed. Now the app
// POSTs here, the owner gets a ✅/❌ in Telegram, and only an approval creates
// the issue — via the API, using GH_PAT, with the body rendered server-side
// from structured fields so no one can inject markdown into the repo.
const SUB_KINDS = new Set(['contribution', 'owner', 'claim', 'feedback']);
const SUB_MAX_JSON = 24000;   // a contribution bundle can carry many stores

// Markdown-safe: strips the characters that could break out of a list item or
// forge structure in the rendered issue, then caps length.
function mdSafe(v, max) {
  return String(v == null ? '' : v).replace(/[<>`|\\]/g, '').replace(/\r?\n/g, ' ').trim().slice(0, max || 200);
}

function renderSubmissionIssue(kind, payload) {
  if (kind === 'feedback') {
    const p = payload || {};
    const isWeb = p.source === 'web';
    return {
      title: (isWeb ? 'Website feedback: ' : 'Bot feedback: ') + (mdSafe(p.text, 80) || '(empty)'),
      labels: ['bot-feedback'],
      body: (isWeb
          ? 'Sent via the website\'s feedback toast, approved by the maintainer.\n\n'
          : 'Sent via the Telegram bot\'s /feedback command, approved by the maintainer.\n\n')
        + `> ${mdSafe(p.text, 2000)}\n\n`
        + (isWeb
          ? `Page: ${mdSafe(p.url, 200) || '—'}`
          : `Chat: \`${mdSafe(p.chatId, 40)}\`` + (p.username ? ` (@${mdSafe(p.username, 60)})` : '')),
    };
  }
  if (kind === 'owner') {
    const p = payload || {};
    const rows = [
      ['Store', mdSafe(p.name, 120)],
      ['Address', mdSafe(p.address, 200)],
      ['Pricing', p.pricing === 'kg' ? 'by KG (by weight)' : 'itemized'],
      ['Restock', mdSafe(p.restock, 200)],
      ['Opening hours', mdSafe(p.hours, 200)],
      ['Phone', mdSafe(p.phone, 40)],
      ['Submitter role & contact', mdSafe(p.contact, 200)],
      ['Notes', mdSafe(p.note, 500)],
    ];
    return {
      title: 'Owner submission: ' + (mdSafe(p.name, 80) || 'unnamed store'),
      labels: ['owner-submission'],
      body: 'A store owner submitted their store for the official map, and the maintainer approved it in Telegram.\n\n'
        + rows.map(([k, v]) => `- **${k}:** ${v || '—'}`).join('\n')
        + '\n\n_Verify the contact before merging._',
    };
  }
  // contribution — the app's own bundle {custom, overrides, overrideList, removed}
  const b = payload || {};
  const custom = Array.isArray(b.custom) ? b.custom.slice(0, 200) : [];
  const overrideList = Array.isArray(b.overrideList) ? b.overrideList.slice(0, 200) : [];
  const removed = Array.isArray(b.removed) ? b.removed.slice(0, 200) : [];
  const lines = ['Approved in Telegram by the maintainer. Submitted from the app — the contributor has no GitHub account.', ''];
  if (custom.length) {
    lines.push(`### ➕ Stores added (${custom.length})`);
    for (const s of custom) {
      const hrs = Object.keys(s.hours || {}).filter((d) => s.hours[d] && s.hours[d] !== '?')
        .map((d) => `${d} ${mdSafe(s.hours[d], 40)}`).join(', ');
      lines.push(`- **${mdSafe(s.name, 120)}** — ${mdSafe(s.addressEn || s.address, 200)}`
        + ` (\`${Number(s.lat) || 0}, ${Number(s.lng) || 0}\`)`
        + (s.pricing === 'kg' ? ' · by KG' : ' · itemized')
        + (s.cycle ? ` · cycle ${parseInt(s.cycle, 10) || 7}d` : '')
        + (s.restockDay ? ` · restocks ${mdSafe(s.restockDay, 4)}` : '')
        + (s.restock_date ? ` · delivery ${mdSafe(s.restock_date, 10)}` : '')
        + (hrs ? ` · hours: ${hrs}` : '')
        + (s.note ? ` — ${mdSafe(s.note, 300)}` : ''));
    }
    lines.push('');
  }
  if (overrideList.length) {
    lines.push(`### ✏️ Corrections to existing stores (${overrideList.length})`);
    for (const o of overrideList) {
      const ch = o.changes || {};
      const fields = Object.keys(ch).map((k) => {
        const v = ch[k];
        const shown = (v && typeof v === 'object')
          ? Object.keys(v).map((d) => `${d} ${mdSafe(v[d], 40)}`).join(', ')
          : mdSafe(v, 300);
        return `${mdSafe(k, 40)}: ${shown}`;
      }).join('; ');
      lines.push(`- **${mdSafe(o.name, 120)}** (\`${mdSafe(o.id, 12)}\`) → ${fields}`);
    }
    lines.push('');
  }
  if (removed.length) {
    lines.push(`### 🗑️ Suggested removals (${removed.length})`);
    for (const r of removed) lines.push(`- **${mdSafe(r.name, 120)}** (\`${mdSafe(r.id, 12)}\`)`);
    lines.push('');
  }
  const counts = `${custom.length} added, ${overrideList.length} edited, ${removed.length} removed`;
  return {
    title: `Map contribution: ${counts}`,
    labels: ['map-contribution'],
    body: lines.join('\n'),
  };
}

// Same PAT the map-patch dispatch uses (classic, `repo` scope), so issue
// creation needs no new secret.
async function createGithubIssue(env, title, body, labels) {
  if (!env.GH_PAT) throw new Error('GH_PAT not configured');
  const res = await fetch('https://api.github.com/repos/anonymouspartner/lviv-secondhand/issues', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.GH_PAT}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'lviv-secondhand-worker',
    },
    body: JSON.stringify({ title, body, labels }),
  });
  if (res.status !== 201) throw new Error(`issue create failed: ${res.status}`);
  const data = await res.json();
  return data.html_url;
}

// A store's PIN lets its owner's future flash-deal purchase publish without
// waiting on manual review (see fulfilFlashDeal). Four digits, uniform —
// crypto.getRandomValues modulo 10000 is fine here because 2^32 is not a
// multiple of 10000 only by a negligible bias at this size, and the PIN is a
// convenience gate, not a credential protecting money.
function generatePin() {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return String(a[0] % 10000).padStart(4, '0');
}

// Straight-line metres between two pins, for the approval message.
function metresApart(aLat, aLng, bLat, bLng) {
  const nums = [aLat, aLng, bLat, bLng].map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const [y1, x1, y2, x2] = nums;
  const t = Math.PI / 180;
  const dLat = (y2 - y1) * t, dLng = (x2 - x1) * t;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(y1 * t) * Math.cos(y2 * t) * Math.sin(dLng / 2) ** 2;
  return Math.round(6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)));
}

function submissionSummary(kind, storeId, payload) {
  const p = payload || {};
  if (kind === 'feedback') {
    // Issue #295: the website's feedback toast reuses this exact pipeline
    // rather than calling the Telegram Bot API from the browser, which would
    // have meant shipping the bot token to every visitor. p.source
    // distinguishes it from the bot's own /feedback command in the same queue.
    const label = p.source === 'web' ? '💬 WEBSITE FEEDBACK' : '💬 BOT FEEDBACK';
    return `${label}\n\n${mdSafe(p.text, 500)}`;
  }
  if (kind === 'owner') {
    return `🏪 STORE OWNER SUBMISSION\n\nStore: ${mdSafe(p.name, 120)}\nAddress: ${mdSafe(p.address, 200) || '—'}\nContact: ${mdSafe(p.contact, 200)}`;
  }
  if (kind === 'claim') {
    return `🔑 STORE CLAIM — someone says they own ${storeId}\n\nName: ${mdSafe(p.name, 120)}\nContact: ${mdSafe(p.contact, 200)}\nNote: ${mdSafe(p.note, 300) || '—'}`;
  }
  const b = p;
  const custom = Array.isArray(b.custom) ? b.custom : [];
  const edits = Array.isArray(b.overrideList) ? b.overrideList : [];
  const removed = Array.isArray(b.removed) ? b.removed : [];
  const out = [`🗺️ MAP CONTRIBUTION\n`];

  // Removals first, always named in full and never truncated. Approving is one
  // tap, and this is the only category that takes something off the live map —
  // "🗑️ 2 removed" is not something anyone can consent to.
  if (removed.length) {
    out.push(`🗑️ REMOVING ${removed.length}:`);
    for (const r of removed) out.push(`  • ${mdSafe(r.name, 60)} (${mdSafe(r.id, 12)})`);
    out.push('');
  }
  if (custom.length) {
    out.push(`➕ ADDING ${custom.length}:`);
    for (const c of custom.slice(0, 10)) {
      out.push(`  • ${mdSafe(c.name, 60)} — ${mdSafe(c.addressEn || c.address, 60) || 'no address'}`);
    }
    if (custom.length > 10) out.push(`  …and ${custom.length - 10} more`);
    out.push('');
  }
  if (edits.length) {
    out.push(`✏️ EDITING ${edits.length}:`);
    for (const e of edits.slice(0, 15)) {
      const ch = (e && e.changes) || {};
      // A moved pin is shown as metres, not as two field names: the distance is
      // the whole question, and it is the one edit that silently relocates a
      // shop rather than mis-describing it.
      let pinShown = false;
      if (ch.lat !== undefined && ch.lng !== undefined && e.base
          && e.base.lat !== undefined && e.base.lng !== undefined) {
        const m = metresApart(e.base.lat, e.base.lng, ch.lat, ch.lng);
        if (m !== null) {
          // Kilometres past a point where metres stop meaning anything. A
          // doorway correction is tens of metres; four figures is a mistake.
          const dist = m >= 2000 ? (m / 1000).toFixed(1) + ' km' : m + ' m';
          out.push(`  📍 ${mdSafe(e.name, 40)}: pin moves ${dist}${m >= 2000 ? ' ⚠️' : ''}`);
          pinShown = true;
        }
      }
      // Field names, not values: which fields moved is what tells you whether
      // this is a routine gap-fill or someone rewriting a store's identity.
      // lat/lng are dropped when the line above already gave the distance.
      const fields = Object.keys((e && e.changes) || {})
        .filter((k) => !(pinShown && (k === 'lat' || k === 'lng')));
      if (!fields.length) continue;
      const shown = fields.slice(0, 6).join(', ') + (fields.length > 6 ? `, +${fields.length - 6}` : '');
      out.push(`  • ${mdSafe(e.name, 44)}: ${mdSafe(shown, 90)}`);
    }
    if (edits.length > 15) out.push(`  …and ${edits.length - 15} more`);
    out.push('');
  }
  if (!removed.length && !custom.length && !edits.length) out.push('(nothing in this bundle)');
  // Telegram rejects a sendMessage over 4096 characters outright, so a very
  // large bundle must lose its tail rather than fail to arrive at all.
  const text = out.join('\n').trimEnd();
  return text.length > 3400 ? text.slice(0, 3400) + '\n…(truncated — see the issue)' : text;
}

async function awardPoints(env, chatId, name, points) {
  if (name) {
    await env.DB.prepare(
      'INSERT INTO contributors (chat_id, name, points) VALUES (?, ?, ?) ' +
      'ON CONFLICT(chat_id) DO UPDATE SET points = points + excluded.points, name = excluded.name'
    ).bind(chatId, name, points).run();
  } else {
    await env.DB.prepare(
      'INSERT INTO contributors (chat_id, points) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET points = points + excluded.points'
    ).bind(chatId, points).run();
  }
}

// Posts the edit to the moderator channel (MODERATOR_CHANNEL_ID) — or, if
// that isn't set, to OWNER_ID, same fallback every other notification here
// uses. The inline Approve/Reject buttons are handled by the bot Worker's
// callback_query webhook (whichever service sends a message, Telegram always
// delivers the resulting tap to whoever's webhook is registered).
async function sendModeratorMessage(env, ctx, id, storeId, updates, contributorLabel) {
  if (!env.BOT_TOKEN) return;
  const chatId = env.MODERATOR_CHANNEL_ID || env.OWNER_ID;
  if (!chatId) return;
  const summary = Object.entries(updates)
    .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join('\n');
  const text = `✏️ NEW EDIT SUGGESTION\n\nStore: ${storeId}\nBy: ${contributorLabel}\n\n${summary}\n\n${storeLink(storeId)}`;
  const p = fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text, // no parse_mode: the summary embeds contributor-controlled text
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [[
        { text: '✅ Затвердити', callback_data: `editapprove:${id}` },
        { text: '❌ Відхилити', callback_data: `editreject:${id}` },
      ]] },
    }),
  }).catch(() => {});
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p); else await p;
}

// ── byte helpers ──
function b64uToBytes(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? 4 - (s.length % 4) : 0;
  s += '='.repeat(pad);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64u(buf) {
  const a = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < a.length; i++) bin += String.fromCharCode(a[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function concat(...arrs) {
  let len = 0; for (const a of arrs) len += a.length;
  const out = new Uint8Array(len); let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8);
  return new Uint8Array(bits);
}

// ── VAPID (RFC 8292) ──
async function vapidJwt(endpoint, env) {
  const pub = b64uToBytes(env.VAPID_PUBLIC);
  const jwk = { kty: 'EC', crv: 'P-256', x: bytesToB64u(pub.slice(1, 33)), y: bytesToB64u(pub.slice(33, 65)), d: env.VAPID_PRIVATE, ext: true };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const enc = (o) => bytesToB64u(new TextEncoder().encode(JSON.stringify(o)));
  const head = enc({ typ: 'JWT', alg: 'ES256' });
  const body = enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT });
  const signingInput = head + '.' + body;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(signingInput));
  return signingInput + '.' + bytesToB64u(sig);
}

// ── Payload encryption (RFC 8291 / aes128gcm) ──
async function encryptPayload(p256dh, authSecretB64, plaintext) {
  const uaPublic = b64uToBytes(p256dh);       // 65 bytes
  const authSecret = b64uToBytes(authSecretB64);
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey)); // 65 bytes
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));

  const keyInfo = concat(new TextEncoder().encode('WebPush: info'), new Uint8Array([0]), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, shared, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, concat(new TextEncoder().encode('Content-Encoding: aes128gcm'), new Uint8Array([0])), 16);
  const nonce = await hkdf(salt, ikm, concat(new TextEncoder().encode('Content-Encoding: nonce'), new Uint8Array([0])), 12);

  const record = concat(plaintext, new Uint8Array([2])); // 0x02 = last-record delimiter
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, tagLength: 128 }, aesKey, record));

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false); // record size
  header[20] = asPublic.length;                           // keyid length (65)
  header.set(asPublic, 21);
  return concat(header, ct);
}

async function sendPush(sub, payloadStr, env) {
  if (!env.VAPID_PRIVATE || !env.VAPID_PUBLIC) return;
  const body = await encryptPayload(sub.p256dh, sub.auth, new TextEncoder().encode(payloadStr));
  const jwt = await vapidJwt(sub.endpoint, env);
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      'Authorization': `vapid t=${jwt}, k=${env.VAPID_PUBLIC}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'TTL': '86400',
    },
    body,
  });
  if (res.status === 404 || res.status === 410) {
    await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).run();
  }
}

// ── Chain price feed ─────────────────────────────────────────────────────────
// HUMANA posts today's prices to its own public channel every morning. Reading
// them gives the app real prices for seven stores it otherwise has none for —
// see worker/chain-feed.mjs for the parsing and for why this is worth doing.
//
// Polling rides on the existing */5 cron rather than a trigger of its own, so
// deployment is unchanged: the gate below turns ~288 wake-ups a day into about
// a dozen fetches, inside the hours the channel actually posts.
const CHAIN = 'humana';
const POLL_MS = 45 * 60 * 1000;  // ~12 fetches a day inside the window below
const POLL_FROM = 5;             // Kyiv hour. The morning post lands ~08:40;
const POLL_TO = 16;              // an afternoon correction is the latest seen.
// Telegram serves the preview page only to something browser-shaped: no
// User-Agent at all is redirected away, and a bare token gets the connection
// reset. This is the honest version of a browser string — it names the project
// and links somewhere a Telegram admin can find out who is asking.
const FEED_UA = 'Mozilla/5.0 (compatible; LvivSecondHandBot/1.0; +https://www.lvivsecondhand.com/)';

function kyivHour() {
  return Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', hour: '2-digit', hourCycle: 'h23' })
      .format(new Date())
  );
}

async function refreshChainFeed(env, ctx) {
  await ensureSchema(env);
  const hour = kyivHour();
  if (hour < POLL_FROM || hour > POLL_TO) return;
  const row = await env.DB.prepare('SELECT day, checked, alerted FROM chain_feed WHERE chain = ?')
    .bind(CHAIN).first();
  if (row && row.checked && Date.now() - Date.parse(row.checked) < POLL_MS) return;

  // Record the attempt *before* making it. A fetch that hangs or throws must
  // still push the next try 45 minutes out, or a failing channel turns into a
  // request every five minutes for as long as it stays broken.
  const nowIso = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO chain_feed (chain, checked) VALUES (?, ?) ' +
    'ON CONFLICT(chain) DO UPDATE SET checked = excluded.checked'
  ).bind(CHAIN, nowIso).run();

  let html;
  try {
    const res = await fetch(CHANNEL_URL, {
      headers: { 'User-Agent': FEED_UA, 'Accept-Language': 'uk,en' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return;
    html = await res.text();
  } catch {
    return; // network, timeout, redirect — all the same here: try again later
  }

  const today = kyivDateStr();
  const out = readChannelPrices(html, today);
  // A promotion is stored whether or not there are prices today: the two are
  // separate facts from separate posts. Only ever written, never cleared — the
  // promo_day check at read time is what retires it, same as for prices.
  if (out.promo) {
    await env.DB.prepare('UPDATE chain_feed SET promo = ?, promo_day = ? WHERE chain = ?')
      .bind(JSON.stringify(out.promo), today, CHAIN).run();
  }
  if (out.ok) {
    await env.DB.prepare(
      'UPDATE chain_feed SET post_id = ?, day = ?, prices = ?, raw = ?, updated = datetime(\'now\') WHERE chain = ?'
    ).bind(out.postId, out.day, JSON.stringify(out.lines), (out.raw || '').slice(0, 2000), CHAIN).run();
    return;
  }
  // Nothing to store. A quiet morning is normal and silent; a post that states a
  // price we could not read means the wording moved, and that is the one failure
  // this feature cannot detect on its own — so it goes to the owner, once a day.
  //
  // The message reports what was seen and stops there. It used to name the cure
  // ("needs a new anchor"), which reads as a diagnosis the parser is in no
  // position to make: the alarm cannot tell a rewritten price list from a post
  // that was never a price list. An anchor added to fit the wrong one of those
  // publishes a single item's price at every branch, so the one judgement the
  // owner has to make is the one the text must not make for them.
  if (out.drift && (!row || row.alerted !== today)) {
    await env.DB.prepare('UPDATE chain_feed SET alerted = ? WHERE chain = ?').bind(today, CHAIN).run();
    tgNotify(
      env, ctx,
      `⚠️ HUMANA price feed: today's post states a price the parser did not recognise, ` +
      `so the app is showing no prices.\n\n` +
      `If this is the chain's daily price list in new wording, worker/chain-feed.mjs ` +
      `needs a new anchor. If it is one item at one branch, nothing is wrong and no ` +
      `change is needed — the feed covers all seven stores, so one item's price must ` +
      `never become the chain's.\n\n${(out.raw || '').slice(0, 500)}`
    );
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    // ── LiqPay: where the buyer lands after paying ──
    // Before the method split because LiqPay may send the buyer back with either
    // a GET or a form POST. It only chooses which "thanks" screen the app shows:
    // the callback below is what fulfils, and it often arrives a moment after
    // the buyer does, so an unfinished payment still gets the thanks screen
    // (which already says it may take a moment) — only a known failure doesn't.
    const lpReturn = /^\/liqpay-return(?:\/([A-Za-z0-9_]{1,40}))?\/?$/.exec(url.pathname);
    if (lpReturn) {
      // The order id: in the path (current checkouts), in the query (checkouts
      // opened before that change), or in the `data` LiqPay may post back.
      let id = lpReturn[1] || url.searchParams.get('id') || '';
      if (!id && request.method === 'POST') {
        try {
          const form = await request.formData();
          id = String(JSON.parse(utf8FromB64(String(form.get('data') || ''))).order_id || '');
        } catch {}
      }
      // Which thanks screen: read back from the prepared payment, so nothing
      // the URL says can steer the redirect.
      let row = null;
      try {
        await ensureSchema(env);
        if (id) row = await env.DB.prepare("SELECT kind, intent, status FROM payments WHERE id = ? AND provider = 'liqpay'").bind(id).first();
      } catch {}
      if (!row) return Response.redirect(APP_URL, 302);
      let intent = {};
      try { intent = JSON.parse(row.intent || '{}'); } catch {}
      const key = row.kind === 'promo' ? 'promoted' : row.kind === 'flashDeal' ? 'flashdeal' : row.kind === 'order' ? 'ordered' : '';
      const val = String((row.kind === 'order' ? intent.item : intent.tier) || '');
      if (!key || !/^[a-z0-9_]{1,16}$/.test(val)) return Response.redirect(APP_URL, 302);
      // The callback usually beats the buyer back; when it hasn't, ask LiqPay
      // rather than assume. Sandbox payments get their own screen, since
      // nothing they buy is published.
      const outcome = row.status === 'failed' ? 'failed' : row.status === 'created' ? await liqpayOrderStatus(env, id) : 'paid';
      const screen = outcome === 'failed' ? 'cancel' : outcome === 'pending' ? 'pending' : liqpaySandbox(env) ? 'test' : val;
      return Response.redirect(`${APP_URL}?${key}=${screen}`, 302);
    }
    if (request.method === 'GET') {
      // ── Барахолка: the public feed, for the site's /market/ page and the
      // bot's buyer filters. Live listings only, public fields only.
      //   ?filter=city&city=<slug> — «Тільки моє місто»
      //   ?filter=ships[&city=<slug>] — «З доставкою до мене»: every listing
      //     that ships nationwide, the buyer's own city first
      //   no filter — everything live
      if (url.pathname === '/api/market') {
        const filter = url.searchParams.get('filter') || '';
        const city = url.searchParams.get('city') || '';
        if (city && !LISTING_CITIES.has(city)) return json({ ok: false, reason: 'bad_city' }, 400, origin);
        if (filter === 'city' && !city) return json({ ok: false, reason: 'bad_city' }, 400, origin);
        try {
          await ensureSchema(env);
          let sql = "SELECT * FROM listings WHERE status = 'live'";
          const args = [];
          if (filter === 'city') { sql += ' AND city = ?'; args.push(city); }
          if (filter === 'ships') sql += ' AND ships_nationwide = 1';
          sql += filter === 'ships' && city ? ' ORDER BY (city = ?) DESC, created_at DESC, rowid DESC' : ' ORDER BY created_at DESC, rowid DESC';
          if (filter === 'ships' && city) args.push(city);
          sql += ' LIMIT 100';
          const res = await env.DB.prepare(sql).bind(...args).all();
          const rows = (res && res.results) || [];
          const stats = await env.DB.prepare(
            "SELECT seller_id, COUNT(CASE WHEN status = 'sold' THEN 1 END) AS sold, MIN(created_at) AS first FROM listings WHERE seller_id IN (SELECT seller_id FROM listings WHERE status = 'live') GROUP BY seller_id"
          ).all();
          const trust = new Map(((stats && stats.results) || []).map((r) => [String(r.seller_id), trustFrom(r.sold, r.first)]));
          const listings = rows.map((r) => publicListing(r, trust.get(String(r.seller_id)) || trustFrom(0, null)));
          return new Response(JSON.stringify({ ok: true, listings }), {
            headers: { ...cors(origin), 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
          });
        } catch { return json({ ok: false, reason: 'unavailable' }, 503, origin); }
      }
      // A live listing's first photo, for the site's cards. The photo lives on
      // Telegram as a file_id; resolving it needs the bot token, which must
      // never reach a browser, so the bytes are fetched here and passed
      // through. Only live listings — a hidden or removed one has no photo.
      if (url.pathname === '/api/market/photo') {
        const id = url.searchParams.get('id') || '';
        if (!/^[a-f0-9-]{1,36}$/.test(id) || !env.BOT_TOKEN) return new Response('not found', { status: 404 });
        const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
        const key = new Request(`https://market-photo.internal/${id}`);
        try {
          await ensureSchema(env);
          const row = await env.DB.prepare("SELECT photo_ids FROM listings WHERE id = ? AND status = 'live'").bind(id).first();
          if (!row) return new Response('not found', { status: 404 });
          if (cache) { const hit = await cache.match(key); if (hit) return hit; }
          const fileId = (JSON.parse(row.photo_ids || '[]') || [])[0];
          if (!fileId) return new Response('not found', { status: 404 });
          const meta = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getFile`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file_id: fileId }),
          }).then((r) => r.json()).catch(() => null);
          const fp = meta && meta.result && meta.result.file_path;
          if (!fp) return new Response('not found', { status: 404 });
          const img = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${fp}`);
          if (!img.ok) return new Response('not found', { status: 404 });
          const out = new Response(await img.arrayBuffer(), {
            headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' },
          });
          if (cache) { try { await cache.put(key, out.clone()); } catch {} }
          return out;
        } catch { return new Response('not found', { status: 404 }); }
      }
      // A bank-transfer invoice, or its act once paid (?doc=act). Opened by the
      // invoice's own token; a wrong token and an unknown id are the same 404.
      if (url.pathname === '/invoice') {
        const id = url.searchParams.get('id') || '';
        const t = url.searchParams.get('t') || '';
        const doc = url.searchParams.get('doc') === 'act' ? 'act' : 'invoice';
        if (!id || !t) return new Response('not found', { status: 404 });
        await ensureSchema(env);
        const row = await env.DB.prepare("SELECT * FROM payments WHERE id = ? AND provider = 'invoice'").bind(id).first();
        let tok = '';
        try { tok = JSON.parse((row && row.intent) || '{}').token || ''; } catch {}
        if (!row || !tok || !safeEqual(t, tok)) return new Response('not found', { status: 404 });
        if (doc === 'act' && row.status !== 'paid') return new Response('Акт буде доступний після оплати рахунку. · The act is available once the invoice is paid.', { status: 409, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
        return new Response(renderInvoice(env, row, doc), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
      }
      if (url.pathname === '/status') {
        let subs = null;
        try { await ensureSchema(env); const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM push_subs').first(); subs = c ? c.n : 0; } catch {}
        return json({ ok: true, push: true, vapidConfigured: !!env.VAPID_PRIVATE, subs, promoConfigured: checkoutReady(env), provider: payProvider(env), testMode: payProvider(env) === 'liqpay' && liqpaySandbox(env) }, 200, origin);
      }
      // Live paid promotions: { storeId: {tier, offer?, until} }. The app merges
      // these onto STORES so the gold pin/badge/offer render automatically.
      if (url.pathname === '/promos') {
        try {
          await ensureSchema(env);
          const res = await env.DB.prepare("SELECT store_id, tier, offer, until, cust_id FROM promos WHERE status = 'active' AND until >= ?").bind(kyivDateStr()).all();
          const out = {};
          for (const r of (res && res.results) || []) {
            const p = { tier: r.tier, until: r.until };
            if (r.offer) p.offer = r.offer;
            // "Manage billing" opens Stripe's portal, which needs the Stripe key;
            // without it the link would only reach a 503.
            if (r.cust_id && env.STRIPE_API_KEY) p.manage = true;
            out[r.store_id] = p;
          }
          return json(out, 200, origin);
        } catch { return json({}, 200, origin); }
      }
      // Today's prices as the chain itself published them this morning, and
      // today's chain-wide promotion if it posted one:
      // { humana: { day, postId, url, lines:[{key, uah|pct}],
      //             promo:{ minPct, maxPct, postId, url } } }
      // Either half may be missing. The app renders its own EN/UA labels from
      // the keys and numbers and links back to the source post.
      //
      // Read-time staleness check, not just write-time: if the poll above stops
      // working the box vanishes rather than freezing on an old number, which is
      // the failure that would actually mislead a shopper standing in the shop.
      // Prices and promotion are each checked against today on their own date.
      if (url.pathname === '/chain-prices') {
        try {
          await ensureSchema(env);
          const today = kyivDateStr();
          const row = await env.DB
            .prepare('SELECT chain, post_id, day, prices, promo, promo_day FROM chain_feed WHERE chain = ?')
            .bind(CHAIN).first();
          if (!row) return json({}, 200, origin);
          const entry = { day: today, lines: [] };
          if (row.day === today && row.prices) {
            const lines = JSON.parse(row.prices);
            if (Array.isArray(lines) && lines.length) {
              entry.postId = row.post_id;
              entry.url = postUrl(row.post_id);
              entry.lines = lines;
            }
          }
          if (row.promo_day === today && row.promo) {
            const p = JSON.parse(row.promo);
            if (p && Number.isInteger(p.postId) && Number.isInteger(p.minPct) && Number.isInteger(p.maxPct)) {
              entry.promo = { minPct: p.minPct, maxPct: p.maxPct, postId: p.postId, url: postUrl(p.postId) };
            }
          }
          if (!entry.lines.length && !entry.promo) return json({}, 200, origin);
          return json({ [row.chain]: entry }, 200, origin);
        } catch { return json({}, 200, origin); }
      }
      // Top contributors by points — the bot's /leaderboard command reads this.
      // Public and read-only: a chat id + points + display name is not sensitive.
      if (url.pathname === '/api/leaderboard') {
        try {
          await ensureSchema(env);
          const res = await env.DB.prepare('SELECT chat_id, name, points FROM contributors WHERE points > 0 ORDER BY points DESC LIMIT 10').all();
          return json((res && res.results) || [], 200, origin);
        } catch { return json([], 200, origin); }
      }
      // Store-bound Stripe Checkout: /promote?store=<id>&tier=<t>&cadence=<c>.
      // Redirects to a hosted checkout carrying the store id so the webhook can
      // fulfil it. Inert (503) until STRIPE_API_KEY is configured.
      if (url.pathname === '/promote') {
        const store = url.searchParams.get('store') || '';
        const tier = url.searchParams.get('tier') || 'featured';
        const cadence = url.searchParams.get('cadence') || 'monthly';
        if (!/^[a-z0-9]{1,12}$/i.test(store) || !PROMO_TIERS.has(tier) || !PROMO_CADENCES.has(cadence)) {
          return new Response('bad request', { status: 400, headers: cors(origin) });
        }
        if (!promoAllowed(store)) return new Response('placements are not sold in this city yet', { status: 403, headers: cors(origin) });
        const run = isRun(cadence) ? PROMO_RUNS[`${tier}_${cadence}`] : null;
        const amount = run ? run.amount : PROMO_AMOUNTS[`${tier}_${cadence}`];
        if (!amount) return new Response('unknown tier', { status: 400, headers: cors(origin) });
        if (payProvider(env) !== 'liqpay') return new Response('checkout not available', { status: 503, headers: cors(origin) });
        return liqpayCheckout(env, {
          kind: 'promo', storeId: store, tier, cadence, amount,
          text: cleanOffer(url.searchParams.get('text')), email: cleanEmail(url.searchParams.get('email')),
        }, {
          lang: url.searchParams.get('lang'),
          description: `Lviv Second Hand — ${TIER_LABEL[tier]}, ${CADENCE_LABEL[cadence]} — магазин ${store}`,
          subscribe: run ? null : (cadence === 'annual' ? 'year' : 'month'),
        });
      }
      // Flash deal: /flash-deal?store=<id>&tier=3h|24h|24h_alert&pin=<optional 4-digit>&text=…
      // A one-off, short-lived sale. The deal text is required up front and held
      // with the prepared payment, so only a completed payment publishes it; a
      // matching PIN publishes it immediately instead of waiting on the owner.
      // See fulfilFlashDeal().
      if (url.pathname === '/flash-deal') {
        const store = url.searchParams.get('store') || '';
        const tierKey = url.searchParams.get('tier') || '';
        const pin = clean(url.searchParams.get('pin'), 4);
        const tier = FLASH_DEAL_TIERS[tierKey];
        if (/^[a-z0-9]{1,12}$/i.test(store) && !promoAllowed(store)) return new Response('placements are not sold in this city yet', { status: 403, headers: cors(origin) });
        if (!/^[a-z0-9]{1,12}$/i.test(store) || !tier) {
          return new Response('bad request', { status: 400, headers: cors(origin) });
        }
        if (payProvider(env) !== 'liqpay') return new Response('checkout not available', { status: 503, headers: cors(origin) });
        const text = cleanText(url.searchParams.get('text'), DEAL_MAX);
        if (!text) return new Response('deal text required', { status: 400, headers: cors(origin) });
        return liqpayCheckout(env, {
          kind: 'flashDeal', storeId: store, tier: tierKey, pin: pin || null, amount: tier.amount, text,
          email: cleanEmail(url.searchParams.get('email')),
        }, { lang: url.searchParams.get('lang'), description: `Lviv Second Hand — ${tier.label} — магазин ${store}` });
      }
      // Owner taps this from the Telegram notification to approve & publish a
      // flash deal that didn't have a matching PIN. GET (not POST) so it works
      // as a plain tappable link — Telegram auto-linkifies a bare URL even in
      // a plain-text message.
      //
      // Authorised by the deal's own token, not ADMIN_KEY. It authorises this
      // one deal and nothing else, and it is burned on approval, so a link that
      // resurfaces from a forward or a synced chat backup is already inert.
      //
      // A wrong token, an unknown id, and an already-decided deal are all 404,
      // deliberately indistinguishable: anything else lets the endpoint be used
      // to discover which deal ids exist and what state they are in. The cost is
      // that a second tap says "not found" rather than "already approved" — the
      // first tap already reported the outcome, and the map shows it.
      //
      // Rows created before the token column exists have token '' and are
      // refused outright rather than matching an empty ?t=.
      if (url.pathname === '/flash-deal/approve') {
        const id = url.searchParams.get('id') || '';
        const t = url.searchParams.get('t') || '';
        if (!id || !t) return new Response('bad request', { status: 400 });
        await ensureSchema(env);
        const row = await env.DB.prepare('SELECT * FROM flash_deals WHERE id = ?').bind(id).first();
        if (!row || !row.token || !safeEqual(t, row.token)) return new Response('not found', { status: 404 });
        if (row.status !== 'pending') return new Response('not found', { status: 404 });
        try {
          await dispatchMapPatch(env, row.store_id, {
            flashDeal: { text: row.text, startsAt: row.starts_at, expiresAt: row.expires_at, alert: !!row.alert },
          });
        } catch (e) {
          return new Response('dispatch failed — check GH_PAT and the map-update workflow logs', { status: 502 });
        }
        // Token cleared in the same statement that settles the status, so there
        // is no window in which an approved deal still has a live token.
        await env.DB.prepare("UPDATE flash_deals SET status = 'approved', token = '' WHERE id = ?").bind(id).run();
        if (row.alert) await broadcastFlashDeal(env, ctx, row.store_id, row.text, row.expires_at);
        return new Response(`✅ Flash deal approved and published for ${row.store_id}.`, { status: 200 });
      }
      // Owner taps the approve link on a queued Instagram advertisement. Same
      // GET-so-Telegram-linkifies-it shape and same per-item token as
      // /flash-deal/approve above. This is the ONLY route from a paid ad to the
      // public feed — nothing in the queue publishes without a human here.
      if (url.pathname === '/ad/approve' || url.pathname === '/ad/reject') {
        const id = url.searchParams.get('id') || '';
        const t = url.searchParams.get('t') || '';
        if (!id || !t) return new Response('bad request', { status: 400 });
        await ensureSchema(env);
        const row = await env.DB.prepare('SELECT * FROM instagram_ads WHERE id = ?').bind(id).first();
        // Same 404 for a missing row and a wrong token, so the endpoint cannot
        // be used to enumerate which ad ids exist.
        if (!row || !row.token || !safeEqual(t, row.token)) return new Response('not found', { status: 404 });
        // Idempotent: tapping an old link twice, or after deciding, says so
        // rather than double-posting. Telegram link previews can and do fetch
        // these URLs, so a second GET must never be a second publish.
        //
        // Tested for DECIDED, not for 'pending'. The previous form demanded
        // 'pending' while createAdRow wrote 'rendering' and nothing ever
        // transitioned between them, so every approve tap on every real ad
        // returned 200 "already rendering" and published nothing — the whole
        // paid-ad queue had no exit. Checking the decided states instead also
        // means rows created before this fix stay approvable, with no data
        // migration on a path that runs per request.
        if (row.status === 'published' || row.status === 'rejected') {
          return new Response(`already ${row.status}`, { status: 200 });
        }

        // Single use: the token is cleared on decision, so a link that leaks
        // later — from a forward, a screenshot, a synced chat backup — cannot
        // act on the ad even before the status check would catch it.
        if (url.pathname === '/ad/reject') {
          await env.DB.prepare("UPDATE instagram_ads SET status = 'rejected', token = '', decided = datetime('now') WHERE id = ?").bind(id).run();
          return new Response(`❌ Ad ${id} rejected. Nothing was posted.`, { status: 200 });
        }
        try {
          await dispatchGitHub(env, 'instagram_ad_publish', { image: row.image_path, caption_path: row.caption_path, ad_id: id });
        } catch (e) {
          return new Response('dispatch failed — check GH_PAT and the instagram-ad workflow logs', { status: 502 });
        }
        await env.DB.prepare("UPDATE instagram_ads SET status = 'published', token = '', decided = datetime('now') WHERE id = ?").bind(id).run();
        return new Response(`✅ Ad ${id} approved — publishing to Instagram now.`, { status: 200 });
      }
      // Owner taps ✅ / ❌ in Telegram on a community submission. Approval is
      // the only path to GitHub (or to a PIN) — nothing the app POSTs reaches
      // either without it.
      if (url.pathname === '/submit/approve' || url.pathname === '/submit/reject') {
        if (!env.ADMIN_KEY || url.searchParams.get('key') !== env.ADMIN_KEY) return new Response('unauthorized', { status: 401 });
        const id = url.searchParams.get('id') || '';
        if (!id) return new Response('bad request', { status: 400 });
        await ensureSchema(env);
        const row = await env.DB.prepare('SELECT * FROM submissions WHERE id = ?').bind(id).first();
        if (!row) return new Response('not found', { status: 404 });
        if (row.status !== 'pending') {
          // Re-tapping is common (Telegram links get pressed twice) — report the
          // settled outcome instead of erroring or acting a second time.
          return new Response(row.status === 'approved'
            ? `Already approved.${row.issue_url ? '\n' + row.issue_url : ''}${row.pin ? '\nPIN: ' + row.pin : ''}`
            : `Already ${row.status}.`, { status: 200 });
        }
        if (url.pathname === '/submit/reject') {
          await env.DB.prepare("UPDATE submissions SET status = 'rejected' WHERE id = ?").bind(id).run();
          return new Response('❌ Rejected. Nothing was published.', { status: 200 });
        }
        let payload; try { payload = JSON.parse(row.payload); } catch { payload = null; }
        if (!payload) return new Response('corrupt submission', { status: 500 });

        if (row.kind === 'claim') {
          const pin = generatePin();
          await env.DB.prepare('INSERT INTO store_pins (store_id, pin) VALUES (?, ?) ON CONFLICT(store_id) DO UPDATE SET pin = excluded.pin')
            .bind(row.store_id, pin).run();
          await env.DB.prepare("UPDATE submissions SET status = 'approved', pin = ? WHERE id = ?").bind(pin, id).run();
          return new Response(
            `✅ Claim approved for ${row.store_id}.\n\nPIN: ${pin}\n\n` +
            `Pass this to the store owner. Entering it on a flash-deal purchase publishes their deal immediately, with no review.`,
            { status: 200 });
        }
        // A contribution's corrections to existing stores are structured, so
        // they go straight down the automated pipeline in fill-gaps mode. New
        // stores and removals cannot: a patch can neither create nor delete an
        // entry, and both are decisions a person should make anyway. An issue is
        // raised only for those — and only if there are any.
        //
        // Owner submissions stay on the issue path regardless: their fields
        // arrive as prose ("last restocked 2026-08-19, every 14 days"), and
        // parsing that unattended would be guessing.
        let patches = [], adds = [], removes = [];
        if (row.kind === 'contribution') {
          patches = contributionPatches(payload);
          adds = contributionAdds(payload);
          removes = contributionRemoves(payload);
          if (patches.length || adds.length || removes.length) {
            try {
              // Default (overwrite) mode: the moderator has just read an
              // itemised list of every change and approved it. A correction
              // only ever disagrees with what's on the map — that is what makes
              // it a correction — so refusing to overwrite would mean the one
              // thing this pipeline could never ship is a fix.
              await dispatchContribution(env, { patches, adds, removes });
            } catch (e) {
              return new Response('map-patch dispatch failed — check GH_PAT and the update-map workflow logs', { status: 502 });
            }
          }
        }

        // Everything a contribution can express now goes down the pipeline, so
        // an issue is only for the other submission kinds. The workflow raises
        // its own issue for whatever it declined — a contested value, an
        // addition that looked like a duplicate — so nothing is lost silently.
        const needsIssue = row.kind !== 'contribution';

        let issueUrl = null;
        if (needsIssue) {
          try {
            const issue = renderSubmissionIssue(row.kind, payload);
            issueUrl = await createGithubIssue(env, issue.title, issue.body, issue.labels);
          } catch (e) {
            return new Response('issue creation failed — check GH_PAT and that it still has repo scope', { status: 502 });
          }
        }
        await env.DB.prepare("UPDATE submissions SET status = 'approved', issue_url = ? WHERE id = ?").bind(issueUrl, id).run();

        const bits = [];
        if (patches.length) bits.push(`${patches.length} correction(s)`);
        if (adds.length) bits.push(`${adds.length} new store(s)`);
        if (removes.length) bits.push(`${removes.length} removal(s)`);
        const applied = bits.length
          ? `🤖 Sent to the map pipeline: ${bits.join(', ')}.\nIt ships in a couple of minutes. An addition landing on top of an existing pin is held back and raised as its own issue; everything else applies as submitted.\n\n`
          : '';
        return new Response(issueUrl
          ? `✅ Approved.\n\n${applied}Issue created:\n${issueUrl}`
          : `✅ Approved.\n\n${applied}Nothing needed a human — no issue opened.`, { status: 200 });
      }
      // Owner taps this from the "1 of 2" restock notification to publish a
      // single report without waiting for a second one. Same GET-so-Telegram-
      // linkifies-it shape, but still on the older ADMIN_KEY-in-the-URL gate
      // (like /submit/approve) rather than a per-item token — this link travels
      // through Telegram too, so it deserves the same treatment as the ad and
      // flash-deal links have had.
      if (url.pathname === '/restock/approve') {
        if (!env.ADMIN_KEY || url.searchParams.get('key') !== env.ADMIN_KEY) return new Response('unauthorized', { status: 401 });
        const store = url.searchParams.get('store') || '';
        const date = url.searchParams.get('date') || '';
        if (!/^[a-z0-9]{1,12}$/i.test(store) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return new Response('bad request', { status: 400 });
        await ensureSchema(env);
        try {
          const published = await publishRestockDate(env, store, date);
          return new Response(published
            ? `✅ Restock date ${date} published for ${store}.`
            : `Already published for ${store} on ${date}.`, { status: 200 });
        } catch (e) {
          return new Response('dispatch failed — check GH_PAT and the map-update workflow logs', { status: 502 });
        }
      }
      // À la carte one-off: /order?store=<id>&item=deal|poster|push&email=…. Unlike
      // /promote this buys a service the owner delivers by hand, so the payment
      // records an order rather than a placement. Nothing in the app changes.
      if (url.pathname === '/order') {
        const store = url.searchParams.get('store') || '';
        const item = url.searchParams.get('item') || '';
        if (!/^[a-z0-9]{1,12}$/i.test(store) || !ORDER_ITEMS[item]) {
          return new Response('bad request', { status: 400, headers: cors(origin) });
        }
        if (!promoAllowed(store)) return new Response('placements are not sold in this city yet', { status: 403, headers: cors(origin) });
        if (payProvider(env) !== 'liqpay') return new Response('checkout not available', { status: 503, headers: cors(origin) });
        // Arranged by hand, so we must be able to reach the buyer.
        const email = cleanEmail(url.searchParams.get('email'));
        if (!email) return new Response('email required', { status: 400, headers: cors(origin) });
        return liqpayCheckout(env, {
          kind: 'order', storeId: store, item, amount: ORDER_ITEMS[item].amount, currency: 'uah',
          text: cleanOffer(url.searchParams.get('text')), email,
        }, { lang: url.searchParams.get('lang'), description: `Lviv Second Hand — ${ORDER_ITEMS[item].label} — магазин ${store}` });
      }
      // Owner's queue of à la carte orders to fulfil. Private: these carry buyer
      // emails, so it is gated on the same ADMIN_KEY as the broadcast test.
      // ── Unique-visitor stats for the bot's /admin → Visitors view ──
      // Accepts the key as a query parameter as well as the header, because the
      // caller is a Worker-to-Worker fetch rather than a browser, and the bot
      // already passes ADMIN_KEY that way elsewhere.
      if (url.pathname === '/api/stats') {
        const key = request.headers.get('X-Admin-Key') || url.searchParams.get('key') || '';
        if (!env.ADMIN_KEY || key !== env.ADMIN_KEY) return json({ ok: false, reason: 'unauthorized' }, 401, origin);
        try {
          await ensureSchema(env);
          const today = new Date().toISOString().slice(0, 10);
          const ago = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
          const uniq = async (from) => {
            const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM visits WHERE day >= ?').bind(from).first();
            return (r && r.n) || 0;
          };
          // Distinct visitors over a range is NOT the sum of daily uniques — the
          // same person on two days is two rows. Counting distinct vid across the
          // window would under-report instead, since the id is day-scoped by
          // design. So these are visits-days, and the response labels them so the
          // bot can say what the number actually means.
          const [d1, d7, d30, dAll] = await Promise.all([uniq(today), uniq(ago(6)), uniq(ago(29)), uniq('0000-00-00')]);
          const daily = await env.DB.prepare(
            'SELECT day, COUNT(*) AS n FROM visits WHERE day >= ? GROUP BY day ORDER BY day DESC'
          ).bind(ago(13)).all();
          const first = await env.DB.prepare('SELECT MIN(day) AS d FROM visits').first();
          const ev = await env.DB.prepare(
            'SELECT COUNT(*) AS n FROM events WHERE day >= ?'
          ).bind(ago(29)).first();
          // The whole point of collecting src: which channel actually sends
          // people to a shop. Only store_open counts here — a filter tap is not
          // a visit to a store, and counting it would flatter whichever channel
          // sends the most idle browsers.
          const bySrc = await env.DB.prepare(
            "SELECT src, COUNT(*) AS n FROM events WHERE day >= ? AND type = 'store_open' AND src IS NOT NULL GROUP BY src ORDER BY n DESC"
          ).bind(ago(29)).all();
          // Arrivals by channel: app opens (the once-per-tab app_open beacon)
          // and static store/chain page views, per src, over 7 and 30 days.
          // Untagged arrivals are their own "(none)" row rather than dropped —
          // how much is still unattributed is itself the number to watch. The
          // label cannot collide with a real tag: src is stripped to
          // [A-Za-z0-9_-] on the way in. Tags: shared/attribution.mjs.
          const arrivals = (from) => env.DB.prepare(
            "SELECT COALESCE(src, '(none)') AS src," +
            " SUM(CASE WHEN type = 'action' THEN 1 ELSE 0 END) AS opens," +
            " SUM(CASE WHEN type = 'page_view' THEN 1 ELSE 0 END) AS views" +
            " FROM events WHERE day >= ? AND ((type = 'action' AND key = 'app_open') OR type = 'page_view')" +
            ' GROUP BY 1 ORDER BY opens + views DESC, src LIMIT 50'
          ).bind(from).all().then((r) => (r && r.results) || []);
          const [arrivals7, arrivals30] = await Promise.all([arrivals(ago(6)), arrivals(ago(29))]);
          return json({
            ok: true,
            today: d1, last7: d7, last30: d30, allTime: dAll,
            since: (first && first.d) || null,
            events30: (ev && ev.n) || 0,
            storeOpensBySrc30: (bySrc && bySrc.results) || [],
            arrivalsBySrc7: arrivals7,
            arrivalsBySrc30: arrivals30,
            daily: (daily && daily.results) || [],
          }, 200, origin);
        } catch (e) {
          return json({ ok: false, reason: 'db error' }, 500, origin);
        }
      }
      if (url.pathname === '/orders') {
        if (!env.ADMIN_KEY || request.headers.get('X-Admin-Key') !== env.ADMIN_KEY) {
          return json({ ok: false, reason: 'unauthorized' }, 401, origin);
        }
        try {
          await ensureSchema(env);
          const only = url.searchParams.get('status');
          const q = only
            ? env.DB.prepare('SELECT * FROM orders WHERE status = ? ORDER BY created DESC LIMIT 200').bind(only)
            : env.DB.prepare('SELECT * FROM orders ORDER BY created DESC LIMIT 200');
          const res = await q.all();
          return json({ ok: true, orders: (res && res.results) || [] }, 200, origin);
        } catch { return json({ ok: false, reason: 'db_error' }, 500, origin); }
      }
      // Is the customer portal actually usable? /billing only reaches Stripe once a
      // real subscription exists, so until the first sale there is no way to tell a
      // working setup from a missing key permission or an unsaved portal config.
      // This asks Stripe directly, using a customer id that cannot exist: the request
      // never creates anything, and the error it comes back with names the problem.
      //   403 / "permission"      → the restricted key lacks Billing Portal Sessions
      //   "...configuration..."   → key is fine, no portal configuration saved yet
      //   "No such customer"      → both are fine; it got all the way to the lookup
      if (url.pathname === '/billing-selftest') {
        if (!env.ADMIN_KEY || request.headers.get('X-Admin-Key') !== env.ADMIN_KEY) {
          return json({ ok: false, reason: 'unauthorized' }, 401, origin);
        }
        const r = await probePortal(env);
        return json({
          ok: r.state === 'ready', state: r.state,
          hint: PORTAL_HINTS[r.state] || 'Unrecognised Stripe response — see stripeMessage',
          stripeStatus: r.status, stripeMessage: r.msg,
        }, 200, origin);
      }
      // Self-service billing: /billing?store=<id> sends the paying store to the
      // Stripe customer portal (change tier, update card, cancel) so none of that
      // has to come through the owner. Needs the restricted key to also carry
      // "Billing Portal Sessions: Write" plus a saved portal configuration —
      // without either, this 404s/502s and the app simply hides the link.
      if (url.pathname === '/billing') {
        const store = url.searchParams.get('store') || '';
        if (!/^[a-z0-9]{1,12}$/i.test(store)) return new Response('bad request', { status: 400, headers: cors(origin) });
        if (!env.STRIPE_API_KEY) return new Response('billing not configured', { status: 503, headers: cors(origin) });
        let cust = null;
        try {
          await ensureSchema(env);
          const row = await env.DB.prepare('SELECT cust_id FROM promos WHERE store_id = ?').bind(store).first();
          cust = row && row.cust_id;
        } catch {}
        if (!cust) return new Response('no subscription', { status: 404, headers: cors(origin) });
        const form = new URLSearchParams();
        form.set('customer', cust);
        form.set('return_url', APP_URL);
        form.set('locale', stripeLocale(url.searchParams.get('lang')));
        try {
          const res = await fetch('https://api.stripe.com/v1/billing_portal/sessions', {
            method: 'POST',
            headers: { Authorization: `Bearer ${env.STRIPE_API_KEY}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: form,
          });
          const data = await res.json();
          if (!res.ok || !data.url) return new Response('billing error', { status: 502, headers: cors(origin) });
          return Response.redirect(data.url, 302);
        } catch { return new Response('billing error', { status: 502, headers: cors(origin) }); }
      }
      return new Response('ok', { status: 200, headers: cors(origin) });
    }
    if (request.method !== 'POST') return new Response('method not allowed', { status: 405, headers: cors(origin) });

    // ── LiqPay callback: the paid (or failed, refunded, cancelled) event ──
    // Form-encoded data + signature, verified with the private key before
    // anything is read. Before rate limiting, like the Stripe webhook below.
    // Inert (503) until the LiqPay keys are set.
    if (url.pathname === '/liqpay-callback') {
      // Gated on the keys, not on PAY_PROVIDER: switching new checkouts back to
      // Stripe must not stop renewals, cancellations and refunds of LiqPay
      // subscriptions already sold — the Stripe webhook is treated the same way.
      if (!liqpayKeys(env)) return new Response('not configured', { status: 503 });
      let form;
      try { form = await request.formData(); } catch { return new Response('bad request', { status: 400 }); }
      const data = String(form.get('data') || '');
      const sig = String(form.get('signature') || '');
      if (!data || !safeEqual(sig, await liqpaySign(env.LIQPAY_PRIVATE_KEY, data))) return new Response('bad signature', { status: 400 });
      let d; try { d = JSON.parse(utf8FromB64(data)); } catch { return new Response('bad data', { status: 400 }); }
      try {
        await ensureSchema(env);
        await applyLiqpayCallback(env, ctx, d);
      } catch {
        // Every step is idempotent (the payments ledger), so a retry is safe —
        // and a failed delivery is only retried if LiqPay is told it failed.
        return new Response('error', { status: 500 });
      }
      return new Response('ok', { status: 200 });
    }

    // ── Stripe webhook ──
    // The site no longer sells through Stripe, but the account stays and is
    // shared with another business, so its events keep arriving: verify them,
    // apply any that are ours (renewals/cancellations of an old subscription),
    // answer 200 to the rest. Handled before rate-limiting/JSON-parse because
    // the raw body is needed for signature verification. Inert (503) until
    // STRIPE_WEBHOOK_SECRET is set.
    if (url.pathname === '/stripe-webhook') {
      if (!env.STRIPE_WEBHOOK_SECRET) return new Response('not configured', { status: 503 });
      const payload = await request.text();
      const sig = request.headers.get('Stripe-Signature') || '';
      if (!(await verifyStripeSig(payload, sig, env.STRIPE_WEBHOOK_SECRET))) return new Response('bad signature', { status: 400 });
      let ev; try { ev = JSON.parse(payload); } catch { return new Response('bad json', { status: 400 }); }
      try {
        await ensureSchema(env);
        await applyStripeEvent(env, ev, ctx);
      } catch {
        // A delivery that threw is answered 5xx so Stripe redelivers it. Safe:
        // the payments ledger makes every step idempotent, and fulfilOnce() has
        // already left the payment claimable and told the owner.
        return new Response('error', { status: 500 });
      }
      return new Response('ok', { status: 200 });
    }

    // Per-IP rate limit (guarded — skip if binding absent).
    if (env.RATE_LIMITER) {
      const ip = request.headers.get('CF-Connecting-IP') || 'anon';
      const { success } = await env.RATE_LIMITER.limit({ key: ip });
      if (!success) return new Response('rate limited', { status: 429, headers: cors(origin) });
    }

    // ── Admin: broadcast a test push to every subscription (server-side verify) ──
    if (url.pathname === '/admin/test') {
      if (!env.ADMIN_KEY || request.headers.get('X-Admin-Key') !== env.ADMIN_KEY) return json({ ok: false, reason: 'unauthorized' }, 401, origin);
      if (!env.VAPID_PRIVATE) return json({ ok: false, reason: 'push_not_configured' }, 503, origin);
      await ensureSchema(env);
      const res = await env.DB.prepare('SELECT endpoint, p256dh, auth FROM push_subs').all();
      const subs = (res && res.results) || [];
      const payload = JSON.stringify({
        title: '✅ Server test — Lviv Second Hand',
        body: 'This test push was sent from the server. Restock alerts are working!',
        url: APP_URL,
        tag: 'admin-test',
      });
      let sent = 0;
      for (const s of subs) { try { await sendPush(s, payload, env); sent++; } catch {} }
      return json({ ok: true, count: subs.length, sent }, 200, origin);
    }

    let body;
    try {
      const text = await request.text();
      if (text.length > MAX_BODY) return new Response('too large', { status: 413, headers: cors(origin) });
      body = JSON.parse(text);
    } catch {
      return new Response('bad json', { status: 400, headers: cors(origin) });
    }

    // ── Field-scout deep link: sign a short-lived token identifying a store,
    // for the ?agent_mode=true flow in index.html to hand off to the Telegram
    // bot. Inert until BOUNTY_SECRET is set (must match the bot Worker's).
    if (url.pathname === '/api/bounty/stash') {
      if (!env.BOUNTY_SECRET) return json({ ok: false, reason: 'not_configured' }, 503, origin);
      const storeId = body && body.storeId;
      if (typeof storeId !== 'string' || !/^[a-z0-9]{1,12}$/i.test(storeId)) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      const token = await signBountyToken(env, storeId);
      return json({ token, deepLink: `https://t.me/${TG_BOT_USERNAME}?start=bounty_${token}` }, 200, origin);
    }

    // ── Flash-deal Telegram subscribers (store_subs) — called by the bot
    // Worker, not the browser, when someone opens t.me/…?start=sub_<storeId>
    // or sends /stop. Low-stakes (opting a chat id into a marketing message,
    // nothing sensitive), so no signature — the per-IP rate limit above and
    // basic shape validation are enough.
      // Creates a queue row for an ad the workflow is already rendering — the
    // hand-run test path. Without it a hand-queued ad has no row, so its
    // approve link 404s and the whole approve→publish half cannot be
    // exercised without taking a real payment.
    //
    // POST with the key in a header, not a URL: this one IS the admin
    // credential, and it travels machine-to-machine, never through Telegram.
    if (url.pathname === '/api/ad/register') {
      if (!env.ADMIN_KEY || !safeEqual(request.headers.get('X-Admin-Key') || '', env.ADMIN_KEY)) {
        return json({ ok: false, reason: 'unauthorized' }, 401, origin);
      }
      const storeId = body && body.storeId;
      const text = body && body.text;
      if (typeof storeId !== 'string' || !/^[a-z0-9_]{1,24}$/i.test(storeId) || typeof text !== 'string' || !text.trim()) {
        return json({ ok: false, reason: 'bad_request' }, 400, origin);
      }
      const made = await createAdRow(env, {
        storeId, text: text.slice(0, 120), tier: (body && body.tier) || '',
      });
      return json({ ok: true, ...made }, 200, origin);
    }
    // Bank-transfer invoices — the bot's /invoice and /paid. Owner-only through
    // the bot, so gated on ADMIN_KEY like the other bot-only routes.
    if (url.pathname === '/api/invoice/create' || url.pathname === '/api/invoice/paid') {
      if (!env.ADMIN_KEY || !safeEqual(request.headers.get('X-Admin-Key') || '', env.ADMIN_KEY)) {
        return json({ ok: false, reason: 'unauthorized' }, 401, origin);
      }
      if (url.pathname === '/api/invoice/paid') {
        const ref = body && body.id;
        if (typeof ref !== 'string' || !/^(inv-)?\d{4}-\d{3,}$/.test(ref)) return json({ ok: false, reason: 'bad_request' }, 400, origin);
        return json(await markInvoicePaid(env, ctx, ref), 200, origin);
      }
      const storeId = body && body.storeId;
      if (typeof storeId !== 'string' || !/^[a-z0-9]{1,12}$/i.test(storeId)) return json({ ok: false, reason: 'bad_request' }, 400, origin);
      const r = await createInvoice(env, { storeId, tier: body.tier, cadence: body.cadence, item: body.item, buyer: body.buyer });
      return json(r, r.ok ? 200 : (r.reason === 'seller_not_configured' ? 503 : 400), origin);
    }
    if (url.pathname === '/api/sub') {
      // Bot-only: the Telegram Worker is the sole caller, over a service
      // binding. Gated on ADMIN_KEY because these write and delete another
      // person's subscriptions from a chat id supplied in the body, and
      // Telegram chat ids are enumerable integers — ungated, /api/unsub-all
      // let anyone unsubscribe anyone from everything, and its siblings let
      // anyone subscribe an arbitrary chat. Same header gate as
      // /api/ad/register; the browser never calls any of the three.
      if (!env.ADMIN_KEY || !safeEqual(request.headers.get('X-Admin-Key') || '', env.ADMIN_KEY)) {
        return json({ ok: false, reason: 'unauthorized' }, 401, origin);
      }
      const storeId = body && body.storeId;
      const chatId = body && body.chatId;
      if (typeof storeId !== 'string' || !/^[a-z0-9]{1,12}$/i.test(storeId)
          || (typeof chatId !== 'string' && typeof chatId !== 'number')) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      await ensureSchema(env);
      await env.DB.prepare('INSERT INTO store_subs (store_id, chat_id) VALUES (?, ?) ON CONFLICT DO NOTHING')
        .bind(storeId, String(chatId)).run();
      return new Response(null, { status: 204, headers: cors(origin) });
    }
    // Telegram restock follow. The bot computes next/cycle from its own store
    // data and posts them here, because this Worker has the D1 binding and the
    // bot has the store list — neither has both.
    if (url.pathname === '/api/rsub') {
      // Bot-only: the Telegram Worker is the sole caller, over a service
      // binding. Gated on ADMIN_KEY because these write and delete another
      // person's subscriptions from a chat id supplied in the body, and
      // Telegram chat ids are enumerable integers — ungated, /api/unsub-all
      // let anyone unsubscribe anyone from everything, and its siblings let
      // anyone subscribe an arbitrary chat. Same header gate as
      // /api/ad/register; the browser never calls any of the three.
      if (!env.ADMIN_KEY || !safeEqual(request.headers.get('X-Admin-Key') || '', env.ADMIN_KEY)) {
        return json({ ok: false, reason: 'unauthorized' }, 401, origin);
      }
      const storeId = body && body.storeId;
      const chatId = body && body.chatId;
      if (typeof storeId !== 'string' || !/^[a-z0-9]{1,12}$/i.test(storeId)
          || (typeof chatId !== 'string' && typeof chatId !== 'number')) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      const next = body && body.next;
      if (typeof next !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(next)) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      const cycleRaw = Number(body && body.cycle);
      const cycle = (cycleRaw >= 1 && cycleRaw <= 90) ? Math.round(cycleRaw) : 7;
      const name = String((body && body.name) || '').slice(0, 120);
      await ensureSchema(env);
      // REPLACE, not DO NOTHING: following again should refresh a stale
      // next/cycle rather than silently keep the old prediction.
      await env.DB.prepare(
        'INSERT INTO tg_restock_subs (chat_id, store_id, name, next, cycle) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT(chat_id, store_id) DO UPDATE SET name = excluded.name, next = excluded.next, cycle = excluded.cycle'
      ).bind(String(chatId), storeId, name, next, cycle).run();
      return new Response(null, { status: 204, headers: cors(origin) });
    }
    if (url.pathname === '/api/unsub-all') {
      // Bot-only: the Telegram Worker is the sole caller, over a service
      // binding. Gated on ADMIN_KEY because these write and delete another
      // person's subscriptions from a chat id supplied in the body, and
      // Telegram chat ids are enumerable integers — ungated, /api/unsub-all
      // let anyone unsubscribe anyone from everything, and its siblings let
      // anyone subscribe an arbitrary chat. Same header gate as
      // /api/ad/register; the browser never calls any of the three.
      if (!env.ADMIN_KEY || !safeEqual(request.headers.get('X-Admin-Key') || '', env.ADMIN_KEY)) {
        return json({ ok: false, reason: 'unauthorized' }, 401, origin);
      }
      const chatId = body && body.chatId;
      if (typeof chatId !== 'string' && typeof chatId !== 'number') {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      await ensureSchema(env);
      await env.DB.prepare('DELETE FROM store_subs WHERE chat_id = ?').bind(String(chatId)).run();
      // /stop says "unsubscribe from everything", so it has to mean both lists.
      await env.DB.prepare('DELETE FROM tg_restock_subs WHERE chat_id = ?').bind(String(chatId)).run();
      return new Response(null, { status: 204, headers: cors(origin) });
    }

    // ── Community submission: contribution / owner submission / store claim ──
    // Stored pending; the owner approves or rejects from Telegram. Nothing
    // reaches GitHub (or grants a PIN) without that tap.
    if (url.pathname === '/api/submit') {
      const kind = body && body.kind;
      const payload = body && body.payload;
      const storeId = (body && body.storeId) || null;
      if (!SUB_KINDS.has(String(kind || '')) || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      if (storeId !== null && !/^[a-z0-9]{1,12}$/i.test(String(storeId))) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      // A claim is about one specific store, so it is meaningless without one.
      if (kind === 'claim' && !storeId) return new Response('bad request', { status: 400, headers: cors(origin) });
      const payloadJson = JSON.stringify(payload);
      if (payloadJson.length > SUB_MAX_JSON) return new Response('too large', { status: 413, headers: cors(origin) });
      await ensureSchema(env);
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
      await env.DB.prepare("INSERT INTO submissions (id, kind, store_id, payload, status) VALUES (?, ?, ?, ?, 'pending')")
        .bind(id, kind, storeId, payloadJson).run();
      const approve = env.ADMIN_KEY ? `${WORKER_URL}/submit/approve?id=${id}&key=${encodeURIComponent(env.ADMIN_KEY)}` : null;
      const reject = env.ADMIN_KEY ? `${WORKER_URL}/submit/reject?id=${id}&key=${encodeURIComponent(env.ADMIN_KEY)}` : null;
      tgNotify(env, ctx,
        submissionSummary(kind, storeId, payload) + '\n\n' +
        (approve
          ? `✅ Approve:\n${approve}\n\n❌ Reject:\n${reject}`
          : '(Set ADMIN_KEY to get one-tap approve/reject links here.)') +
        (storeId ? `\n\n${storeLink(storeId)}` : ''));
      return json({ ok: true, id }, 200, origin);
    }
    // Owner taps ✅ in Telegram. A contribution or owner submission becomes a
    // GitHub issue; a claim mints the store's PIN. GET so Telegram linkifies it,
    // ADMIN_KEY-gated like every other approve route here.
    if (url.pathname === '/submit/approve' || url.pathname === '/submit/reject') {
      return new Response('use GET', { status: 405, headers: cors(origin) });
    }

    // ── Crowdsourced restock confirmation ──
    // One tap from the store page: "fresh stock today?". Deliberately carries
    // no identity — dedup happens server-side on a salted hash of the client
    // IP (see reportFingerprint), which is never stored.
    if (url.pathname === '/api/restock/report') {
      const storeId = body && body.storeId;
      const date = body && body.date;
      if (!/^[a-z0-9]{1,12}$/i.test(String(storeId || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      // A date far from today is either a bug or someone trying to shift a
      // store's cycle; either way it has no business reaching the map.
      const parsed = Date.parse(date + 'T00:00:00Z');
      if (isNaN(parsed) || Math.abs(Date.now() - parsed) > RESTOCK_MAX_DAYS_OFF * 86400000) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      await ensureSchema(env);
      const ip = request.headers.get('CF-Connecting-IP') || 'anon';
      const fp = await reportFingerprint(env, storeId, date, ip);
      await env.DB.prepare('INSERT INTO restock_reports (fp, store_id, report_date) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
        .bind(fp, storeId, date).run();
      const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM restock_reports WHERE store_id = ? AND report_date = ?')
        .bind(storeId, date).first();
      const count = (row && row.n) || 0;
      if (count >= RESTOCK_CONFIRM_THRESHOLD) {
        try {
          const published = await publishRestockDate(env, storeId, date);
          if (published) {
            tgNotify(env, ctx, `📦 Restock confirmed by ${count} people — published\n\nStore: ${storeId}\nDate:  ${date}\n\n${storeLink(storeId)}`);
          }
        } catch (e) {
          tgNotify(env, ctx, `⚠️ Restock for ${storeId} (${date}) hit ${count} reports but failed to dispatch — check GH_PAT and the map-update workflow logs.`);
          return json({ ok: true, count, published: false }, 200, origin);
        }
        return json({ ok: true, count, published: true }, 200, origin);
      }
      // First sighting: tell the owner, with a link to publish it themselves
      // rather than wait for a second person to walk past the same shop.
      if (count === 1) {
        const link = env.ADMIN_KEY
          ? `${WORKER_URL}/restock/approve?store=${encodeURIComponent(storeId)}&date=${encodeURIComponent(date)}&key=${encodeURIComponent(env.ADMIN_KEY)}`
          : null;
        tgNotify(env, ctx,
          `📦 Restock reported (1 of ${RESTOCK_CONFIRM_THRESHOLD})\n\nStore: ${storeId}\nDate:  ${date}\n\n` +
          (link ? `Publish now without waiting for a second report:\n${link}\n\n` : '') +
          `${storeLink(storeId)}`);
      }
      return json({ ok: true, count, published: false }, 200, origin);
    }

    // ── Crowdsourced moderation (Feature 6) ──
    // Step 1: the app stashes a correction with no identity attached yet.
    if (url.pathname === '/api/edit/stash') {
      const storeId = body && body.storeId;
      const updates = body && body.updates;
      if (!/^[a-z0-9]{1,12}$/i.test(String(storeId || ''))
          || !updates || typeof updates !== 'object' || Array.isArray(updates) || 'id' in updates) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      const payloadJson = JSON.stringify(updates);
      if (payloadJson.length > UPDATES_MAX_JSON) return new Response('too large', { status: 413, headers: cors(origin) });
      await ensureSchema(env);
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
      await env.DB.prepare("INSERT INTO pending_edits (id, store_id, updates, status, created) VALUES (?, ?, ?, 'draft', datetime('now'))")
        .bind(id, storeId, payloadJson).run();
      return json({ id }, 200, origin);
    }
    // Step 2: whoever opens the Telegram deep link claims it — called by the
    // bot Worker, not the browser, so this is where a real chat id first
    // exists for the edit. A trusted contributor's own claim auto-publishes.
    if (url.pathname === '/api/edit/claim') {
      const id = body && body.id;
      const chatId = body && body.chatId;
      const name = clean(body && body.name, 60) || null;
      if (typeof id !== 'string' || (typeof chatId !== 'string' && typeof chatId !== 'number')) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      await ensureSchema(env);
      const row = await env.DB.prepare('SELECT * FROM pending_edits WHERE id = ?').bind(id).first();
      if (!row) return json({ ok: false, reason: 'not_found' }, 404, origin);
      if (row.status !== 'draft') return json({ ok: false, reason: 'already_' + row.status }, 200, origin);
      const chatIdStr = String(chatId);
      let updates; try { updates = JSON.parse(row.updates); } catch { updates = null; }
      if (!updates) return json({ ok: false, reason: 'corrupt' }, 500, origin);
      const contributor = await env.DB.prepare('SELECT points FROM contributors WHERE chat_id = ?').bind(chatIdStr).first();
      const trusted = !!(contributor && contributor.points >= TRUSTED_POINTS);
      if (trusted) {
        try {
          await dispatchMapPatch(env, row.store_id, updates);
        } catch (e) {
          return json({ ok: false, reason: 'dispatch_failed' }, 502, origin);
        }
        await env.DB.prepare("UPDATE pending_edits SET status = 'auto', contributor_chat_id = ? WHERE id = ?").bind(chatIdStr, id).run();
        await awardPoints(env, chatIdStr, name, EDIT_POINTS);
        return json({ status: 'auto', storeId: row.store_id }, 200, origin);
      }
      await env.DB.prepare("UPDATE pending_edits SET status = 'pending', contributor_chat_id = ? WHERE id = ?").bind(chatIdStr, id).run();
      await sendModeratorMessage(env, ctx, id, row.store_id, updates, name || chatIdStr);
      return json({ status: 'pending', storeId: row.store_id }, 200, origin);
    }
    // Step 3: a moderator taps ✅/❌ in Telegram — the bot Worker relays it
    // here (it holds no D1 itself). ADMIN_KEY-gated like /admin/test, but the
    // key rides in a POST body between two Workers rather than in a URL a
    // person taps, which is why it is not on the per-item token pattern.
    // ── Барахолка: create a pending listing ────────────────────────────────
    // Called by the bot over the METRICS service binding once a seller finishes
    // /sell. Admin-keyed in the body, matching /api/edit/resolve below: these
    // are Worker-to-Worker calls, not public ones.
    if (url.pathname === '/api/listing/create') {
      if (!env.ADMIN_KEY || (body && body.key) !== env.ADMIN_KEY) return json({ ok: false }, 401, origin);
      const b = body || {};
      const photos = Array.isArray(b.photo_ids) ? b.photo_ids.filter((x) => typeof x === 'string').slice(0, 4) : [];
      const price = Number(b.price_uah);
      // Every field is re-validated here even though the wizard already
      // constrained it. The wizard is a convenience on the other side of a
      // network hop; this is the boundary that actually decides what a channel
      // post can say.
      if (typeof b.seller_id !== 'string' || !b.seller_id
        || typeof b.seller_username !== 'string' || !b.seller_username
        || !LISTING_CATEGORIES.has(b.category)
        || typeof b.title !== 'string' || !b.title.trim()
        || !Number.isFinite(price) || price < 0 || price > 1000000
        || !photos.length) {
        return json({ ok: false, reason: 'bad_request' }, 400, origin);
      }
      // City is required and must be one of ours (cities.json): it is what the
      // buyer filters on, and a free-typed city would split one city's
      // listings across spellings. Shipping: carriers only when shipping, and
      // at least one; cod only means something when shipping.
      const ships = b.ships_nationwide === true || b.ships_nationwide === 1 ? 1 : 0;
      const given = Array.isArray(b.carriers) ? b.carriers : [];
      const carriers = ships ? LISTING_CARRIERS.filter((c) => given.includes(c)) : [];
      if (typeof b.city !== 'string' || !LISTING_CITIES.has(b.city)) {
        return json({ ok: false, reason: 'bad_city' }, 400, origin);
      }
      if (ships && !carriers.length) return json({ ok: false, reason: 'no_carriers' }, 400, origin);
      const cod = ships ? (b.cod === true || b.cod === 1 ? 1 : 0) : null;
      await ensureSchema(env);
      const id = crypto.randomUUID().slice(0, 8);
      // Only the caller that actually showed the seller the Instagram line can
      // set this, and it is written once at creation — nothing downstream can
      // turn a listing into an Instagram post after the fact.
      const igOk = b.ig_ok === true || b.ig_ok === 1 ? 1 : 0;
      await env.DB.prepare(
        'INSERT INTO listings (id, seller_id, seller_username, category, title, price_uah, size, condition, area, photo_ids, status, created_at, expires_at, ig_ok, city, ships_nationwide, carriers, cod) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(
        id, b.seller_id, cleanText(b.seller_username, 32), b.category,
        cleanText(b.title, 60), Math.round(price),
        cleanText(b.size, 12) || null, cleanText(b.condition, 12) || null, cleanText(b.area, 60) || null,
        JSON.stringify(photos), 'pending', kyivDateStr(), isoDaysFromNow(LISTING_TTL_DAYS), igOk,
        b.city, ships, ships ? JSON.stringify(carriers) : null, cod
      ).run();
      // The trust line goes on the moderation message, so the admin sees what
      // the channel will.
      return json({ ok: true, id, trust: await sellerTrust(env, b.seller_id) }, 200, origin);
    }

    // ── Барахолка: move a listing between states ───────────────────────────
    // approve → live (with the channel message id so the sweep can delete it
    // later), reject, or sold. The bot owns the Telegram side; this owns truth.
    if (url.pathname === '/api/listing/status') {
      if (!env.ADMIN_KEY || (body && body.key) !== env.ADMIN_KEY) return json({ ok: false }, 401, origin);
      const id = body && body.id;
      const status = body && body.status;
      if (typeof id !== 'string' || !LISTING_STATUSES.has(status)) {
        return json({ ok: false, reason: 'bad_request' }, 400, origin);
      }
      await ensureSchema(env);
      const row = await env.DB.prepare('SELECT * FROM listings WHERE id = ?').bind(id).first();
      if (!row) return json({ ok: false, reason: 'not_found' }, 404, origin);
      const msgId = Number.isFinite(Number(body.channel_msg_id)) && body.channel_msg_id !== null ? Number(body.channel_msg_id) : row.channel_msg_id;
      // An admin bringing back a listing that complaints hid is not a fresh
      // publication: it keeps the clock it had, and only complaints made after
      // this moment count towards hiding it again.
      const restoring = row.status === 'hidden' && status === 'live';
      // Publishing restarts the clock: a listing that waited two days in the
      // approval queue should still get its full thirty days on the channel.
      // Selling shortens it instead — the post stays up one more day so a buyer
      // mid-conversation sees "ПРОДАНО" rather than finding a hole, then the
      // sweep removes it.
      const expires = restoring ? row.expires_at
        : status === 'live' ? isoDaysFromNow(LISTING_TTL_DAYS)
        : status === 'sold' ? isoDaysFromNow(LISTING_SOLD_GRACE_DAYS)
        : row.expires_at;
      const cleared = restoring ? new Date().toISOString() : row.reports_cleared_at;
      await env.DB.prepare('UPDATE listings SET status = ?, channel_msg_id = ?, expires_at = ?, reports_cleared_at = ? WHERE id = ?')
        .bind(status, msgId, expires, cleared || null, id).run();
      const listing = { ...row, status, channel_msg_id: msgId, expires_at: expires, reports_cleared_at: cleared || null };
      return json({ ok: true, id, status, listing, trust: await sellerTrust(env, row.seller_id) }, 200, origin);
    }

    // ── Барахолка: a complaint about a published listing ──────────────────
    // From the «⚠️ Поскаржитись» button on a channel post, or the site's
    // report link (which opens the bot). One per person per listing (primary
    // key); the seller cannot vote on their own. At LISTING_REPORT_HIDE_AT
    // distinct people the listing goes to 'hidden' here, atomically with the
    // vote that tipped it — the bot then blanks the post and asks the admin.
    if (url.pathname === '/api/listing/report') {
      if (!env.ADMIN_KEY || (body && body.key) !== env.ADMIN_KEY) return json({ ok: false }, 401, origin);
      const id = body && body.id;
      const reporter = body && body.reporter_id != null ? String(body.reporter_id) : '';
      if (typeof id !== 'string' || !/^[0-9]{1,20}$/.test(reporter)) return json({ ok: false, reason: 'bad_request' }, 400, origin);
      await ensureSchema(env);
      const row = await env.DB.prepare('SELECT * FROM listings WHERE id = ?').bind(id).first();
      if (!row) return json({ ok: false, reason: 'not_found' }, 404, origin);
      const countNow = async () => {
        const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM listing_reports WHERE listing_id = ? AND created_at > ?')
          .bind(id, row.reports_cleared_at || '').first();
        return Number(c && c.n) || 0;
      };
      if (row.status !== 'live') return json({ ok: true, added: false, reason: 'not_live', count: await countNow(), hidden: false, listing: row }, 200, origin);
      if (String(row.seller_id) === reporter) return json({ ok: true, added: false, reason: 'own', count: await countNow(), hidden: false, listing: row }, 200, origin);
      const ins = await env.DB.prepare('INSERT OR IGNORE INTO listing_reports (listing_id, reporter_id, created_at) VALUES (?, ?, ?)')
        .bind(id, reporter, new Date().toISOString()).run();
      const added = Number(ins && ins.meta && ins.meta.changes) > 0;
      const count = await countNow();
      let hidden = false;
      if (count >= LISTING_REPORT_HIDE_AT) {
        // Guarded on status so two simultaneous third votes hide it once.
        const up = await env.DB.prepare("UPDATE listings SET status = 'hidden' WHERE id = ? AND status = 'live'").bind(id).run();
        hidden = Number(up && up.meta && up.meta.changes) > 0;
      }
      return json({ ok: true, added, reason: added ? null : 'duplicate', count, hidden, threshold: LISTING_REPORT_HIDE_AT,
        listing: { ...row, status: hidden ? 'hidden' : row.status } }, 200, origin);
    }

    // ── Барахолка: one listing, by id ─────────────────────────────────────
    // For the Instagram mirror, which runs in GitHub Actions rather than in a
    // Worker and so has no service binding — it authenticates with ADMIN_KEY
    // like every other caller here. Read-only on purpose: the workflow renders
    // and posts, it never changes a listing's state.
    if (url.pathname === '/api/listing/get') {
      if (!env.ADMIN_KEY || (body && body.key) !== env.ADMIN_KEY) return json({ ok: false }, 401, origin);
      if (typeof (body && body.id) !== 'string') return json({ ok: false, reason: 'bad_request' }, 400, origin);
      await ensureSchema(env);
      const row = await env.DB.prepare('SELECT * FROM listings WHERE id = ?').bind(body.id).first();
      if (!row) return json({ ok: false, reason: 'not_found' }, 404, origin);
      return json({ ok: true, listing: row }, 200, origin);
    }

    // ── Барахолка: one seller's listings, for /my ──────────────────────────
    if (url.pathname === '/api/listing/mine') {
      if (!env.ADMIN_KEY || (body && body.key) !== env.ADMIN_KEY) return json({ ok: false }, 401, origin);
      if (typeof (body && body.seller_id) !== 'string') return json({ ok: false, reason: 'bad_request' }, 400, origin);
      await ensureSchema(env);
      const res = await env.DB.prepare(
        "SELECT id, title, price_uah, status, expires_at, channel_msg_id FROM listings WHERE seller_id = ? AND status IN ('pending','live','sold','hidden') ORDER BY created_at DESC LIMIT 50"
      ).bind(body.seller_id).all();
      return json({ ok: true, listings: (res && res.results) || [] }, 200, origin);
    }

    if (url.pathname === '/api/edit/resolve') {
      const id = body && body.id;
      const action = body && body.action;
      if (!env.ADMIN_KEY || (body && body.key) !== env.ADMIN_KEY) return json({ ok: false }, 401, origin);
      if (typeof id !== 'string' || (action !== 'approve' && action !== 'reject')) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      await ensureSchema(env);
      const row = await env.DB.prepare('SELECT * FROM pending_edits WHERE id = ?').bind(id).first();
      if (!row || row.status !== 'pending') return json({ ok: false, reason: 'not_pending' }, 200, origin);
      if (action === 'reject') {
        await env.DB.prepare("UPDATE pending_edits SET status = 'rejected' WHERE id = ?").bind(id).run();
        return json({ ok: true, action, storeId: row.store_id }, 200, origin);
      }
      let updates; try { updates = JSON.parse(row.updates); } catch { updates = null; }
      if (!updates) return json({ ok: false, reason: 'corrupt' }, 500, origin);
      try {
        await dispatchMapPatch(env, row.store_id, updates);
      } catch (e) {
        return json({ ok: false, reason: 'dispatch_failed' }, 502, origin);
      }
      await env.DB.prepare("UPDATE pending_edits SET status = 'approved' WHERE id = ?").bind(id).run();
      if (row.contributor_chat_id) await awardPoints(env, row.contributor_chat_id, null, EDIT_POINTS);
      return json({ ok: true, action, storeId: row.store_id }, 200, origin);
    }

    // ── Push subscription management ──
    if (url.pathname === '/subscribe') {
      const sub = body && body.subscription;
      const storeId = body && body.storeId;
      const next = body && body.next;                 // 'YYYY-MM-DD' predicted next restock
      const cycle = parseInt(body && body.cycle, 10); // inventory cycle in days
      const name = clean(body && body.name, 80);
      if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth
          || typeof storeId !== 'string' || !/^[a-z0-9]{1,12}$/i.test(storeId)
          || typeof next !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(next)
          || !(cycle >= 1 && cycle <= 90)) {
        return new Response('bad request', { status: 400, headers: cors(origin) });
      }
      await ensureSchema(env);
      const existing = await env.DB.prepare('SELECT stores FROM push_subs WHERE endpoint = ?').bind(sub.endpoint).first();
      let stores = [];
      if (existing) { try { stores = JSON.parse(existing.stores) || []; } catch {} }
      // stores = array of {id, name, cycle, next}; replace any existing entry for this id.
      stores = stores.filter((x) => x && typeof x === 'object' && x.id !== storeId);
      stores.push({ id: storeId, name, cycle, next });
      stores = stores.slice(-200);
      await env.DB.prepare(
        'INSERT INTO push_subs (endpoint, p256dh, auth, stores) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, stores = excluded.stores'
      ).bind(sub.endpoint, clean(sub.keys.p256dh, 200), clean(sub.keys.auth, 100), JSON.stringify(stores)).run();
      return new Response(null, { status: 204, headers: cors(origin) });
    }

    if (url.pathname === '/unsubscribe') {
      const endpoint = body && body.endpoint;
      const storeId = body && body.storeId;
      if (!endpoint || typeof endpoint !== 'string') return new Response('bad request', { status: 400, headers: cors(origin) });
      await ensureSchema(env);
      if (storeId) {
        const ex = await env.DB.prepare('SELECT stores FROM push_subs WHERE endpoint = ?').bind(endpoint).first();
        if (ex) {
          let s = []; try { s = JSON.parse(ex.stores) || []; } catch {}
          s = s.filter((x) => !(x && x.id === storeId));
          if (s.length) await env.DB.prepare('UPDATE push_subs SET stores = ? WHERE endpoint = ?').bind(JSON.stringify(s), endpoint).run();
          else await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(endpoint).run();
        }
      } else {
        await env.DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(endpoint).run();
      }
      return new Response(null, { status: 204, headers: cors(origin) });
    }

    // ── Send a test push to an already-subscribed device (on-demand verify) ──
    if (url.pathname === '/test-push') {
      const endpoint = body && body.endpoint;
      if (!endpoint || typeof endpoint !== 'string') return new Response('bad request', { status: 400, headers: cors(origin) });
      await ensureSchema(env);
      const sub = await env.DB.prepare('SELECT endpoint, p256dh, auth FROM push_subs WHERE endpoint = ?').bind(endpoint).first();
      if (!sub) return json({ ok: false, reason: 'not_subscribed' }, 404, origin);
      if (!env.VAPID_PRIVATE) return json({ ok: false, reason: 'push_not_configured' }, 503, origin);
      const payload = JSON.stringify({
        title: '✅ Test — Lviv Second Hand',
        body: 'Notifications are working! You will get an alert when a store you follow restocks.',
        url: APP_URL,
        tag: 'test',
      });
      try { await sendPush(sub, payload, env); } catch { return json({ ok: false, reason: 'send_failed' }, 500, origin); }
      return json({ ok: true }, 200, origin);
    }

    // ── Usage metrics (root POST) ──
    // Moved ahead of the insert below, which now names `src` — a column only
    // ensureSchema's ALTER adds. It is guarded by _schemaReady so this costs one
    // round trip per isolate, not one per beacon, and the later call in the
    // visitor block is now a no-op rather than a second cost.
    try { await ensureSchema(env); } catch {}
    const items = Array.isArray(body && body.events) ? body.events : [body];
    const day = new Date().toISOString().slice(0, 10);
    const rows = [];
    for (const e of items.slice(0, MAX_BATCH)) {
      if (!e || !TYPES.has(e.type)) continue;
      // src is attacker-controllable like every other field here, so it is
      // length-capped and stripped to an id-safe alphabet rather than trusted —
      // it ends up in a GROUP BY, and an unbounded label space is its own denial
      // of service.
      const src = clean(e.src, 16).replace(/[^A-Za-z0-9_-]/g, '');
      rows.push({ type: e.type, key: clean(e.key, 40), lang: LANGS.has(e.lang) ? e.lang : null, src: src || null });
    }
    if (!rows.length) return new Response(null, { status: 204, headers: cors(origin) });
    try {
      const stmt = env.DB.prepare('INSERT INTO events (day, type, key, lang, src) VALUES (?, ?, ?, ?, ?)');
      await env.DB.batch(rows.map((r) => stmt.bind(day, r.type, r.key, r.lang, r.src)));
    } catch {
      return new Response('db error', { status: 500, headers: cors(origin) });
    }
    // Count the visitor behind this beacon, once per day. Deliberately after the
    // events insert and wrapped on its own: a schema hiccup here must not turn a
    // working metrics write into a 500 the app would see.
    try {
      await ensureSchema(env);
      const vid = await visitorId(
        env, day,
        request.headers.get('CF-Connecting-IP') || 'anon',
        clean(request.headers.get('User-Agent') || '', 200),
      );
      await env.DB.prepare('INSERT INTO visits (day, vid) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(day, vid).run();
    } catch { /* visitor counting is best-effort — never break the beacon */ }
    return new Response(null, { status: 204, headers: cors(origin) });
  },

  // ── Daily cron: notify followers whose next predicted restock date has arrived ──
  async scheduled(event, env, ctx) {
    // Two crons share this handler (see worker/wrangler.toml): the daily
    // restock push (below, unchanged) and a 5-minute sweep for early-bird
    // flash-deal broadcasts (Feature 6) that are now due.
    if (event.cron === '*/5 * * * *') {
      await sweepPendingBroadcasts(env);
      // Separate try: a listings failure must not stop flash-deal broadcasts,
      // which are time-critical in a way that expiry is not.
      try { await sweepListings(env); } catch {}
      // Same reasoning again, and more so: this one calls out to a third party
      // we do not control, on a schedule where nothing is time-critical.
      try { await refreshChainFeed(env, ctx); } catch {}
      return;
    }
    const today = kyivDateStr(); // 'YYYY-MM-DD' (Europe/Kyiv)
    await ensureSchema(env);
    const res = await env.DB.prepare('SELECT endpoint, p256dh, auth, stores FROM push_subs').all();
    const rows = (res && res.results) || [];
    for (const r of rows) {
      let follows = []; try { follows = JSON.parse(r.stores) || []; } catch {}
      let changed = false;
      const hits = [];
      for (const f of follows) {
        if (f && f.id && typeof f.next === 'string' && f.next <= today) {
          hits.push(f);
          // Roll the next restock date forward by the cycle until it's in the future.
          const c = (f.cycle >= 1 && f.cycle <= 90) ? f.cycle : 7;
          let n = f.next;
          while (n <= today) n = addDaysStr(n, c);
          f.next = n;
          changed = true;
        }
      }
      if (changed) {
        await env.DB.prepare('UPDATE push_subs SET stores = ? WHERE endpoint = ?').bind(JSON.stringify(follows), r.endpoint).run();
      }
      if (!hits.length) continue;
      const names = hits.map((f) => f.name || 'A store you follow');
      const bodyText = names.length === 1
        ? `${names[0]} restocks today — fresh stock just in!`
        : `${names.length} stores you follow restock today: ${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}`;
      // Deep-link to the store when exactly one restocked. The URL used to be
      // APP_URL for every push, so tapping a notification about one specific
      // shop dropped you on the map with nothing to say which shop it meant.
      // `kind` and `stores` are for the in-app banner, which needs to know what
      // it is showing and what to open — the notification body is prose and
      // cannot be parsed back into ids.
      const ids = hits.map((f) => f.id);
      const payload = JSON.stringify({
        title: '🛍️ Fresh stock today!',
        body: bodyText,
        url: ids.length === 1 ? storeLink(ids[0]) : appUrlFor(ids[0]),
        kind: 'restock',
        stores: ids,
        tag: 'restock-' + today,
      });
      ctx.waitUntil(sendPush(r, payload, env).catch(() => {}));
    }

    // Same sweep for Telegram restock followers. Kept as a separate loop rather
    // than merged into the one above because the two stores are shaped
    // differently — push_subs packs every follow into one JSON column keyed by
    // endpoint, tg_restock_subs is one row per (chat, store) — and forcing them
    // through one code path would obscure both.
    const tgRes = await env.DB.prepare(
      'SELECT chat_id, store_id, name, next, cycle FROM tg_restock_subs WHERE next <= ?'
    ).bind(today).all();
    const due = (tgRes && tgRes.results) || [];
    // Group by chat so someone following four stores that restock today gets
    // one message, not four.
    const byChat = new Map();
    for (const row of due) {
      if (!byChat.has(row.chat_id)) byChat.set(row.chat_id, []);
      byChat.get(row.chat_id).push(row);
    }
    for (const [chatId, rows] of byChat) {
      const names = rows.map((r) => r.name || r.store_id);
      const text = names.length === 1
        ? `🛍️ ${names[0]} — сьогодні завіз!\n\nНайбільший вибір саме зараз.\n${subscriberLink(storeLink(rows[0].store_id))}\n\n${names[0]} restocks today — best choice right now.\n\nВідписатися · unsubscribe — /stop`
        : `🛍️ Сьогодні завіз у ${names.length} магазинах, за якими ви стежите:\n\n${names.map((n) => '• ' + n).join('\n')}\n\n${subscriberLink(APP_URL)}\n\nВідписатися · unsubscribe — /stop`;
      ctx.waitUntil(tgSend(env, chatId, text).catch(() => {}));
      // Roll each row forward past today so it fires again next cycle rather
      // than every day from now on.
      for (const r of rows) {
        const c = (r.cycle >= 1 && r.cycle <= 90) ? r.cycle : 7;
        let n = r.next;
        while (n <= today) n = addDaysStr(n, c);
        ctx.waitUntil(
          env.DB.prepare('UPDATE tg_restock_subs SET next = ? WHERE chat_id = ? AND store_id = ?')
            .bind(n, r.chat_id, r.store_id).run().catch(() => {})
        );
      }
    }
  },
};
