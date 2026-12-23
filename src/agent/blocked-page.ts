// Early detection of pages the agent cannot work through: a Cloudflare
// challenge, a CAPTCHA widget, a 503/429 rate-limit page, an access-denied
// wall. Left alone, the model retries against these until the run budget is
// gone; detected early, the loop re-observes once and hands the step to the
// user (or tells them to wait) instead.
//
// False positives are the danger: an article *about* CAPTCHAs or Cloudflare
// must not flag. So a flag always needs a conjunction — a title/heading
// signal plus challenge structure (a verify-human checkbox, a widget frame,
// a challenge URL), or two structural signals. Words in body text alone
// never flag. Pure: signals in, verdict out; the loop owns the hand-over.

export type BlockedKind = 'cloudflare' | 'captcha' | 'rate-limit' | 'access-denied';

export interface BlockedSignals {
  /** The page title, when the result carries one (`result.page.title`). */
  title?: string;
  url?: string;
  /**
   * The observation text the model would see: a snapshot outline
   * (`[a1] checkbox "Verify you are human"`, `heading "…"`, `text "…"`)
   * or read/markdown text (`# heading`, paragraphs).
   */
  text: string;
}

export interface BlockedPage {
  kind: BlockedKind;
  /** The signals that fired, for the note the model and the user read. */
  signals: string[];
  /** What the user is asked to do, as a short plain sentence for ask_user. */
  handoverMessage: string;
}

const STRUCTURAL_ROLES = new Set([
  'heading',
  'checkbox',
  'button',
  'link',
  'iframe',
  'alert',
  'dialog',
  'textbox',
  'img',
  'image',
]);

interface Parsed {
  title: string;
  headings: string[];
  /** Names of structural elements (checkbox/button/iframe/…), lowercased lines. */
  structural: string[];
  /** Body text lines (outline `text "…"` and plain paragraphs), lowercased. */
  body: string[];
  all: string;
}

function unquote(s: string): string {
  return s.replace(/^[«"“]|["»”]$/g, '').trim();
}

function parse(signals: BlockedSignals): Parsed {
  const headings: string[] = [];
  const structural: string[] = [];
  const body: string[] = [];
  for (const raw of signals.text.split('\n')) {
    // Diff observations mark added lines with "+"; removed lines ("-") are
    // elements that are gone and must not count as present structure.
    const trimmed = raw.trim();
    if (trimmed.startsWith('- ')) continue;
    const line = trimmed.startsWith('+ ') ? trimmed.slice(2) : trimmed;
    if (!line) continue;
    const markdown = /^#{1,4}\s+(.*)$/.exec(line);
    if (markdown) {
      headings.push(unquote(markdown[1]).toLowerCase());
      continue;
    }
    // Outline line: optional [ref], a role, then a quoted name.
    const outline = /^(?:\[\w+\]\s+)?([a-z][a-z-]*)\s+(.+)$/.exec(line);
    if (outline && (STRUCTURAL_ROLES.has(outline[1]) || outline[1] === 'text')) {
      const name = unquote(outline[2].replace(/\s*\([^)]*\)\s*$/, '')).toLowerCase();
      if (outline[1] === 'heading') headings.push(name);
      else if (outline[1] === 'text') body.push(name);
      else structural.push(`${outline[1]} ${name}`);
      continue;
    }
    body.push(line.toLowerCase());
  }
  return {
    title: (signals.title ?? '').trim().toLowerCase(),
    headings,
    structural,
    body,
    all: signals.text.toLowerCase(),
  };
}

const has = (lines: string[], re: RegExp) => lines.some(l => re.test(l));

function siteOf(url: string | undefined): string {
  if (!url) return 'this site';
  try {
    return new URL(url).hostname || 'this site';
  } catch {
    return 'this site';
  }
}

/**
 * Whether this observation is a blocked page, and which kind. Returns null
 * for ordinary pages, including articles that merely mention these words.
 */
