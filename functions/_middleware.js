/* elizabeth.style - keep the homepage "Weekly Edit" grid current.
 *
 * Reads theedit.elizabeth.style/archive at the edge (cached) and rewrites the
 * nine cards inside #latest-grid. No API key. If anything at all goes wrong
 * -- archive down, markup changed, fewer than nine usable items -- the
 * response passes through untouched and the cards baked into index.html show
 * instead, which is exactly the behaviour before this file existed.
 *
 * Diagnostics: https://<host>/?__latest returns JSON showing which parse
 * strategy fired and what it extracted.
 */

const ARCHIVE = 'https://theedit.elizabeth.style/archive';
const ORIGIN = 'https://theedit.elizabeth.style';
const WANT = 9;
const TTL = 1800;        // seconds to cache the archive fetch at the edge
const BUDGET = 2500;     // ms before we give up and serve the static cards
const TZ = 'Australia/Brisbane';

export async function onRequest(context) {
  const { request, next } = context;
  const url = new URL(request.url);
  const home = url.pathname === '/' || url.pathname === '/index.html';
  const debug = url.searchParams.has('__latest');

  if (!home) return next();

  const resP = debug ? null : next();          // fetch the static page in parallel
  const report = await cached(context, debug);

  if (debug) {
    return new Response(JSON.stringify(report, null, 1), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-robots-tag': 'noindex, nofollow',
        'cache-control': 'no-store',
      },
    });
  }

  const res = await resP;
  const items = report.items || [];
  if (items.length < WANT) return res;
  if (!(res.headers.get('content-type') || '').includes('text/html')) return res;

  return new HTMLRewriter()
    .on('#latest-grid', new GridSwap(items.slice(0, WANT)))
    .transform(res);
}

/* ------------------------------------------------------------------ fetch */

// Parsing ~700 KB costs real CPU, and the free tier allows 10 ms per request.
// So cache the finished result at the edge, not just the archive fetch. The
// debug view always recomputes, so it reflects the parser as it stands now.
const CACHE_KEY = 'https://elizabeth.style/__latest-cache-v2';

async function cached(context, debug) {
  let store = null;
  try { store = caches.default; } catch { store = null; }

  if (store && !debug) {
    try {
      const hit = await store.match(new Request(CACHE_KEY));
      if (hit) {
        const j = await hit.json();
        j.cached = true;
        return j;
      }
    } catch { /* fall through and recompute */ }
  }

  const report = await load();
  report.cached = false;

  if (store && report.via) {
    const body = new Response(JSON.stringify(report), {
      headers: { 'content-type': 'application/json', 'cache-control': 'max-age=' + TTL },
    });
    try {
      const put = store.put(new Request(CACHE_KEY), body);
      if (context.waitUntil) context.waitUntil(put); else await put;
    } catch { /* caching is an optimisation, never a requirement */ }
  }
  return report;
}

