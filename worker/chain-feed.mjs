// Chain price feed — parses a public Telegram channel preview page into today's
// prices, so the app can show what a chain actually charges instead of only the
// cycle estimate it infers.
//
// Why this exists. HUMANA's seven Lviv stores are `pricing: 'item'`, and the app
// has no price data for them at all — renderStore deliberately shows no price box
// (see index.html, "There is no price data for these stores"). But the chain
// publishes exactly that data every morning on its own channel:
//
//     🏷️ Білий цінник — 250 грн
//     👟 Взуття та текстиль — 250 грн
//     💎 «Ексклюзив» — –50%
//
// That is today's real price at every branch. This module turns those lines into
// { key, uah | pct } facts. The app renders its own EN/UA labels from the keys and
// links back to the source post — it never reprints the channel's copy or images.
//
// Everything here is pure: no Worker APIs, no network, no clock. `today` is passed
// in. That is what lets scripts/check-chain-feed.mjs drive it under plain Node
// against saved fixtures, which matters more than usual for a parser whose input
// is someone else's HTML and wording.

// Telegram serves the public preview at https://t.me/s/<channel>.
export const CHANNEL = 'humanalviv';
export const CHANNEL_URL = `https://t.me/s/${CHANNEL}`;

// Bounds. A price outside these is a parse error, not a bargain: they exist so a
// misread — a phone number, a year, a subscriber count — can never reach the app
// as a price.
const MIN_UAH = 10;
const MAX_UAH = 5000;
const MIN_PCT = 5;
const MAX_PCT = 90;

// Cyrillic і (U+0456) and Latin i are indistinguishable on screen and the channel
// mixes them. Fold both to one character on the text *and* on the anchors below,
// so a stray Latin i in a post can never silently stop matching.
function foldI(s) {
  return String(s).replace(/[іi]/g, 'i');
}

// Categories, in the order the app renders them. Anchors match the category noun
// only — the channel rewrites its wording constantly ("Білий цінник — 250 грн"
// one day, "-50% на товар з білим цінником" the next), and the noun is the only
// stable part across those rewrites.
//
// The `u` flag and \p{L} are load-bearing: JavaScript's \w and \b are ASCII-only,
// so \w* after a Cyrillic stem matches nothing and \b next to Cyrillic is not a
// word boundary at all. Every pattern here that touches Ukrainian needs both.
const CATEGORIES = [
  { key: 'white', src: 'біл\\p{L}*\\s+цінник\\p{L}*|цінник\\p{L}*\\s+біл\\p{L}*' },
  { key: 'shoesTextile', src: 'взутт\\p{L}*|текстил\\p{L}*' },
  { key: 'exclusive', src: 'ексклюзив\\p{L}*' },
].map((c) => ({ key: c.key, re: new RegExp(foldI(c.src), 'u') }));

