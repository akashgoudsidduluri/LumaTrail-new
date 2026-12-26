// The sensitivity classifier: deterministic, from the accessible name and structural facts.
// It answers what the action will do; for forms, whether it will submit one. It follows the ideas of huashu-chrome's
// payment gate (vocabulary, and a money amount next to a generic confirmation label), written independently, and is
// deliberately kept at that scope for the first version: vocabulary, money next to a generic label, form ownership
// and HTML implicit submission, with no wider heuristics (the user's direction, 2026-10-04).
// The vocabulary errs toward inclusion: a false positive costs one prompt, a false negative an irreversible action.
import type { SensitiveCategory } from '../../protocol/results';
import type { FormFacts } from '../../probe';
import { quote } from '../text';

/** Builds a case-insensitive matcher: English phrases match on word boundaries, Chinese phrases anywhere. */
function vocabulary(english: string[], chinese: string[]): RegExp {
  const words = english.map(w => w.trim().split(/\s+/).join('\\s*'));
  return new RegExp(`\\b(?:${words.join('|')})\\b|${chinese.join('|')}`, 'i');
}

export const PAY_WORDS = vocabulary(
  [
    'pay',
    'payment',
    'pay now',
    'buy',
    'buy now',
    'purchase',
    'checkout',
    'check out',
    'place order',
    'place the order',
    'order now',
    'complete order',
    'complete purchase',
    'complete booking',
    'book now',
    'subscribe',
    'donate',
    'confirm and pay',
    'transfer money',
    'top up',
  ],
  ['付款', '支付', '购买', '下单', '结账', '结算', '充值', '订阅', '转账', '捐款'],
);
export const DELETE_WORDS = vocabulary(
  [
    'delete',
    'remove',
    'discard',
    'deactivate',
    'destroy',
    'erase',
    'purge',
    'trash',
    'unsubscribe',
    'cancel subscription',
    'cancel my subscription',
    'cancel account',
    'cancel membership',
    'cancel order',
    'close account',
  ],
  ['删除', '移除', '清空', '注销', '取消订阅'],
);
export const SUBMIT_WORDS = vocabulary(
  [
    'submit',
    'send',
    'publish',
    'post',
    'confirm',
    'apply',
    'sign up',
    'register',
    'save',
    'update',
    'create',
    'approve',
    'reject',
  ],
  ['提交', '发送', '发布', '确认', '保存', '更新', '创建', '批准', '拒绝', '驳回'],
);
/** Add-to-cart/basket/bag: reversible, low-consequence — no approval card in Ask mode (Akash, 2026-12-25).
 * Checkout/order/payment vocabulary still wins: "Buy now" and "Place order" are pay, never cart-add. */
export const CART_ADD = /\badd\b[^.]{0,40}\bto\s+(?:the\s+)?(?:cart|basket|bag)\b|^add to (?:cart|basket|bag)$/i;
export function isCartAdd(name: string): boolean {
  return CART_ADD.test(name.trim()) && !PAY_WORDS.test(name);
}

/** Checkout navigation ("Proceed to Buy", "Checkout"): approval card, not payment handover. Placing/paying stays pay. */
/** Account changes: approval by default (compromise rule), mouse and keyboard alike.
 * Cart/selection stay ungated; these never do, even as a shortcut intent. */
export const ACCOUNT_WORDS = vocabulary(
  [
    'change email',
    'change password',
    'update email',
    'update password',
    'change address',
    'update address',
    'change phone',
    'update phone',
    'change name',
    'update profile',
    'save profile',
    'account settings',
    'security settings',
    'two-factor',
    'two factor',
    'enable 2fa',
    'disable 2fa',
    'add payment method',
    'remove payment method',
    'change plan',
    'upgrade plan',
    'downgrade plan',
  ],
  ['修改邮箱', '修改密码', '账户设置'],
);
export const CHECKOUT_NAV =
  /^(?:proceed to (?:buy|checkout|check out)|go to checkout|checkout|check out|continue to checkout)\b/i;
const DELETE_CLASSES = /(^|[\s_-])(delete|remove|destroy|trash|discard)([\s_-]|$)/i;
/** Reversible selection controls: ticking a cart row ("Select … for checkout"), quantity, options. No card. */
const SELECTION_ROLES = new Set(['checkbox', 'radio', 'switch', 'option', 'menuitemcheckbox', 'menuitemradio']);
export function isSelection(input: ClassifyInput): boolean {
  const role = input.role.toLowerCase();
  if (input.facts.submitter) return false;
  // A selection control is only reversible when selecting is all it does.
  // "Delete account" / "Remove payment method" / "Allow access" toggles
  // carry their consequence in the label (the toggle itself can be the
  // destructive effect), so consequential vocabulary is never exempted
  // by the control's role. Cart selection ("Select … for checkout")
  // stays exempt: checkout navigation is not a consequence of ticking.
  // Quantity steppers are reversible even though they say "remove one".
  if (/^(?:increase|decrease|add one|remove one)\b[^.]*\b(?:quantity|qty)\b/i.test(input.name.trim())) return true;
  if (GRANT_WORDS.test(input.name)) return false;
  if (DELETE_WORDS.test(input.name)) return false;
  if (ACCOUNT_WORDS.test(input.name)) return false;
  if (DELETE_CLASSES.test(input.facts.classes)) return false;
  if (SELECTION_ROLES.has(role) || input.facts.type === 'checkbox' || input.facts.type === 'radio') return true;
  if ((role === 'spinbutton' || role === 'combobox') && /quantity|qty/i.test(input.name)) return true;
  if (/^(?:increase|decrease|add one|remove one)\b[^.]*\b(?:quantity|qty)\b/i.test(input.name.trim())) return true;
  return false;
}

