/**
 * Vault login entries (Secure Store-like, experimental/unaudited).
 *
 * Entries live as ONE encrypted vault value (`logins`), so locked storage
 * shows only the entry name "logins" — no origins, usernames or passwords.
 * The model never receives an entry: it may only ask the extension to log
 * in/out on a tab, and gets back a status. Origin matching is exact
 * (scheme + host + port); subdomains do not inherit a login.
 */
import { maskAccount, trustedOrigin } from './signin';

export const LOGINS_VAULT_ENTRY = 'logins';
export type LoginPermission = 'ask' | 'auto';

export interface VaultLogin {
  id: string;
  /** Exact origin, e.g. https://amazon.in (http only for loopback fixtures). */
  origin: string;
  username: string;
  password: string;
  /** 'ask' (default): approval card every use. 'auto': use without a card. */
  permission: LoginPermission;
  createdAt: string;
  updatedAt: string;
}

/** What UI/cards may show: never the password, username masked. */
export interface MaskedLogin {
  id: string;
  origin: string;
  maskedUsername: string;
  permission: LoginPermission;
}

/** Normalise user input ("amazon.in", "https://amazon.in/login") to an origin, or null. */
export function normalizeLoginOrigin(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  const trusted = trustedOrigin(withScheme);
  if (!trusted) return null;
  // Real logins are HTTPS-only; HTTP is accepted solely for loopback fixtures.
  if (!trusted.verified && !trusted.loopback) return null;
  return trusted.origin;
}

/** Mask a username for display: email/phone/anything, never the full value. */
export function maskUsername(username: string): string {
  const trimmed = username.trim();
  if (trimmed.includes('@')) return maskAccount(trimmed);
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length >= 7 && digits.length >= trimmed.length - 3) return `***${digits.slice(-2)}`;
  if (trimmed.length <= 2) return '***';
  return `${trimmed[0]}***`;
}

export function maskedLogin(login: VaultLogin): MaskedLogin {
  return {
    id: login.id,
    origin: login.origin,
    maskedUsername: maskUsername(login.username),
    permission: login.permission,
  };
}

export function parseLogins(value: string | undefined): VaultLogin[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (l): l is VaultLogin =>
        !!l &&
        typeof l === 'object' &&
        typeof (l as VaultLogin).id === 'string' &&
        typeof (l as VaultLogin).origin === 'string' &&
        typeof (l as VaultLogin).username === 'string' &&
        typeof (l as VaultLogin).password === 'string' &&
        ((l as VaultLogin).permission === 'ask' || (l as VaultLogin).permission === 'auto'),
    );
  } catch {
    return [];
  }
}

export const serializeLogins = (logins: VaultLogin[]): string => JSON.stringify(logins);

/** Exact-origin matches only. A login for amazon.in never fills www.amazon.in or evil-amazon.in. */
export function loginsForOrigin(logins: VaultLogin[], pageUrl: string): VaultLogin[] {
  const trusted = trustedOrigin(pageUrl);
  if (!trusted || (!trusted.verified && !trusted.loopback)) return [];
  return logins.filter(l => l.origin === trusted.origin);
}

export function validateLoginInput(input: {
  origin: string;
  username: string;
  password: string;
  permission?: string;
}):
  | { ok: true; origin: string; username: string; password: string; permission: LoginPermission }
  | { ok: false; reason: string } {
  const origin = normalizeLoginOrigin(input.origin);
  if (!origin) return { ok: false, reason: 'Site must be an HTTPS origin (e.g. https://amazon.in)' };
  const username = input.username.trim();
  if (!username) return { ok: false, reason: 'Username required' };
  if (!input.password) return { ok: false, reason: 'Password required' };
  return {
    ok: true,
    origin,
    username,
    password: input.password,
    permission: input.permission === 'auto' ? 'auto' : 'ask',
  };
}