// Normalise away every difference that is presentation rather than content: dash
// variants (—, –, − all appear in the same week), non-breaking and zero-width
// spaces (the channel prefixes lines with U+200B), the guillemets around
// «Ексклюзив», and case. Emoji are left alone — they sit outside the anchors and
// the values, so they cost nothing, and stripping them by codepoint range is a
// good way to accidentally eat a digit.
function normalize(s) {
  return foldI(
    String(s)
      .normalize('NFKC')
      .replace(/[‐-―−⁃]/g, '-')
      .replace(/[   ​‎‏]/g, ' ')
      .replace(/[«»„“”"'‘’]/g, ' ')
      .toLowerCase()
  ).replace(/[ \t]+/g, ' ');
}

const RE_UAH = /(\d{1,4})\s*(?:грн|₴|uah)(?!\p{L})/u;
const RE_PCT = /(\d{1,3})\s*%/;
const RE_PRICED = /\d\s*(?:грн|₴|%)/;
// "від 10% до 30%", "10–30%": a span of discounts, not one. Matched on normalised
// text, so every dash is already "-" and і is already folded.
const RE_PCT_RANGE = new RegExp(
  foldI('(?<![\\d.,])(\\d{1,2})\\s*%?\\s*(?:-|до(?!\\p{L}))\\s*(\\d{1,2})\\s*%'), 'u'
);

// A value on one line. Preferring the hryvnia amount when a line carries both is
// arbitrary but has to be decided somewhere: an absolute price is the more useful
// of the two, and a line stating both ("все по 24 грн (-50%)") means the same
// thing either way.
function valueOf(line) {
  const uah = line.match(RE_UAH);
  if (uah) {
    const n = Number(uah[1]);
    return n >= MIN_UAH && n <= MAX_UAH ? { uah: n } : null;
  }
  // A range is not a value. "знижки від 10% до 30%" used to read as −10% — the
  // low end, published as the price of whatever category sat on or under the
  // line. It states a price we cannot reduce to one number, so it yields none
  // (and, being priced, ends any header in force); extractPromo reads it.
  if (RE_PCT_RANGE.test(line)) return null;
  const pct = line.match(RE_PCT);
  if (pct) {
    const n = Number(pct[1]);
    return n >= MIN_PCT && n <= MAX_PCT ? { pct: n } : null;
  }
  return null;
}

// True when a line looks like it was *meant* to state a price, whatever we made
// of it. Drives the drift alarm: a post full of "грн" that yields nothing means
// the wording moved and the owner needs to know — a different and far more
// urgent condition than a day with no price post at all.
function looksPriced(line) {
  return RE_PRICED.test(line);
}

// ── Single-item showcase posts ──────────────────────────────────────────────
// Between the price lists the channel posts individual finds: one garment, at
// one named branch, for its own price. Two real examples, a day apart —
//
//     📍Любінська, 100, сукня Guess, розмір S, 900 грн.
//
//     ✨ Розмір — oversize
//     💰 Ціна — 3500 грн
//     📍 HUMANA, вул. Шевченка, 31
//
// Neither is a chain price, and neither is a price list we failed to read.
//
// Both halves matter. The feed keys off the store `type` (chainPricesFor in
// index.html), so a number taken from a post like this is published as today's
// price at all seven branches — one dress's tag standing in for the chain. A
// showcase post that happens to name a category is the live version of that
// bug: "📍Любінська, 100, взуття Nike, розмір 42, 900 грн" matches the
// shoesTextile anchor and ships, with nothing else in the pipeline placed to
// notice. So does a 3500 ₴ t-shirt, which is inside the bounds.
//
// And it must not raise the drift alarm, because that alarm's entire message is
// "the wording moved, add an anchor" — and an anchor cut to fit one of these
// posts is exactly how the dress price would reach the app. Alarming here does
// not just cry wolf; it asks for the change that breaks things.
//
// So these posts are skipped whole: no price, no alarm.
//
// Two tests, and the second is the one doing the work. A post needs two markers
// a chain-wide price has no use for — a branch address, a size, a singular
// "Ціна —" introducing one thing's price. And it must carry no quantifier, as
// every genuine price list here does: "все по 35 грн", "кожна річ", "усі інші
// магазини". The markers alone are not enough, because a real price list can
// name a branch and a size in the same breath as its prices — the 20 Sep post
// listing which two shops were open that day does exactly that, and must keep
// alarming rather than vanish.
const ITEM_MARKERS = [
  // A street address: "📍Любінська, 100", "вул. Шевченка, 31".
  '(?:📍|(?<!\\p{L})вул(?:иц\\p{L}*|\\.|(?=\\s)))[^\\n]{0,40}?,?\\s*\\d{1,3}(?![\\p{L}\\d])',
  // A size, whatever its value: "розмір S", "розм. 38", "Розмір — oversize".
  '(?<!\\p{L})розм(?:iр\\p{L}*|\\.)',
  // "Ціна — 3500 грн": the price *of a thing*, singular. A list says "ціни".
  '(?<!\\p{L})цiна(?!\\p{L})',
].map((src) => new RegExp(foldI(src), 'u'));

// "все по 35 грн", "кожна річ", "усі інші магазини" — the chain talking about
// its whole stock or its whole estate. One of these anywhere in a post means it
// is not about a single item, whatever else it carries.
const RE_CHAIN_WIDE = /(?<!\p{L})(?:вс[еія]\p{L}*|ус[еі]\p{L}*|кожн\p{L}*)(?!\p{L})/u;

/**
 * True when a post is one branch showing off one item, rather than the chain
 * stating today's prices. See the note above for why these are dropped whole
 * rather than merely left unparsed.
 */
export function isItemShowcase(text) {
  const whole = normalize(text);
  if (!whole.split(/\n+/).some(looksPriced)) return false; // no price: not our call
  if (RE_CHAIN_WIDE.test(whole)) return false;
  return ITEM_MARKERS.filter((re) => re.test(whole)).length >= 2;
}

/**
 * Pull the price facts out of one post's text.
 * Returns [] for a post that states no price — the overwhelmingly common case,
 * since most posts are prose.
 *
 * A price does not have to sit on the same line as its category. The channel
 * states it in a header about as often as inline:
 *
 *     Бо за 56 грн зараз можна забрати:      ← the price
 *     ▫️ одяг із білим цінником               ← what it applies to
 *     ▫️ взуття
 *     ▫️ текстиль
 *
 * Matching line by line read that post as "Ексклюзив −50%" and nothing else —
 * the 56 ₴ headline, the whole point of the post, silently dropped. Silently is
 * the problem: a partial result looks like success, so the drift alarm stays
 * quiet and the app shows a thinner day than the chain actually offered.
 *
 * So a priced line that names no category becomes the price in force, and the
 * category lines under it take it. Paragraph breaks end it, which is the scope
 * the posts themselves use: a header and its bullets are one block, and the
 * next block starts over. A line stating a price of its own never inherits,
 * even when that price was rejected as out of bounds — it had its say.
 */
export function extractPrices(text) {
  const found = new Map();
  const claim = (line, value) => {
    // One line can carry several categories: "-50% на товар з білим цінником,
    // взуття та текстиль" sets two at once.
    for (const cat of CATEGORIES) {
      // First statement wins. The headline is at the top of a post; anything
      // further down is a restatement or a footnote.
      if (cat.re.test(line) && !found.has(cat.key)) found.set(cat.key, { key: cat.key, ...value });
    }
  };
  // Split on single newlines, not runs of them: a blank line is the signal that
  // ends a header's reach, so it has to survive the split.
  let inForce = null;
  for (const raw of normalize(text).split('\n')) {
    const line = raw.trim();
    if (!line) { inForce = null; continue; }
    const value = valueOf(line);
    if (value) {
      claim(line, value);
      inForce = value; // whether or not it named a category — it may head a list
    } else if (looksPriced(line)) {
      inForce = null;  // states its own price, which we could not read: no inheriting
    } else if (inForce) {
      claim(line, inForce);
    }
  }
  // Canonical order, not the order the post happened to use, so the app's
  // rendering is stable across rewrites.
  return CATEGORIES.filter((c) => found.has(c.key)).map((c) => found.get(c.key));
}

// ── Chain-wide discount promotions ──────────────────────────────────────────
// The third kind of priced post, after the price list and the single-item
// showcase. 16 Dec 2026, the post that exposed it:
//
//     Акція «Щасливі півгодини» тривають. Це чудова нагода забрати вподобані
//     речі зі знижкою від 10% до 30% 🛍
//     ⏰ Час дії та розмір знижок залежать від магазину. …
//
// It names no category and no hryvnia amount, so it is not a price list and no
// anchor could or should be cut for it — yet it "states a price" as far as
// looksPriced can tell, so it raised the drift alarm and asked for exactly that.
// It is also worth showing: a promotion running at the chain today is something
// a shopper wants to know, and the app had no way to say it.
//
// So it is read as its own fact, { minPct, maxPct }, stored and rendered apart
// from the prices. It never becomes a price line and never touches CATEGORIES.
//
// Kept as narrow as the showcase guard, for the same reason: every post this
// recognises is a post the drift alarm stops seeing. All four must hold —
//
//   · a discount noun (акція, знижка, розпродаж): a bare "20%" is not a promotion
//   · a percentage *range*, "від 10% до 30%" / "10–30%". The range is what marks
//     it as a promotion rather than a price: nobody prices a rack at "10 to 30
//     percent". A single "-50%" is deliberately left out — "-50% на жовтий
//     цінник" is a price list with a category we have no anchor for, which is
//     precisely what the alarm exists to report
//   · no hryvnia amount anywhere: a post that quotes ₴ is a price list or a
//     showcase, and those have their own paths
//   · no category price: a post extractPrices can read is a price post
const RE_DISCOUNT_WORD = new RegExp(foldI('(?<!\\p{L})(?:акцi\\p{L}*|знижк\\p{L}*|розпродаж\\p{L}*)'), 'u');
const RE_ANY_UAH = /\d\s*(?:грн|₴|uah)(?!\p{L})/u;

/**
 * The discount range of a chain-wide promotion, or null when the post is not
 * one. See the note above for why the test is this narrow.
 * → { minPct:number, maxPct:number } | null
 */
export function extractPromo(text) {
  const whole = normalize(text);
  if (!RE_DISCOUNT_WORD.test(whole) || RE_ANY_UAH.test(whole)) return null;
  const m = whole.match(RE_PCT_RANGE);
  if (!m) return null;
  const lo = Number(m[1]);
  const hi = Number(m[2]);
  // Same bounds as a price line, and a range has to actually be one.
  if (!(lo >= MIN_PCT && hi <= MAX_PCT && lo < hi)) return null;
  if (isItemShowcase(text) || extractPrices(text).length) return null;
  return { minPct: lo, maxPct: hi };
}

// ── HTML → posts ────────────────────────────────────────────────────────────
// The preview page is one <div data-post="channel/<id>"> per message, and both
// the message text and its footer (carrying <time datetime>) fall between that
// attribute and the next one — so slicing on it is enough. No DOM parser exists
// in a Worker, and pulling one in for three fields is not worth it.

// An out-of-range codepoint throws RangeError, and one malformed entity must not
// take down the whole day's parse — leave it as written instead.
function codePoint(raw, n) {
  try {
    return String.fromCodePoint(n);
  } catch {
    return raw;
  }
}

function decodeEntities(s) {
  return s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    // Numeric entities first, and generically: Telegram escapes assorted ASCII
    // punctuation this way (&#33; for "!"), not just the few named ones.
    .replace(/&#(\d+);/g, (m, n) => codePoint(m, Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => codePoint(m, parseInt(n, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&'); // last: an entity it produces must not be re-decoded
}

/**
 * Every post on the page, in document order.
 * → [{ postId:number, postedAt:string (ISO), text:string }]
 */
export function parseChannelHtml(html) {
  const src = String(html || '');
  const marks = [];
  const re = /data-post="[^"/]+\/(\d+)"/g;
  let m;
  while ((m = re.exec(src))) marks.push({ id: Number(m[1]), at: m.index });
  const out = [];
  for (let i = 0; i < marks.length; i++) {
    const slice = src.slice(marks[i].at, i + 1 < marks.length ? marks[i + 1].at : src.length);
    const time = slice.match(/<time[^>]*\bdatetime="([^"]+)"/);
    if (!time) continue; // no footer in this slice — not a complete message block
    const body = slice.match(
      /tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>\s*<div class="tgme_widget_message_footer/
    );
    out.push({
      postId: marks[i].id,
      postedAt: time[1],
      text: body ? decodeEntities(body[1]).trim() : '', // photo-only posts have none
    });
  }
  return out;
}

/** 'YYYY-MM-DD' in Europe/Kyiv for an ISO timestamp, or null if unparseable. */
export function kyivDay(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(d);
}

/**
 * The whole pipeline: channel HTML + today's Kyiv date → today's prices, and
 * today's chain-wide promotion if one was posted.
 *
 * Fails closed, deliberately and in every direction. Only a post made *today*
 * counts — never "the latest post", or one quiet weekend would leave Friday's
 * prices on the map reading as current. A post that yields no recognised line is
 * not a partial result, it is nothing. A post showing off one item at one branch
 * is not a chain price at all, and is skipped before either test (see
 * isItemShowcase).
 *
 * `promo` is independent of `ok`: a day can have prices, a promotion, both or
 * neither, and they usually come from different posts. It obeys the same
 * today-only rule. A promotion post is never drift — it was read, just not as
 * a price (see extractPromo).
 *
 * → { ok:true, postId, day, lines, raw, promo }
 * → { ok:false, drift:boolean, raw:string, promo }
 *                                   drift = today's post stated a price we
 *                                           failed to read (alarm-worthy)
 *   promo = { postId, minPct, maxPct } | null
 */
export function readChannelPrices(html, today) {
  // Showcase posts are dropped before either question is asked of them — they
  // are neither a price to publish nor a price we failed to read.
  const todays = parseChannelHtml(html).filter(
    (p) => p.text && kyivDay(p.postedAt) === today && !isItemShowcase(p.text)
  );
  // Newest first: they post two or three times a day, and the last word on
  // today's prices is the one that counts. Falling through to an earlier post
  // covers the common evening sign-off that states no price at all.
  todays.sort((a, b) => b.postId - a.postId);
  let promo = null;
  const promoPosts = new Set();
  for (const p of todays) {
    const found = extractPromo(p.text);
    if (!found) continue;
    promoPosts.add(p.postId);
    if (!promo) promo = { postId: p.postId, ...found }; // newest wins, as for prices
  }
  for (const p of todays) {
    const lines = extractPrices(p.text);
    if (lines.length) return { ok: true, postId: p.postId, day: today, lines, raw: p.text, promo };
  }
  const suspect = todays.find(
    (p) => !promoPosts.has(p.postId) && normalize(p.text).split(/\n+/).some(looksPriced)
  );
  return { ok: false, drift: !!suspect, raw: suspect ? suspect.text : '', promo };
}

/** Canonical public link to a post, for the "source" line in the app. */
export function postUrl(postId) {
  return `https://t.me/${CHANNEL}/${postId}`;
}