/** A cookie banner's refusal ("Reject all", "Reject cookies"), which is not a write although "reject" is. */
export const COOKIE_REJECT = /cookie|^reject\s+all$|^(?:拒绝所有|全部拒绝|拒绝全部)$/i;
/** Granting access: protected, like a payment. */
export const GRANT_WORDS = vocabulary(
  ['authorize', 'authorise', 'allow access', 'grant access', 'give access'],
  ['授权', '允许访问', '授予访问'],
);
/** An affirmative label, which grants access on a consent page; "Allow" alone elsewhere is a cookie banner's. */
export const AFFIRMATIVE = /^(?:allow|continue|accept|approve|agree|yes|允许|继续|接受|同意|批准)(?:\b|$)/i;
/** The address path of a consent page. */
const CONSENT_PATH = /oauth|authori[sz]e|consent/i;

function onConsentPage(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return CONSENT_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}
/** A generic confirmation label: pay when a money amount is next to it. */
export const GENERIC_CONFIRM =
  /^(?:confirm|ok|okay|continue|next|proceed|agree|submit|yes|确认|确定|继续|下一步)(?:\b|$)/i;

export interface ClassifyInput {
  /** activate: a click, or Enter/Space on a focused button or link; enter: Enter in a field or submit:true. */
  mode: 'activate' | 'enter';
  /** The accessible name read during revalidation. */
  name: string;
  role: string;
  facts: FormFacts;
  /** The address of the frame the element is in, for the consent-page rule of `grant`. */
  url?: string;
}

export interface Classification {
  category: SensitiveCategory | null;
  reason: string;
}

function byName(name: string, money: string, url?: string): Classification | null {
  if (DELETE_WORDS.test(name))
    return { category: 'delete', reason: `the name ${quote(name)} is destructive vocabulary` };
  if (ACCOUNT_WORDS.test(name))
    return { category: 'submit', reason: `the name ${quote(name)} is an account change (approval by default)` };
  if (CHECKOUT_NAV.test(name.trim()))
    return { category: 'submit', reason: `the name ${quote(name)} is checkout navigation (approval, not payment)` };
  if (PAY_WORDS.test(name)) return { category: 'pay', reason: `the name ${quote(name)} is payment vocabulary` };
  // Grant before submit, so a consent form's submit button is a grant.
  if (GRANT_WORDS.test(name)) return { category: 'grant', reason: `the name ${quote(name)} grants access` };
  if (AFFIRMATIVE.test(name.trim()) && onConsentPage(url)) {
    return { category: 'grant', reason: `${quote(name)} on a consent page` };
  }
  if (GENERIC_CONFIRM.test(name.trim()) && money) {
    return { category: 'pay', reason: `${quote(name)} next to the amount ${quote(money, 40)}` };
  }
  return null;
}

/**
 * Whether Enter in a field submits its form owner (HTML implicit submission): the form has a default button that is
 * not disabled, or no submit button at all and at most one field that blocks implicit submission.
 */
export function enterSubmits(facts: FormFacts): boolean {
  const form = facts.form;
  if (!form) return false;
  if (form.defaultButton) return !form.defaultButton.disabled;
  return !form.hasSubmitButton && form.blockingFields <= 1;
}

export function classify(input: ClassifyInput): Classification {
  const { facts } = input;
  const name = input.name.trim();
  if (input.mode === 'enter') {
    // Enter in a text field with no form sends what it holds in chat, comment and message boxes (item 6).
    if (!facts.form && facts.textEntry && !facts.searchField) {
      return {
        category: 'submit',
        reason: 'Enter in a text field with no form (a chat or comment box sends on Enter)',
      };
    }
    if (!facts.form || !enterSubmits(facts)) return { category: null, reason: 'Enter does not submit a form here' };
    // The default button's name says what the submission does; a search form is exempt from submit only, so pay
    // and delete still need the user, as they would for a click on that button. Both its accessible name and the
    // probe's approximation are checked: either one is enough.
    const names = [facts.form.defaultButton?.accessibleName, facts.form.defaultButton?.name].filter(
      (n): n is string => !!n,
    );
    for (const button of names) {
      if (isCartAdd(button)) return { category: null, reason: 'add to cart is reversible; no approval needed' };
      const named = byName(button, facts.money, input.url);
      if (named) return { ...named, reason: `Enter submits the form through ${quote(button)}: ${named.reason}` };
    }
    if (facts.form.search) return { category: null, reason: 'a search form' };
    return {
      category: 'submit',
      reason: `Enter submits the form (${facts.form.method.toUpperCase()} ${quote(facts.form.action)})`,
    };
  }
  if (isCartAdd(name)) return { category: null, reason: 'add to cart is reversible; no approval needed' };
  if (isSelection(input)) return { category: null, reason: 'selection/quantity is reversible; no approval needed' };
  const named = byName(name, facts.money, input.url);
  if (named) return named;
  if (DELETE_CLASSES.test(facts.classes))
    return { category: 'delete', reason: `its class or test ID (${quote(facts.classes, 80)}) is destructive` };
  if (facts.submitter && facts.form && !facts.form.search) {
    return {
      category: 'submit',
      reason: `it submits its form (${facts.form.method.toUpperCase()} ${quote(facts.form.action)})`,
    };
  }
  if (SUBMIT_WORDS.test(name) && !facts.form?.search && !COOKIE_REJECT.test(name))
    return { category: 'submit', reason: `the name ${quote(name)} is submission vocabulary` };
  return { category: null, reason: 'not submit, pay or delete' };
}
