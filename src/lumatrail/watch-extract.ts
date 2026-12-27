/**
 * On-device extractors for watches. Pure string logic (the worker has no
 * DOMParser): a small tolerant HTML parser plus price/number/text/list/value
 * extraction. Fetched markup is untrusted data; nothing here executes it.
 */

export interface HtmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
  text: string;
}

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'wbr', 'col', 'area', 'base']);

// Hostile-markup bounds: a 1 MB body can hold ~100k nested tags, which must
// not overflow the call stack (all tree walks below are iterative) or grow
// without limit. Past the depth cap elements flatten into their parent (text
// is preserved); past the node cap parsing stops.
export const WATCH_PARSE_MAX_DEPTH = 256;
export const WATCH_PARSE_MAX_NODES = 60_000;
const MAX_ATTRS_PER_TAG = 64;
const MAX_ATTR_VALUE_CHARS = 4096;

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/**
 * Single-pass entity decoding: `&amp;#60;` stays `&#60;` (never double-decodes
 * into `<`), and out-of-range numeric entities (`&#x110000;`, `&#999999999;`)
 * become U+FFFD instead of throwing RangeError from String.fromCodePoint.
 */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|nbsp|amp|lt|gt|quot|apos);/gi, (whole, body: string) => {
    if (body[0] !== '#') return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
    const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : Number(body.slice(1));
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\uFFFD';
    return String.fromCodePoint(code);
  });
}

export function normalizeText(s: string): string {
  return decodeEntities(s).replace(/\s+/g, ' ').trim();
}

/** Tolerant HTML tree. Script/style bodies are kept as text on their node only. */
export function parseHtml(html: string): HtmlNode {
  const root: HtmlNode = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack: HtmlNode[] = [root];
  let nodes = 0;
  const tokenRe = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/?[a-zA-Z][^>]*>|[^<]+/gi;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html)) !== null) {
    if (nodes >= WATCH_PARSE_MAX_NODES) break;
    const tok = m[0];
    const top = stack[stack.length - 1];
    if (!tok.startsWith('<')) {
      nodes++;
      top.children.push({ tag: '#text', attrs: {}, children: [], text: tok });
      continue;
    }
    if (tok.startsWith('<!--') || /^<!doctype/i.test(tok)) continue;
    const close = /^<\/\s*([a-zA-Z0-9-]+)/.exec(tok);
    if (close) {
      const tag = close[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    const open = /^<\s*([a-zA-Z0-9-]+)([\s\S]*?)\/?>$/.exec(tok);
    if (!open) continue;
    const tag = open[1].toLowerCase();
    const attrs: Record<string, string> = {};
    let attrCount = 0;
    for (const a of open[2].matchAll(/([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
      if (++attrCount > MAX_ATTRS_PER_TAG) break;
      attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '').slice(0, MAX_ATTR_VALUE_CHARS);
    }
    const node: HtmlNode = { tag, attrs, children: [], text: '' };
    nodes++;
    top.children.push(node);
    if (tag === 'script' || tag === 'style') {
      // Swallow the raw body so markup inside strings cannot break the tree.
      // Search in place (lastIndex) instead of slicing the rest of the body:
      // slicing per script tag is O(n^2) on script-heavy pages.
      const endRe = new RegExp(`</${tag}\\s*>`, 'gi');
      endRe.lastIndex = tokenRe.lastIndex;
      const end = endRe.exec(html);
      node.text = end ? html.slice(tokenRe.lastIndex, end.index) : html.slice(tokenRe.lastIndex);
      tokenRe.lastIndex = end ? end.index + end[0].length : html.length;
      continue;
    }
    if (!VOID_TAGS.has(tag) && !/\/>$/.test(tok) && stack.length <= WATCH_PARSE_MAX_DEPTH) stack.push(node);
  }
  return root;
}

const SKIP_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'svg', 'head']);

/** Visible-ish text of a node; script/style/head excluded. Iterative: deep trees cannot overflow the stack. */
export function nodeText(node: HtmlNode): string {
  const parts: string[] = [];
  const stack: HtmlNode[] = [node];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur.tag === '#text') {
      parts.push(cur.text);
      continue;
    }
    if (SKIP_TEXT_TAGS.has(cur.tag)) continue;
    for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
  }
  return parts.join(' ');
}