async function load() {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), BUDGET);
  try {
    const r = await fetch(ARCHIVE, {
      signal: ac.signal,
      cf: { cacheTtl: TTL, cacheEverything: true },
      headers: { accept: 'text/html', 'user-agent': 'elizabeth.style-latest/1' },
    });
    if (!r.ok) return { error: 'archive HTTP ' + r.status, items: [] };
    return analyse(await r.text());
  } catch (e) {
    return { error: String((e && e.message) || e), items: [] };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ parse */

function analyse(html) {
  const out = { len: html.length, strategies: {}, via: null, items: [] };
  const tries = [['jsonld', fromJsonLd], ['nextdata', fromNextData], ['jsonscan', fromJsonScan], ['anchors', fromAnchors]];

  const results = {};
  for (const [name, fn] of tries) {
    try {
      results[name] = order(usable(fn(html) || []));
    } catch (e) {
      out.strategies[name] = 'error: ' + ((e && e.message) || e);
      continue;
    }
    out.strategies[name] = results[name].length;
    if (!out.via && results[name].length >= WANT) out.via = name;
  }

  if (out.via) {
    // The archive prints each post's date in the markup, and that is the
    // publication date. The streamed payload's date fields are not uniform --
    // some records carry only modification timestamps. So the printed date
    // wins, and the payload is the fallback.
    const shown = new Map();
    for (const it of (results.anchors || [])) if (it.date) shown.set(it.url, it.date);
    out.items = results[out.via].slice(0, WANT).map(it => render(it, shown.get(it.url) || null));
  }
  if (!out.via) out.fingerprint = fingerprint(html);
  return out;
}

function usable(list) {
  const seen = new Set(), out = [];
  for (const it of list) {
    if (!it || !it.url || !it.title || !it.img) continue;
    if (!/\/p\/[^/]+$/.test(it.url)) continue;
    if (seen.has(it.url)) continue;
    seen.add(it.url);
    out.push(it);
  }
  return out;
}

// The archive lists newest first, so document order is the most reliable signal
// we have -- more reliable than guessing which of several date fields is the
// publication date. Only sort when a strategy hands back more posts than we
// need and we therefore have to choose which are newest.
function order(list) {
  if (list.length <= WANT) return list;
  const stamped = list.map(it => ({ it, t: parseWhen(it.date) }));
  if (stamped.every(s => !isNaN(s.t))) stamped.sort((a, b) => b.t - a.t);
  return stamped.map(s => s.it);
}

function parseWhen(d) {
  if (!d) return NaN;
  const raw = String(d).trim();
  if (/^\d{9,13}$/.test(raw)) return raw.length <= 10 ? Number(raw) * 1000 : Number(raw);
  return Date.parse(raw);
}

function fromJsonLd(html) {
  const out = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    let data;
    try { data = JSON.parse(m[1].trim()); } catch { continue; }
    walk(data, o => {
      const u = typeof o.url === 'string' ? o.url : (typeof o['@id'] === 'string' ? o['@id'] : null);
      const t = o.headline || o.name;
      if (!u || !/\/p\//.test(u) || typeof t !== 'string') return;
      out.push({ url: absolute(u), title: t, date: o.datePublished || o.dateCreated || null, img: pickImage(o.image || o.thumbnailUrl) });
    });
  }
  return out;
}

function fromNextData(html) {
  const m = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i)
         || html.match(/<script[^>]+type=["']application\/json["'][^>]*>(\{[\s\S]*?"props"[\s\S]*?)<\/script>/i);
  if (!m) return [];
  const data = JSON.parse(m[1]);
  const out = [];
  walk(data, o => {
    const title = str(o.title) || str(o.web_title) || str(o.headline);
    const slug = str(o.slug) || str(o.web_slug);
    const link = str(o.web_url) || str(o.url);
    if (!title) return;
    const url = slug ? ORIGIN + '/p/' + slug : (link && /\/p\//.test(link) ? absolute(link) : null);
    if (!url) return;
    out.push({
      url,
      title,
      date: str(o.publish_date) || str(o.published_at) || str(o.displayed_date) || str(o.scheduled_at) || str(o.created_at) || null,
      img: pickImage(o.thumbnail_url || o.thumbnail || o.image_url || o.image || o.cover_image),
    });
  });
  return out;
}

function fromAnchors(html) {
  const body = html.replace(/<script[\s\S]*?<\/script>/gi, '');
  const re = /href=["'](?:https?:\/\/theedit\.elizabeth\.style)?(\/p\/[A-Za-z0-9._~-]+)["']/g;
  const out = [], seen = new Set();
  let m;
  while ((m = re.exec(body))) {
    const path = m[1];
    if (seen.has(path)) continue;
    seen.add(path);
    // start just past the end of the opening <a ...> tag we matched inside
    const gt = body.indexOf('>', m.index);
    const start = gt < 0 ? m.index : gt + 1;
    const win = body.slice(start, start + 6000);
    const pre = body.slice(Math.max(0, m.index - 2000), m.index);
    // Any beehiiv CDN URL will do -- src, srcset, data-src, style, preload.
    const img = beehiivImg(win) || beehiivImg(pre);
    const date = pickDate(win) || pickDate(pre);
    const text = (win + '\n' + pre)
      .replace(/<[^>]+>/g, '\n')
      .split('\n')
      .map(s => entities(s).trim())
      .filter(Boolean);
    const heading = (win.match(/<h[1-6][^>]*>([\s\S]{1,200}?)<\/h[1-6]>/i) || [])[1];
    const clean = s => s.length >= 8
      && !/^\d/.test(s)
      && !/^(read more|load more|see more|subscribe|sign up|share)\b/i.test(s);
    const head = heading ? entities(heading.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() : null;
    const title = (head && clean(head)) ? head : (text.find(clean) || null);
    out.push({ url: ORIGIN + path, title, date, img });
  }
  return out;
}

// Next.js app router streams its data as escaped JSON inside <script> tags
// (self.__next_f.push). Un-escape, then pair each "slug" with the title,
// thumbnail and date nearest to it.
function fromJsonScan(html) {
  const un = html.replace(/\\"/g, '"').replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/');
  const re = /"slug"\s*:\s*"([A-Za-z0-9._~-]{3,200})"/g;
  const out = [];
  let m;
  while ((m = re.exec(un))) {
    const w = record(un, m.index);
    if (!w) continue;
    const rawTitle = (w.match(/"(?:title|web_title|headline|name)"\s*:\s*"([^"]{4,300})"/) || [])[1];
    if (!rawTitle) continue;
    // The flight payload is JSON inside a JS string, so "&" arrives as \u0026 (sometimes
    // with the backslash itself escaped). Decode it, or the card prints "\u0026" verbatim.
    const title = uDecode(rawTitle);
    const img = (w.match(/"(?:thumbnail_url|thumbnail|image_url|cover_image|image)"\s*:\s*"(https?:\/\/[^"]+)"/) || [])[1];
    const d = pickJsonDate(w);
    out.push({
      url: ORIGIN + '/p/' + m[1], title, img: img || null, date: d.value,
      dateKey: d.key, dateKeys: (w.match(/"[a-z_]*(?:date|_at)"/g) || []).slice(0, 8),
    });
  }
  return out;
}

// Slice out just the JSON object containing position `at`, so a record with no
// title of its own cannot borrow the neighbouring record's. Bounded, because
// this runs against ~700 KB of payload. `at` is the opening quote of the "slug"
// key, so scanning from at-1 with inStr=false gives the right parity.
function uDecode(s) {
  return s.replace(/\\+u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function record(s, at, span) {
  span = span || 3000;
  const lo = Math.max(0, at - span), hi = Math.min(s.length, at + span);
  let depth = 0, open = -1, inStr = false;
  for (let i = at - 1; i >= lo; i--) {
    const c = s[i];
    if (c === '"' && s[i - 1] !== '\\') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '}') depth++;
    else if (c === '{') { if (depth === 0) { open = i; break; } depth--; }
  }
  if (open < 0) return null;
  depth = 0; inStr = false;
  for (let i = open; i < hi; i++) {
    const c = s[i];
    if (c === '"' && s[i - 1] !== '\\') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return s.slice(open, i + 1); }
  }
  return null;
}

// Records carry several date-ish keys and the modification timestamps sort
// first alphabetically and positionally. Ask for the publication date by name,
// in priority order, instead of taking whichever appears first.
const DATE_KEYS = ['publish_date', 'published_at', 'publish_at', 'displayed_date',
                   'scheduled_at', 'post_date', 'date', 'created_at'];

function pickJsonDate(w) {
  for (const k of DATE_KEYS) {
    const m = w.match(new RegExp('"' + k + '"\\s*:\\s*"?([^",}\\]]+)"?'));
    const v = m && m[1] && m[1].trim();
    if (v && v !== 'null' && v !== 'undefined') return { key: k, value: v };
  }
  return { key: null, value: null };
}

// The streamed payload gives the S3 origin. Rewrite it to the same resized CDN
// URL the rest of the site uses, so the homepage does not pull full-size PNGs.
const S3_ORIGIN = /^https?:\/\/beehiiv-images-production\.s3\.amazonaws\.com\/(uploads\/.+)$/;
const CDN = 'https://media.beehiiv.com/cdn-cgi/image/fit=scale-down,format=auto,onerror=redirect,quality=80/';

function cdnImage(u) {
  if (!u) return null;
  const m = String(u).match(S3_ORIGIN);
  return m ? CDN + m[1] : u;
}

function beehiivImg(s) {
  const m = s.match(/https?:\/\/media\.beehiiv\.com\/[^"'\s\\)>]+/);
  return m ? entities(m[0]) : null;
}

function pickDate(s) {
  const m = s.match(/>\s*([A-Z][a-z]{2}\s+\d{1,2},\s+\d{4})\s*</)
        || s.match(/datetime=["']([^"']+)["']/i)
        || s.match(/>\s*(\d{1,2}\s+[A-Z][a-z]+\s+\d{4})\s*</);
  return m ? m[1] : null;
}

// Only reached when every strategy failed. Short strings, safe to eyeball.
function fingerprint(html) {
  const i = html.search(/href=["'](?:https?:\/\/theedit\.elizabeth\.style)?\/p\//);
  const near = i < 0 ? '' : html.slice(Math.max(0, i - 2000), i + 4000);
  const ld = (html.match(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i) || [])[1] || '';
  let ldShape = null;
  try {
    const o = JSON.parse(ld.trim());
    ldShape = { type: o['@type'] || null, keys: Object.keys(o).slice(0, 20) };
  } catch { ldShape = ld ? 'unparseable, ' + ld.length + ' chars' : null; }

  // What did the anchor scan actually see for the first few links?
  let sample = [];
  try {
    sample = fromAnchors(html).slice(0, 3).map(x => ({
      url: x.url, title: x.title, date: x.date, img: x.img ? x.img.slice(0, 90) : null,
    }));
  } catch (e) { sample = ['error: ' + ((e && e.message) || e)]; }

  return {
    hasNextData: /__NEXT_DATA__/.test(html),
    nextFlight: (html.match(/__next_f/g) || []).length,
    ldJsonBlocks: (html.match(/application\/ld\+json/g) || []).length,
    ldShape,
    pLinks: (html.match(/\/p\/[A-Za-z0-9._~-]+/g) || []).length,
    beehiivImages: (html.match(/media\.beehiiv\.com/g) || []).length,
    imgTags: (html.match(/<img\b/gi) || []).length,
    srcset: (html.match(/srcset=/gi) || []).length,
    dataSrc: (html.match(/data-src=/gi) || []).length,
    escapedSlugKeys: (html.match(/\\"slug\\"/g) || []).length,
    plainSlugKeys: (html.match(/"slug"\s*:/g) || []).length,
    anchorSample: sample,
    // Raw markup around the first post link. This is what a parser has to work
    // with; everything above is just a summary of it.
    raw: near.slice(0, 3500),
  };
}

/* ----------------------------------------------------------------- render */

function render(it, shownDate) {
  const chosen = shownDate || it.date;
  return {
    url: it.url,
    title: titleCase(it.title),
    date: formatDate(chosen) || '',
    img: cdnImage(it.img),
    raw: {
      title: it.title,
      date: it.date,
      dateKey: it.dateKey || null,
      dateKeys: it.dateKeys || null,
      dateShownOnPage: shownDate || null,
      dateSource: shownDate ? 'page' : (it.dateKey || 'payload'),
    },
  };
}

class GridSwap {
  constructor(items) { this.items = items; }
  element(el) { el.setInnerContent(this.items.map(card).join('\n\n'), { html: true }); }
}

function card(it) {
  return '    <a class="post" href="' + esc(it.url) + '">\n'
       + '      <img src="' + esc(it.img) + '" alt="" loading="lazy" decoding="async">\n'
       + '      <span class="b"><span class="d">' + esc(it.date) + '</span>'
       + '<span class="t">' + esc(it.title) + '</span></span></a>';
}

const SMALL = new Set(['a', 'an', 'and', 'as', 'at', 'but', 'by', 'for', 'from', 'in',
  'into', 'nor', 'of', 'on', 'onto', 'or', 'over', 'per', 'the', 'to', 'up', 'via', 'vs', 'with']);

function titleCase(s) {
  s = String(s).replace(/\s+/g, ' ').trim().replace(/\s+-\s+/g, ' — ');
  if (s !== s.toUpperCase()) return s;              // already cased, leave it alone
  const parts = s.split(' ');
  return parts.map((w, i) => {
    const lower = w.toLowerCase();
    const first = i === 0 || parts[i - 1] === '—' || /[:.]$/.test(parts[i - 1] || '');
    const last = i === parts.length - 1;
    if (!first && !last && SMALL.has(lower)) return lower;
    return lower.replace(/^([a-zà-ÿ])/, c => c.toUpperCase());
  }).join(' ');
}

function formatDate(d) {
  if (d === null || d === undefined || d === '') return null;
  const raw = String(d).trim();
  let t;
  if (/^\d{9,13}$/.test(raw)) {
    t = raw.length <= 10 ? Number(raw) * 1000 : Number(raw);   // unix seconds or ms
  } else {
    t = Date.parse(raw);
  }
  if (isNaN(t)) return raw;
  try {
    return new Intl.DateTimeFormat('en-AU',
      { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(t));
  } catch {
    return String(d);
  }
}

/* ------------------------------------------------------------------ utils */

function walk(node, cb, depth) {
  depth = depth || 0;
  if (!node || typeof node !== 'object' || depth > 12) return;
  if (Array.isArray(node)) { for (const v of node) walk(v, cb, depth + 1); return; }
  cb(node);
  for (const k in node) walk(node[k], cb, depth + 1);
}

function str(v) { return typeof v === 'string' && v.trim() ? v.trim() : null; }

function pickImage(v) {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) { for (const x of v) { const r = pickImage(x); if (r) return r; } return null; }
  if (v && typeof v === 'object') return str(v.url) || str(v.contentUrl) || str(v.src);
  return null;
}

function absolute(u) { return /^https?:/i.test(u) ? u : ORIGIN + (u.charAt(0) === '/' ? '' : '/') + u; }

function entities(s) {
  return s.replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
          .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
          .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
          .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/&mdash;/g, '—').replace(/&ndash;/g, '–')
          .replace(/&rsquo;/g, '’').replace(/&lsquo;/g, '‘');
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
