// Vault login/logout execution. The extension fills credentials directly
// in the page's isolated world; the model only ever receives a status
// string. Origin is re-verified from the tab's real URL immediately before
// filling — exact match, no subdomain inheritance. Observation masking and
// screenshot refusal on sign-in pages are the layer's existing behaviour.
import { loginsForOrigin } from '@src/lumatrail/vault-logins';
import type { VaultLogin } from '@src/lumatrail/vault-logins';
import { trustedOrigin } from '@src/lumatrail/signin';

export interface FillResult {
  ok: boolean;
  /** Machine status only — never contains username/password/page values. */
  status: 'submitted' | 'filled' | 'otp-step' | 'no-password-field' | 'origin-mismatch' | 'tab-gone' | 'fill-failed';
}

/**
 * Runs in the page (isolated world) via chrome.scripting.executeScript.
 * Self-contained: no closure over extension code. Returns status only.
 */
function fillInPage(username: string, password: string, submit: boolean): { status: string } {
  const visible = (el: Element): boolean => {
    const r = (el as HTMLElement).getBoundingClientRect();
    const style = getComputedStyle(el as HTMLElement);
    return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const setValue = (el: HTMLInputElement, value: string): void => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const passwords = [...document.querySelectorAll<HTMLInputElement>('input[type="password"]')].filter(
    el => visible(el) && !el.disabled,
  );
  if (!passwords.length) return { status: 'no-password-field' };
  const passwordEl = passwords[0];
  const form = passwordEl.form;
  const scope: ParentNode = form ?? document;
  const candidates = [...scope.querySelectorAll<HTMLInputElement>('input')].filter(
    el => visible(el) && !el.disabled && el !== passwordEl,
  );
  const usernameEl =
    candidates.find(el => /username|email/i.test(el.autocomplete || '')) ??
    candidates.find(el => el.type === 'email') ??
    candidates.filter(el => ['text', 'tel', ''].includes(el.type)).at(-1);
  if (usernameEl) setValue(usernameEl, username);
  setValue(passwordEl, password);
  if (!submit) return { status: 'filled' };
  const submitEl =
    scope.querySelector<HTMLElement>('button[type="submit"], input[type="submit"]') ??
    [...scope.querySelectorAll<HTMLElement>('button')].find(el =>
      /sign in|log in|login|continue|submit/i.test(el.textContent || ''),
    );
  if (submitEl && visible(submitEl)) {
    submitEl.click();
    return { status: 'submitted' };
  }
  if (form) {
    form.requestSubmit();
    return { status: 'submitted' };
  }
  return { status: 'filled' };
}

function pageStateInPage(): { otp: boolean; logout: boolean; passwordField: boolean } {
  const visible = (el: Element): boolean => {
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const otp = [...document.querySelectorAll<HTMLInputElement>('input')].some(
    el =>
      visible(el) &&
      (/one-time-code/i.test(el.autocomplete || '') ||
        /\botp\b|one[- ]time|verification code/i.test(el.name + el.id + (el.getAttribute('aria-label') || ''))),
  );
  const logout = [...document.querySelectorAll<HTMLElement>('button, a, [role="button"]')].some(
    el => visible(el) && /^\s*(log ?out|sign ?out)\s*$/i.test(el.textContent || ''),
  );
  const passwordField = [...document.querySelectorAll<HTMLInputElement>('input[type="password"]')].some(visible);
  return { otp, logout, passwordField };
}

function clickLogoutInPage(): { clicked: boolean } {
  const visible = (el: Element): boolean => {
    const r = (el as HTMLElement).getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const el = [...document.querySelectorAll<HTMLElement>('button, a, [role="button"]')].find(
    e => visible(e) && /^\s*(log ?out|sign ?out)\s*$/i.test(e.textContent || ''),
  );
  if (!el) return { clicked: false };
  el.click();
  return { clicked: true };
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Fill (and optionally submit) one vault login on a tab. Caller handles approval. */
export async function fillVaultLogin(tabId: number, login: VaultLogin, submit: boolean): Promise<FillResult> {
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, status: 'tab-gone' };
  }
  // Re-verify against the tab's real URL at fill time, exact origin only.
  if (!tab.url || !loginsForOrigin([login], tab.url).length) return { ok: false, status: 'origin-mismatch' };
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: fillInPage,
      args: [login.username, login.password, submit],
    });
    const status = (result?.result as { status?: string } | undefined)?.status;
    if (status === 'no-password-field') return { ok: false, status };
    if (status !== 'submitted' && status !== 'filled') return { ok: false, status: 'fill-failed' };
    if (status === 'submitted') {
      await sleep(1200);
      const state = await pageState(tabId).catch(() => null);
      if (state?.otp) return { ok: true, status: 'otp-step' };
    }
    return { ok: true, status };
  } catch {
    return { ok: false, status: 'fill-failed' };
  }
}

async function pageState(tabId: number): Promise<{ otp: boolean; logout: boolean; passwordField: boolean } | null> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    func: pageStateInPage,
  });
  return (result?.result as { otp: boolean; logout: boolean; passwordField: boolean } | undefined) ?? null;
}

export interface LogoutResult {
  ok: boolean;
  status: 'signed-out' | 'clicked-unverified' | 'no-logout-control' | 'tab-gone' | 'origin-mismatch';
}

/** Click the page's logout control and verify signed-out state. Caller handles approval. */
export async function vaultLogout(tabId: number, expectedOrigin?: string): Promise<LogoutResult> {
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, status: 'tab-gone' };
  }
  const trusted = tab.url ? trustedOrigin(tab.url) : null;
  if (!trusted || (expectedOrigin && trusted.origin !== expectedOrigin))
    return { ok: false, status: 'origin-mismatch' };
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: clickLogoutInPage,
    });
    if (!(result?.result as { clicked?: boolean } | undefined)?.clicked)
      return { ok: false, status: 'no-logout-control' };
    await sleep(1000);
    const state = await pageState(tabId).catch(() => null);
    const after = await chrome.tabs.get(tabId).catch(() => null);
    const signedOut = !!state && !state.logout && (state.passwordField || after?.url !== tab.url);
    return signedOut ? { ok: true, status: 'signed-out' } : { ok: true, status: 'clicked-unverified' };
  } catch {
    return { ok: false, status: 'no-logout-control' };
  }
}