export function detectBlockedPage(signals: BlockedSignals): BlockedPage | null {
  const p = parse(signals);
  const url = (signals.url ?? '').toLowerCase();
  const site = siteOf(signals.url);
  const fired: string[] = [];
  const flag = (kind: BlockedKind, handoverMessage: string): BlockedPage => ({
    kind,
    signals: fired,
    handoverMessage,
  });

  const titleJustAMoment = /^just a moment\.*$/.test(p.title);
  const headingJustAMoment = has(p.headings, /^just a moment\.*$/);
  const cfBrand = /cloudflare/.test(p.all) || /cloudflare/.test(p.title);
  // A verify-human control, not a sentence about one: a checkbox/button whose
  // name is the check, or a heading that is exactly the check.
  const verifyControl =
    has(p.structural, /^(checkbox|button) (verify you are human|verify you are not a robot|i'?m not a robot)\b/) ||
    has(p.headings, /^(verify you are human|security verification|verify you are not a robot)\.?$/);
  const checkingText = has(
    p.body,
    /checking your browser|checking if the site connection is secure|needs to review the security of your connection|security verification|verify you are human|enable javascript and cookies to continue/,
  );
  const challengeUrl = /cdn-cgi\/challenge|__cf_chl|challenge-platform/.test(url);

  // --- Cloudflare challenge -------------------------------------------------
  if (challengeUrl && (cfBrand || verifyControl || titleJustAMoment || headingJustAMoment)) {
    fired.push('challenge URL', ...(cfBrand ? ['Cloudflare named on the page'] : []));
    return flag('cloudflare', `Complete the security check on ${site} in this tab, then press Done.`);
  }
  if ((titleJustAMoment || headingJustAMoment) && (cfBrand || verifyControl || checkingText)) {
    fired.push(
      titleJustAMoment ? 'title "Just a moment…"' : 'heading "Just a moment…"',
      ...(verifyControl ? ['verify-human control'] : []),
      ...(cfBrand ? ['Cloudflare named on the page'] : []),
      ...(checkingText && !verifyControl && !cfBrand ? ['browser-check text'] : []),
    );
    return flag('cloudflare', `Complete the security check on ${site} in this tab, then press Done.`);
  }
  if (/^attention required/.test(p.title) && cfBrand) {
    fired.push('title "Attention Required"', 'Cloudflare named on the page');
    return flag('cloudflare', `Complete the security check on ${site} in this tab, then press Done.`);
  }
  if (verifyControl && cfBrand) {
    fired.push('verify-human control', 'Cloudflare named on the page');
    return flag('cloudflare', `Complete the security check on ${site} in this tab, then press Done.`);
  }

  // --- CAPTCHA widget -------------------------------------------------------
  const widget = p.structural.find(l => /recaptcha|hcaptcha|turnstile|arkose|funcaptcha/.test(l));
  const robotCheckbox = has(p.structural, /^checkbox i'?m not a robot\b/);
  if (widget && (verifyControl || robotCheckbox || widget.startsWith('iframe') || widget.startsWith('checkbox'))) {
    fired.push(`captcha widget (${widget.slice(0, 60)})`, ...(robotCheckbox ? ['"I\'m not a robot" checkbox'] : []));
    return flag('captcha', `Solve the CAPTCHA on ${site} in this tab, then press Done.`);
  }
  if (robotCheckbox && /captcha|recaptcha|hcaptcha/.test(p.all)) {
    fired.push('"I\'m not a robot" checkbox', 'captcha named on the page');
    return flag('captcha', `Solve the CAPTCHA on ${site} in this tab, then press Done.`);
  }
  const robotCheckTitle =
    /^(robot check|are you a robot|prove you are human)\.?$/.test(p.title) ||
    has(p.headings, /^(robot check|are you a robot|prove you are human)\.?$/);
  if (robotCheckTitle && has(p.body, /not a robot|characters you see|type the characters|enter the characters/)) {
    fired.push('robot-check title/heading', 'character-entry text');
    return flag('captcha', `Solve the CAPTCHA on ${site} in this tab, then press Done.`);
  }
  if (has(p.headings, /^complete the (captcha|security check)/) && (verifyControl || /captcha/.test(p.all))) {
    fired.push('heading asking to complete the captcha/security check');
    return flag('captcha', `Solve the CAPTCHA on ${site} in this tab, then press Done.`);
  }

  // --- 503 / 429 rate limit ---------------------------------------------------
  // Anchored title/heading: an article *about* 503s has a longer, questioning
  // title; an error page's title starts with the code or the refusal.
  const errorTitle =
    /^(503|429)\b/.test(p.title) ||
    /\b503\b.*\bservice unavailable\b/.test(p.title) ||
    /^(service unavailable|too many requests|temporarily unavailable)\.?$/.test(p.title) ||
    has(p.headings, /^(503|429)\b/) ||
    has(p.headings, /^(service unavailable|too many requests|temporarily unavailable)\.?$/) ||
    has(p.headings, /^rush hour\.?$/);
  const waitText = has(
    p.body,
    /try again (later|in)|rush hour|temporarily unavailable|too many requests|rate limit|servers? (are|is) (busy|experiencing)|please wait|come back later/,
  );
  // Error pages are short. A long page with an anchored-looking heading is an
  // article unless it also says "rush hour" in the body.
  const shortPage = signals.text.length < 6_000;
  if (errorTitle && waitText && (shortPage || has(p.body, /rush hour/))) {
    fired.push('503/429-style title or heading', 'wait/try-again text');
    return flag(
      'rate-limit',
      `${site} is rate-limiting or overloaded right now. Wait a little, reload the tab, then press Done — or cancel and I will report what I have so far.`,
    );
  }

  // --- Access denied wall -----------------------------------------------------
  if (
    /^access denied\.?$/.test(p.title) &&
    shortPage &&
    has(p.body, /don'?t have permission|permission to access|reference #|error 403|\b403\b/)
  ) {
    fired.push('title "Access Denied"', 'permission/403 text');
    return flag(
      'access-denied',
      `${site} is refusing access in this tab. If you can get past it (sign in, reload), do that and press Done — or cancel and I will report what I have so far.`,
    );
  }

  return null;
}

/** The note appended to a tool result when a blocked page is handed over. */
export function blockedNote(
  blocked: BlockedPage,
  outcome: 'given-back' | 'cancelled' | 'unavailable' | 'still-blocked' | 'budget',
): string {
  const what = {
    cloudflare: 'a Cloudflare security check',
    captcha: 'a CAPTCHA',
    'rate-limit': 'a rate-limit / service-unavailable page',
    'access-denied': 'an access-denied page',
  }[blocked.kind];
  const head = `blocked page: this is ${what} (${blocked.signals.join('; ')}).`;
  switch (outcome) {
    case 'given-back':
      return `${head} It was handed to the user, who says they dealt with it and gave the tab back. Observe the page before acting; do not assume the task state from before the block.`;
    case 'still-blocked':
      return `${head} It was handed to the user and is still blocked afterwards. Do not retry against it: ask the user, or finish with "partial" and what you verified before the block.`;
    case 'cancelled':
      return `${head} It was handed to the user, who cancelled. Do not try to get past it another way: ask the user, or finish with "partial".`;
    case 'unavailable':
      return `${head} It could not be handed to the user from here. Do not keep retrying against it: ask the user with ask_user (kind "takeover"), or finish with "partial" and what you verified before the block.`;
    case 'budget':
      return `${head} The run budget is spent, so it was not handed over; the final partial answer reports the block instead of retrying against it.`;
  }
}