const CHROME_TAGS = new Set(['header', 'nav', 'footer', 'aside']);

/** Text of a subtree skipping the given tags, iteratively and in document order. */
export function subtreeText(root: HtmlNode, skip: ReadonlySet<string>): string {
  const parts: string[] = [];
  const stack: HtmlNode[] = [root];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur.tag === '#text') {
      parts.push(cur.text);
      continue;
    }
    if (cur !== root && skip.has(cur.tag)) continue;
    for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
  }
  return parts.join(' ');
}

/** Main-content text: body minus header/nav/footer/aside chrome. */
export function mainText(root: HtmlNode): string {
  const body = findAll(root, n => n.tag === 'body')[0] ?? root;
  const skip = new Set([...SKIP_TEXT_TAGS, ...CHROME_TAGS]);
  return normalizeText(subtreeText(body, skip)) || normalizeText(nodeText(body));
}

/** Strip markup to visible-ish text (kept for compatibility). */
export function htmlToText(html: string): string {
  return normalizeText(nodeText(parseHtml(html)));
}

export function findAll(node: HtmlNode, pred: (n: HtmlNode) => boolean, out: HtmlNode[] = []): HtmlNode[] {
  const stack: HtmlNode[] = [];
  for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur.tag !== '#text' && pred(cur)) out.push(cur);
    for (let i = cur.children.length - 1; i >= 0; i--) stack.push(cur.children[i]);
  }
  return out;
}

// --- Minimal CSS selector support: tag, .class, #id, [attr], [attr="v"],
// descendant and child combinators, comma groups. Enough for watch recipes.
interface SimpleSelector {
  tag?: string;
  id?: string;
  classes: string[];
  attrs: Array<[string, string | undefined]>;
}

