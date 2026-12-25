// Which key a press or a typed text actually dispatches, for the confirmation gate and policy layer 2.
// The classification follows the key Puppeteer sends, not the name the agent wrote: its US layout sends Enter for
// "Enter", "NumpadEnter", "\r" and "\n", and Space for "Space" and " ".

export type KeyMode = 'activate' | 'enter' | 'none';

/** The element a key goes to, as far as the gate cares. */
export interface KeyElement {
  tag: string;
  type: string;
  contentEditable?: boolean;
}

/** A chord split as the page port presses it: parts trimmed, empty parts dropped, the last part is the key. */
export function splitChord(keys: string): { modifiers: string[]; key: string } {
  const parts = keys
    .split('+')
    .map(p => p.trim())
    .filter(Boolean);
  const key = parts.pop() ?? '';
  return { modifiers: parts, key };
}

/** The key Puppeteer dispatches for a key name or a typed character, as far as the gate cares. */
export function dispatchedKey(key: string): string {
  if (key === 'Enter' || key === 'NumpadEnter' || key === '\r' || key === '\n') return 'Enter';
  if (key === ' ' || key === 'Space') return 'Space';
  return key;
}

/**
 * Whether releasing a key is what activates: Space clicks a button, a checkbox, a radio or a summary on keyup, where
 * Enter acts on keydown. What the release does is decided when it arrives, after the keydown's handlers ran.
 */
export function releaseActivates(key: string): boolean {
  return dispatchedKey(key) === 'Space';
}

const BUTTON_TYPES = ['button', 'submit', 'image', 'reset'];
const TOGGLE_TYPES = ['checkbox', 'radio'];

/**
 * What a pressed key does to an element. Enter in an input (a checkbox or radio included), a select or a textarea
 * may submit its form; Enter or Space on a button, link or any other element activates it; Space toggles a checkbox
 * or radio; Space in a field or textarea is text. Errs toward a prompt: a false positive costs one question.
 */
export function keyMode(key: string, el: KeyElement): KeyMode {
  const k = dispatchedKey(key);
  if (k !== 'Enter' && k !== 'Space') return 'none';
  const button = el.tag === 'input' && BUTTON_TYPES.includes(el.type);
  if ((el.tag === 'input' && !button) || el.tag === 'select' || el.tag === 'textarea') {
    if (k === 'Enter') return 'enter';
    return el.tag === 'input' && TOGGLE_TYPES.includes(el.type) ? 'activate' : 'none';
  }
  return 'activate';
}

/**
 * The key in a typed text that can submit or activate: typing presses a key for every character the layout knows,
 * so "\n" or "\r" is Enter and " " is Space. Enter is returned before Space.
 */
export function typedKey(text: string): 'Enter' | 'Space' | null {
  if (/[\r\n]/.test(text)) return 'Enter';
  if (text.includes(' ')) return 'Space';
  return null;
}

const SAFE_KEYS = new Set([
  'Escape',
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);
const EDIT_CHORDS = new Set(['a', 'c', 'v', 'x', 'z', 'y', 'f']);

/**
 * A site keyboard shortcut: a chord or single key the page itself handles (Amazon Shift+Alt+K adds to cart,
 * Gmail "e" archives). It activates no focused button, so keyMode says 'none' — but its effect can be a write,
 * so the gate must judge it as one instead of letting it bypass Ask mode as a workaround for a covered button.
 * Safe navigation/editing keys are not shortcuts: Escape, Tab, arrows, paging, and edit chords inside a field.
 */
export function isSiteShortcut(keys: string, el: KeyElement): boolean {
  const { modifiers, key } = splitChord(keys);
  const mods = new Set(modifiers.map(m => m.toLowerCase()));
  const editable =
    !!el.contentEditable ||
    el.tag === 'textarea' ||
    el.tag === 'select' ||
    (el.tag === 'input' && !BUTTON_TYPES.includes(el.type) && !TOGGLE_TYPES.includes(el.type));
  const k = dispatchedKey(key);
  if (k === 'Enter' || k === 'Space') return false; // keyMode already classifies these
  if (mods.has('alt') || mods.has('meta') || mods.has('command')) {
    return !(mods.size === 1 && mods.has('alt') && (k === 'ArrowLeft' || k === 'ArrowRight'));
  }
  if (mods.has('control') || mods.has('ctrl')) {
    return !(editable && EDIT_CHORDS.has(k.toLowerCase())) && k.toLowerCase() !== 'f';
  }
  if (SAFE_KEYS.has(k) || /^F\d{1,2}$/.test(k)) return false;
  if (editable) return false; // typing / editing in a field
  // Outside a field, a printable key (with or without Shift) or Delete/Backspace is the page's shortcut.
  return k.length === 1 || k === 'Delete' || k === 'Backspace';
}

/** Declared intent is add-to-cart only (not checkout/order/payment): the shortcut path is allowed ungated. */
export function isCartIntent(intent: string | undefined): boolean {
  if (!intent) return false;
  if (/checkout|place (?:the )?order|order now|pay|purchase|buy now/i.test(intent)) return false;
  return /add[^.]{0,40}to\s+(?:the\s+)?(?:cart|basket|bag)|add to cart/i.test(intent);
}

const STRENGTH: Record<KeyMode, number> = { none: 0, activate: 1, enter: 2 };

/**
 * What typing a text (then Enter, with submit) does to an element. Typed keys in a textarea or a contenteditable
 * only edit it; elsewhere they count as presses. The stronger mode wins when both apply.
 */
export function typedMode(text: string, submit: boolean, el: KeyElement): KeyMode {
  const typed = typedKey(text);
  const editsText = el.tag === 'textarea' || !!el.contentEditable;
  const fromText = typed && !editsText ? keyMode(typed, el) : 'none';
  const fromSubmit = submit ? keyMode('Enter', el) : 'none';
  return STRENGTH[fromSubmit] >= STRENGTH[fromText] ? fromSubmit : fromText;
}