function parseSimple(part: string): SimpleSelector | null {
  const sel: SimpleSelector = { classes: [], attrs: [] };
  let rest = part.trim();
  const tag = /^([a-zA-Z][\w-]*|\*)/.exec(rest);
  if (tag) {
    if (tag[1] !== '*') sel.tag = tag[1].toLowerCase();
    rest = rest.slice(tag[0].length);
  }
  while (rest) {
    let mm: RegExpExecArray | null;
    if ((mm = /^\.([\w-]+)/.exec(rest))) sel.classes.push(mm[1]);
    else if ((mm = /^#([\w-]+)/.exec(rest))) sel.id = mm[1];
    else if ((mm = /^\[([\w:.-]+)(?:\s*([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]/.exec(rest))) {
      sel.attrs.push([mm[1].toLowerCase(), mm[3] ?? mm[4] ?? mm[5]?.trim()]);
    } else return null;
    rest = rest.slice(mm[0].length);
  }
  return sel;
}

function matchesSimple(node: HtmlNode, sel: SimpleSelector): boolean {
  if (node.tag === '#text' || node.tag === '#root') return false;
  if (sel.tag && node.tag !== sel.tag) return false;
  if (sel.id && node.attrs.id !== sel.id) return false;
  const classes = (node.attrs.class ?? '').split(/\s+/);
  if (!sel.classes.every(c => classes.includes(c))) return false;
  return sel.attrs.every(([k, v]) => k in node.attrs && (v === undefined || node.attrs[k] === v));
}

/** Query the parsed tree. Returns [] for an unsupported selector. */
export function querySelectorAll(root: HtmlNode, selector: string): HtmlNode[] {
  const out: HtmlNode[] = [];
  const seen = new Set<HtmlNode>();
  for (const group of selector.split(',').slice(0, 8)) {
    const parts = group
      .trim()
      .split(/\s*(>)\s*|\s+/)
      .filter(Boolean);
    // parts alternates simple / '>' ; rebuild steps
    const steps: Array<{ sel: SimpleSelector; child: boolean }> = [];
    let childNext = false;
    let bad = false;
    for (const part of parts) {
      if (part === '>') {
        childNext = true;
        continue;
      }
      const sel = parseSimple(part);
      if (!sel) {
        bad = true;
        break;
      }
      steps.push({ sel, child: childNext });
      childNext = false;
    }
    if (bad || !steps.length || steps.length > 16) continue;
    let current = [root];
    for (const step of steps) {
      const next: HtmlNode[] = [];
      const nextSeen = new Set<HtmlNode>();
      for (const base of current) {
        const pool = step.child ? base.children : findAll(base, () => true);
        for (const n of pool)
          if (matchesSimple(n, step.sel) && !nextSeen.has(n)) {
            nextSeen.add(n);
            next.push(n);
          }
      }
      current = next;
      if (!current.length) break;
    }
    for (const n of current)
      if (!seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
  }
  return out;
}

// --- Numbers and prices -------------------------------------------------

export type PriceResult =
  | { ok: true; amount: number; currency?: string; raw: string }
  | { ok: false; reason: 'none' | 'ambiguous' | 'multiple' };

const CURRENCY_OF: Record<string, string> = {
  '₹': 'INR',
  rs: 'INR',
  'rs.': 'INR',
  inr: 'INR',
  $: 'USD',
  usd: 'USD',
  '€': 'EUR',
  eur: 'EUR',
  '£': 'GBP',
  gbp: 'GBP',
};

/**
 * Parse a localized amount. `1,299.50`, `1.299,50`, `1 299,50`, `1,29,999`
 * are read; a lone `1.299` is ambiguous (thousands or decimal) and refused.
 */
export function parseAmount(raw: string): number | 'ambiguous' | undefined {
  const s = raw.replace(/[\s\u00a0]/g, '');
  if (!/^[\d.,]+$/.test(s)) return undefined;
  const hasDot = s.includes('.');
  const hasComma = s.includes(',');
  let normalized: string;
  if (hasDot && hasComma) {
    normalized = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (hasComma) {
    const parts = s.split(',');
    normalized = parts.length === 2 && parts[1].length !== 3 ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if (hasDot) {
    const parts = s.split('.');
    if (parts.length === 2 && parts[1].length === 3 && parts[0].length <= 3) return 'ambiguous';
    normalized = parts.length > 2 ? s.replace(/\./g, '') : s;
  } else normalized = s;
  const value = Number(normalized);
  return Number.isFinite(value) ? value : undefined;
}

const PRICE_TOKEN = String.raw`(?:₹|Rs\.?|INR|\$|USD|€|EUR|£|GBP)\s?([\d][\d.,\s]{0,40}\d|\d)|([\d][\d.,\s]{0,40}\d|\d)\s?(?:₹|Rs\.?|INR|\$|USD|€|EUR|£|GBP)`;

function priceFromMatch(m: RegExpExecArray): PriceResult {
  const amountRaw = (m[1] ?? m[2] ?? '').trim();
  const symbol = /₹|Rs\.?|INR|\$|USD|€|EUR|£|GBP/i.exec(m[0])?.[0].toLowerCase() ?? '';
  const amount = parseAmount(amountRaw);
  if (amount === 'ambiguous') return { ok: false, reason: 'ambiguous' };
  if (amount === undefined) return { ok: false, reason: 'none' };
  return { ok: true, amount, currency: CURRENCY_OF[symbol], raw: m[0].trim() };
}

/** First currency price in plain text (legacy helper; prefer extractPrice). */
export function extractFirstPrice(text: string): number | undefined {
  const m = new RegExp(PRICE_TOKEN, 'i').exec(text);
  if (!m) return undefined;
  const r = priceFromMatch(m);
  return r.ok ? r.amount : undefined;
}

function jsonLdObjects(root: HtmlNode): unknown[] {
  const out: unknown[] = [];
  for (const script of findAll(root, n => n.tag === 'script' && /ld\+json/i.test(n.attrs.type ?? ''))) {
    try {
      const parsed: unknown = JSON.parse(script.text);
      // Iterative with a cap: deeply nested JSON-LD cannot overflow the stack.
      const stack: unknown[] = [parsed];
      while (stack.length && out.length < 500) {
        const v = stack.pop();
        if (Array.isArray(v)) {
          for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
        } else if (v && typeof v === 'object') {
          out.push(v);
          const values = Object.values(v);
          for (let i = values.length - 1; i >= 0; i--) stack.push(values[i]);
        }
      }
    } catch {
      // malformed JSON-LD is ignored, other extractors still run
    }
  }
  return out;
}

/** Read a dotted path (`offers.price`, `offers.0.price`) from a value. */
export function jsonPath(value: unknown, path: string): unknown {
  let cur: unknown = value;
  const parts = path.split('.').filter(Boolean);
  if (parts.length > 32) return undefined;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Price with currency: JSON-LD offers, product meta, itemprop, then a
 * labelled price in main text (nav/header/footer and struck-through prices
 * excluded), then any currency amount in main text.
 *
 * Product identity (.24): when a page shows several DIFFERENT prices
 * (headphones ₹1,299 beside a ₹99 accessory case), picking the first is
 * how a watch alerts on the wrong product. Distinct prices at the same
 * evidence level are 'multiple' — uncertain, never guessed; the user
 * narrows with a selector. A unique labelled/structured price still wins
 * over unlabelled amounts elsewhere on the page.
 */

/** Product binding (.25 I): a structured price is only trusted when it
 *  plausibly belongs to the page's main product. If the heading/title
 *  names a different product than the JSON-LD offer (headphones page,
 *  only a ₹99 case in JSON-LD), or the heading itself shows a different
 *  price, the result is 'multiple' — uncertain, never a match. */
function headingText(root: HtmlNode): string {
  const h1 = findAll(root, n => n.tag === 'h1')[0];
  if (h1) return normalizeText(nodeText(h1));
  const og = findAll(root, n => n.tag === 'meta' && n.attrs.property === 'og:title')[0];
  if (og?.attrs.content) return normalizeText(og.attrs.content);
  const title = findAll(root, n => n.tag === 'title')[0];
  return title ? normalizeText(nodeText(title)) : '';
}
const singular = (t: string): string =>
  t.length > 4 && t.endsWith('ies') ? `${t.slice(0, -3)}y` : t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t;
const nameTokens = (s: string): Set<string> =>
  new Set(
    s
      .toLowerCase()
      // Capacity spacing is not identity (.30.2): "256 GB" == "256GB".
      .replace(/(\d+(?:\.\d+)?)\s+(gb|tb|mb|mah|inch|inches|mm|cm|kg|ml|hz|mp)\b/g, '$1$2')
      .split(/[^\p{L}\p{N}]+/u)
      // Short tokens are noise unless they carry a digit: model numbers
      // ("Phone 15", "X42") are variant identity, not noise (.30.1 P1-4).
      .filter(t => t.length >= 3 || /\d/.test(t))
      .map(singular),
  );
// Accessory words (.27): an offer for the case/cover/strap of a product
// is a different product from the product itself, however many brand or
// model words they share ("Aster Headphones Carry Case" ₹499 is not
// "Aster Wireless Headphones" ₹5,499). Singularized forms.
const ACCESSORY_TOKENS = new Set([
  'case',
  'cover',
  'strap',
  'charger',
  'cable',
  'adapter',
  'adaptor',
  'mount',
  'stand',
  'holder',
  'pouch',
  'sleeve',
  'skin',
  'protector',
  'replacement',
  'spare',
  'accessory',
  'dock',
  'cradle',
  'bag',
  'earpad',
  'cushion',
  'refill',
  'filter',
  'battery',
  'remote',
  'stylus',
  'keyboard',
  'mouse',
]);
const accessoryTokens = (tokens: ReadonlySet<string>): Set<string> =>
  new Set([...tokens].filter(t => ACCESSORY_TOKENS.has(t)));

/**
 * Substantial name match (.27): one shared word (usually just the brand)
 * never binds a structured offer to the heading product. The offer must
 * share at least half of the shorter name and, for a multi-word heading,
 * at least two words; accessory words must agree on both sides.
 */
const VARIANT_TOKENS = new Set([
  'pro',
  'max',
  'ultra',
  'plus',
  'mini',
  'lite',
  'air',
  'fe',
  'se',
  'xl',
  'xs',
  'premium',
  'standard',
  'basic',
]);
// Capacity/size variant tokens (.30 P1): a 256GB heading must never bind
// a 128GB offer's price, and an offer that does not state the heading's
// variant cannot verify it — abstain ("cannot verify this variant").
const capacityTokens = (s: string): Set<string> =>
  new Set(
    [...s.toLowerCase().matchAll(/(\d+(?:\.\d+)?)\s*(gb|tb|mb|mah|inches|inch|mm|cm|kg|ml|hz|mp)\b/g)].map(
      m => `${m[1]}${m[2] === 'inches' ? 'inch' : m[2]}`,
    ),
  );
// Colour variant tokens (.30.1 P1-4): a red heading must never bind a
// blue offer's price, and an offer that does not state the heading's
// colour cannot verify it — abstain, exactly like capacity. Singularized
// forms ("greys" -> "grey" via nameTokens).
const COLOR_TOKENS = new Set([
  'red',
  'blue',
  'green',
  'black',
  'white',
  'silver',
  'gold',
  'golden',
  'grey',
  'gray',
  'pink',
  'purple',
  'violet',
  'orange',
  'yellow',
  'brown',
  'beige',
  'cream',
  'navy',
  'teal',
  'maroon',
  'magenta',
  'cyan',
  'ivory',
  'charcoal',
  'bronze',
  'copper',
  'rose',
  'lavender',
  'mint',
  'olive',
  'turquoise',
  'burgundy',
  'khaki',
  'peach',
  'coral',
  'lilac',
  'indigo',
  'amber',
  'graphite',
  'midnight',
  'starlight',
]);
// Model-code identity (.30.1 P1-4): any token carrying a digit is a model
// or spec code ("X42" vs "X43", "Phone 15" vs "Phone 16", "1000XM5").
// Name overlap alone let X43's price bind an X42 heading. The sets must
// match exactly; a missing or extra code is unverified variant evidence.
const modelTokens = (tokens: ReadonlySet<string>): Set<string> => new Set([...tokens].filter(t => /\d/.test(t)));
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...b].every(t => a.has(t));
function nameMatchesHeading(headingTokens: ReadonlySet<string>, name: string, heading = ''): boolean {
  const tokens = nameTokens(name);
  if (!tokens.size || !headingTokens.size) return false;
  if (!sameSet(capacityTokens(heading), capacityTokens(name))) return false;
  // Variant identity (.28 B): Pro heading + Mini offer must abstain.
  if (
    !sameSet(
      new Set([...headingTokens].filter(t => VARIANT_TOKENS.has(t))),
      new Set([...tokens].filter(t => VARIANT_TOKENS.has(t))),
    )
  )
    return false;
  if (!sameSet(accessoryTokens(headingTokens), accessoryTokens(tokens))) return false;
  if (
    !sameSet(
      new Set([...headingTokens].filter(t => COLOR_TOKENS.has(t))),
      new Set([...tokens].filter(t => COLOR_TOKENS.has(t))),
    )
  )
    return false;
  if (!sameSet(modelTokens(headingTokens), modelTokens(tokens))) return false;
  const overlap = [...tokens].filter(t => headingTokens.has(t)).length;
  const shorter = Math.min(headingTokens.size, tokens.size);
  if (overlap < Math.ceil(shorter / 2)) return false;
  if (headingTokens.size >= 2 && overlap < 2) return false;
  return true;
}

/** Visible main-content text with struck-through/old-price elements removed. */
function visibleMainText(root: HtmlNode): string {
  const body = findAll(root, n => n.tag === 'body')[0] ?? root;
  const parts: string[] = [];
  const stack: HtmlNode[] = [body];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.tag === '#text') {
      parts.push(node.text);
      continue;
    }
    if (node !== body) {
      if (SKIP_TEXT_TAGS.has(node.tag) || CHROME_TAGS.has(node.tag)) continue;
      if (['s', 'del', 'strike'].includes(node.tag)) continue;
      if (/(old|was|cross|mrp|list[-_ ]?price|strike)/i.test(`${node.attrs.class ?? ''} ${node.attrs.id ?? ''}`))
        continue;
    }
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
  return normalizeText(parts.join(' ')) || mainText(root);
}

export function structuredPriceConflictsHeading(
  root: HtmlNode,
  price: { amount: number; currency?: string },
  productNames: readonly string[],
): boolean {
  const heading = headingText(root);
  if (!heading) return false;
  const headingPrice = new RegExp(PRICE_TOKEN, 'i').exec(heading);
  if (headingPrice) {
    const r = priceFromMatch(headingPrice);
    if (r.ok && r.amount !== price.amount) return true;
  }
  // Visible price conflict (.27): the page visibly prices its main
  // product, and no visible amount is the structured one — the
  // structured offer is for something else (the ₹499 case beside the
  // ₹5,499 headphones). Uncertain, never a match.
  const visible: Array<{ amount: number; currency?: string }> = [];
  for (const m of visibleMainText(root).matchAll(new RegExp(PRICE_TOKEN, 'gi'))) {
    const r = priceFromMatch(m);
    if (r.ok) visible.push({ amount: r.amount, currency: r.currency });
  }
  if (
    visible.length &&
    !visible.some(v => v.amount === price.amount && (!v.currency || !price.currency || v.currency === price.currency))
  )
    return true;
  if (productNames.length) {
    const headingTokens = nameTokens(heading.replace(new RegExp(PRICE_TOKEN, 'gi'), ' '));
    if (headingTokens.size && !productNames.some(name => nameMatchesHeading(headingTokens, name, heading))) return true;
  }
  return false;
}

/** Preview of what a price watch would bind to (.25 I): selected
 *  product, price, currency and source excerpt for user confirmation
 *  before arming; uncertain when binding cannot be established. */
export function extractProductPreview(root: HtmlNode): {
  ok: boolean;
  product?: string;
  amount?: number;
  currency?: string;
  excerpt: string;
  reason?: string;
} {
  const price = extractPrice(root);
  const heading = headingText(root);
  if (!price.ok)
    return { ok: false, product: heading || undefined, excerpt: heading.slice(0, 160), reason: price.reason };
  return {
    ok: true,
    product: heading || undefined,
    amount: price.amount,
    currency: price.currency,
    excerpt: `${heading} — ${price.raw}`.slice(0, 160),
  };
}

export function extractPrice(root: HtmlNode, selector?: string): PriceResult {
  if (selector) {
    const nodes = querySelectorAll(root, selector);
    if (!nodes.length) return { ok: false, reason: 'none' };
    const scoped: HtmlNode = { tag: '#root', attrs: {}, children: nodes, text: '' };
    return extractPrice(scoped);
  }
  const distinct = (prices: Array<{ amount: number; currency?: string; raw: string }>): PriceResult | null => {
    const seen = new Map<string, (typeof prices)[number]>();
    for (const price of prices) seen.set(`${price.currency ?? ''}:${price.amount}`, price);
    if (seen.size > 1) return { ok: false, reason: 'multiple' };
    const only = [...seen.values()][0];
    return only ? { ok: true, ...only } : null;
  };
  // JSON-LD: every offer on the page, not just the first product's.
  const ldPrices: Array<{ amount: number; currency?: string; raw: string }> = [];
  const ldNames: string[] = [];
  for (const obj of jsonLdObjects(root)) {
    const offers = jsonPath(obj, 'offers');
    for (const offer of Array.isArray(offers) ? offers : [offers]) {
      const price = jsonPath(offer, 'price') ?? (offer === offers ? jsonPath(obj, 'price') : undefined);
      if (price === undefined) continue;
      const amount = typeof price === 'number' ? price : parseAmount(String(price));
      if (amount === 'ambiguous') return { ok: false, reason: 'ambiguous' };
      if (typeof amount !== 'number') continue;
      const currency = jsonPath(offer, 'priceCurrency') ?? jsonPath(obj, 'priceCurrency');
      const offerName = [jsonPath(obj, 'name'), jsonPath(offer, 'name'), jsonPath(obj, 'sku'), jsonPath(offer, 'sku')]
        .filter((v): v is string => typeof v === 'string' && !!v.trim())
        .join(' ');
      if (offerName) ldNames.push(offerName);
      ldPrices.push({
        amount,
        currency: typeof currency === 'string' ? currency.toUpperCase() : undefined,
        raw: String(price),
      });
    }
  }
  const fromLd = distinct(ldPrices);
  if (fromLd) {
    if (fromLd.ok && structuredPriceConflictsHeading(root, fromLd, ldNames)) return { ok: false, reason: 'multiple' };
    return fromLd;
  }
  const metas = findAll(
    root,
    n =>
      n.tag === 'meta' &&
      (n.attrs.property === 'product:price:amount' || n.attrs.itemprop === 'price' || n.attrs.name === 'price') &&
      !!n.attrs.content,
  );
  if (metas.length) {
    const cur = findAll(
      root,
      n => n.tag === 'meta' && /price:currency|currency/i.test(n.attrs.property ?? n.attrs.itemprop ?? ''),
    )[0];
    const prices = [];
    for (const meta of metas) {
      const amount = parseAmount(meta.attrs.content.trim());
      if (amount === 'ambiguous') return { ok: false, reason: 'ambiguous' };
      if (typeof amount === 'number')
        prices.push({ amount, currency: cur?.attrs.content?.toUpperCase(), raw: meta.attrs.content });
    }
    const fromMeta = distinct(prices);
    if (fromMeta) return fromMeta;
  }
  const items = findAll(root, n => n.attrs.itemprop === 'price');
  if (items.length) {
    const prices = [];
    for (const item of items) {
      const raw = item.attrs.content ?? normalizeText(nodeText(item));
      const labelled = new RegExp(PRICE_TOKEN, 'i').exec(raw);
      if (labelled) {
        const r = priceFromMatch(labelled);
        if (!r.ok) return r;
        prices.push({ amount: r.amount, currency: r.currency, raw: r.raw });
        continue;
      }
      const amount = parseAmount(raw.replace(/[^\d.,]/g, ''));
      if (typeof amount === 'number') prices.push({ amount, raw });
    }
    const fromItems = distinct(prices);
    if (fromItems) return fromItems;
  }
  const text = visibleMainText(root);
  const labelledPrices = [];
  for (const m of text.matchAll(
    new RegExp(String.raw`(?:price|now|sale|our price|offer price|deal)\D{0,24}?(${PRICE_TOKEN})`, 'gi'),
  )) {
    const inner = new RegExp(PRICE_TOKEN, 'i').exec(m[1]);
    if (!inner) continue;
    const r = priceFromMatch(inner);
    if (!r.ok) return r;
    labelledPrices.push({ amount: r.amount, currency: r.currency, raw: r.raw });
  }
  const fromLabelled = distinct(labelledPrices);
  if (fromLabelled) return fromLabelled;
  const anyPrices = [];
  for (const m of text.matchAll(new RegExp(PRICE_TOKEN, 'gi'))) {
    const r = priceFromMatch(m);
    if (!r.ok) return r;
    anyPrices.push({ amount: r.amount, currency: r.currency, raw: r.raw });
  }
  return distinct(anyPrices) ?? { ok: false, reason: 'none' };
}

/** First number in text (locale-aware via parseAmount; ambiguous refused). */
export function extractNumber(text: string): number | 'ambiguous' | undefined {
  const m = /-?[\d][\d.,\s]{0,40}\d|-?\d/.exec(text);
  if (!m) return undefined;
  const neg = m[0].startsWith('-');
  const value = parseAmount(m[0].replace(/^-/, '').trim());
  if (typeof value !== 'number') return value;
  return neg ? -value : value;
}

/**
 * Selector value: `json-ld:<path>`, `json:<path>` / bare path on a JSON body,
 * `meta:<property>`, or a CSS selector's text.
 */
export function extractValue(root: HtmlNode, body: string, selector: string): { found: boolean; value?: string } {
  const sel = selector.trim();
  if (sel.startsWith('json-ld:')) {
    const path = sel.slice('json-ld:'.length);
    for (const obj of jsonLdObjects(root)) {
      const v = jsonPath(obj, path) ?? jsonPath(obj, path.replace(/^offers\./, 'offers.0.'));
      if (v !== undefined && v !== null) return { found: true, value: String(v) };
    }
    return { found: false };
  }
  const jsonBody = (): unknown => {
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  };
  if (sel.startsWith('json:')) {
    const v = jsonPath(jsonBody(), sel.slice(5));
    return v === undefined || v === null ? { found: false } : { found: true, value: String(v) };
  }
  if (sel.startsWith('meta:')) {
    const name = sel.slice(5);
    const meta = findAll(root, n => n.tag === 'meta' && (n.attrs.property === name || n.attrs.name === name))[0];
    return meta ? { found: true, value: meta.attrs.content ?? '' } : { found: false };
  }
  const nodes = querySelectorAll(root, sel);
  if (nodes.length) return { found: true, value: normalizeText(nodeText(nodes[0])) };
  // Bare dotted path against a JSON body (e.g. selector "status").
  if (/^[\w-]+(\.[\w-]+)*$/.test(sel)) {
    const parsed = jsonBody();
    if (parsed !== undefined) {
      const v = jsonPath(parsed, sel);
      if (v !== undefined && v !== null) return { found: true, value: String(v) };
    }
  }
  return { found: false };
}

/**
 * List items for a selector: matched elements' texts; when one container
 * matches, its li / direct children are the items. `found` distinguishes a
 * present-but-empty list from a missing selector (absence safety).
 */
export function extractList(root: HtmlNode, selector: string | undefined): { found: boolean; items: string[] } {
  const clean = (items: string[]) =>
    items
      .map(i => normalizeText(i).slice(0, 120))
      .filter(Boolean)
      .slice(0, 100);
  if (!selector?.trim()) {
    const lists = querySelectorAll(root, 'ul, ol');
    if (!lists.length) return { found: false, items: [] };
    return { found: true, items: clean(lists.flatMap(l => querySelectorAll(l, 'li').map(nodeText))) };
  }
  const nodes = querySelectorAll(root, selector);
  if (!nodes.length) return { found: false, items: [] };
  if (nodes.length === 1) {
    const lis = querySelectorAll(nodes[0], 'li');
    if (lis.length) return { found: true, items: clean(lis.map(nodeText)) };
    const kids = nodes[0].children.filter(c => c.tag !== '#text');
    if (kids.length > 1) return { found: true, items: clean(kids.map(nodeText)) };
  }
  return { found: true, items: clean(nodes.map(nodeText)) };
}

/**
 * Durable product/variant identity of a page (.30.2): the heading plus
 * structured product names/SKUs, canonicalised to a token fingerprint.
 * A watch stores the fingerprint from its first trustworthy sample;
 * later samples must match it even when heading and offer agree with
 * each other about a different product (whole-product swap at a stable
 * URL must never alert for the original item).
 */
export function productIdentity(root: HtmlNode): { name: string; fingerprint: string } {
  const heading = headingText(root);
  const names: string[] = [];
  for (const obj of jsonLdObjects(root)) {
    for (const v of [jsonPath(obj, 'name'), jsonPath(obj, 'sku'), jsonPath(obj, 'mpn'), jsonPath(obj, 'gtin13')])
      if (typeof v === 'string' && v.trim()) names.push(v.trim());
  }
  const name = heading || names[0] || '';
  const tokens = nameTokens([heading, ...names].join(' '));
  return { name, fingerprint: [...tokens].sort().join(' ') };
}

/** Whether a current identity still matches a stored baseline fingerprint. */
export function identityMatchesBaseline(
  baselineFingerprint: string,
  current: { name: string; fingerprint: string },
): boolean {
  if (!baselineFingerprint || !current.fingerprint) return true;
  const baseline = new Set(baselineFingerprint.split(' ').filter(Boolean));
  if (!baseline.size) return true;
  // Exact variant sets (model codes, capacity, colour, variant words,
  // accessory words) plus substantial name overlap, reusing the same
  // binding rules as structured-price verification.
  return nameMatchesHeading(baseline, current.fingerprint, baselineFingerprint);
}
