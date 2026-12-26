// Desktop relay policy (Stage 6): phone chat -> local relay -> extension.
// Pure validation shared by extension client and tests. Remote may only
// send a chat message or stop; approvals, consent, sign-in, payment and
// submit decisions are panel-only and have no remote representation.
import { redactText } from './redaction';

export const RELAY_MAX_TEXT = 4000;
export const RELAY_PAIRING_TTL_MS = 10 * 60 * 1000;
export const RELAY_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type RelayCommand =
  { type: 'chat'; id: string; text: string; at: number } | { type: 'stop'; id: string; at: number };

export type RelayEvent =
  | { type: 'status'; id: string; status: string; at: number }
  | { type: 'result'; id: string; text: string; at: number }
  | { type: 'needs-panel'; id: string; detail: string; at: number }
  | { type: 'error'; id: string; detail: string; at: number };

const FORBIDDEN = ['approve', 'answer', 'consent', 'submit', 'pay', 'sign-in', 'signin', 'otp', 'password'];

export function validateRelayCommand(raw: unknown): { ok: true; command: RelayCommand } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'not an object' };
  const m = raw as Record<string, unknown>;
  const type = String(m.type ?? '');
  if (FORBIDDEN.some(f => type.toLowerCase().includes(f)))
    return { ok: false, error: 'remote approvals are panel-only' };
  if (typeof m.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(m.id)) return { ok: false, error: 'bad id' };
  const at = typeof m.at === 'number' && Number.isFinite(m.at) ? m.at : Date.now();
  if (type === 'stop') return { ok: true, command: { type: 'stop', id: m.id, at } };
  if (type !== 'chat') return { ok: false, error: 'unknown command' };
  if (typeof m.text !== 'string') return { ok: false, error: 'text required' };
  const text = m.text.trim();
  if (!text) return { ok: false, error: 'empty text' };
  if (text.length > RELAY_MAX_TEXT) return { ok: false, error: `text over ${RELAY_MAX_TEXT} chars` };
  return { ok: true, command: { type: 'chat', id: m.id, text, at } };
}

export type RelayScope = 'lan' | 'cloud';
export interface RelayUrlOk {
  ok: true;
  /** http(s) origin the long-poll client uses (wss:// is normalized to https://). */
  url: string;
  scope: RelayScope;
  /** True only for https/wss. LAN http is allowed but labelled insecure. */
  tls: boolean;
  host: string;
  /** Human label shown in Settings, e.g. "LAN (plain HTTP, trusted Wi-Fi only)". */
  label: string;
  /** Exact consent scope text for a cloud relay; empty for LAN. */
  consentScope: string;
}

export function isPrivateRelayHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.endsWith('.local')
  );
}

/**
 * Relay URL policy (build .18):
 * - localhost / private LAN: http or https (ws/wss normalized), labelled;
 *   plain HTTP is LAN-only and never accepted for a public host.
 * - Cloud (public host): https/wss ONLY, and only with explicit user
 *   consent for that exact origin (`cloudConsentOrigin` must equal the
 *   URL origin). Consent is never inferred from typing the URL.
 * The consent scope names what transits the relay: phone chat/stop text
 * and status/result events. Approvals, consent, sign-in, payment and
 * OTP stay panel-only in every mode.
 */
export function validateRelayUrl(
  raw: string,
  opts: { cloudConsentOrigin?: string } = {},
): RelayUrlOk | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'not a URL' };
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return { ok: false, error: 'http(s) or ws(s) only' };
  if (u.username || u.password) return { ok: false, error: 'no credentials in URL' };
  const tls = u.protocol === 'https:' || u.protocol === 'wss:';
  const host = u.hostname.toLowerCase();
  const origin = `${tls ? 'https' : 'http'}://${u.host}`;
  if (isPrivateRelayHost(host)) {
    return {
      ok: true,
      url: origin,
      scope: 'lan',
      tls,
      host,
      label: tls ? 'LAN (TLS)' : 'LAN (plain HTTP, trusted Wi-Fi only)',
      consentScope: '',
    };
  }
  if (!tls) return { ok: false, error: 'cloud relay must use https/wss; plain http is LAN-only' };
  if (opts.cloudConsentOrigin !== origin)
    return {
      ok: false,
      error: `cloud relay ${origin} needs explicit consent for that exact origin in Settings`,
    };
  return {
    ok: true,
    url: origin,
    scope: 'cloud',
    tls: true,
    host,
    label: `Cloud relay (TLS) at ${host}`,
    consentScope:
      `Phone chat/stop text and run status/result events transit ${origin} over TLS. ` +
      'Approvals, provider consent, sign-in, payment and OTP stay in the extension panel; ' +
      'the relay cannot approve anything. Revoke by disabling the relay or revoking on the relay.',
  };
}

/**
 * Normalized consent origin for a relay URL as typed (wss→https,
 * ws→http, host as URL parses it), or '' when unparseable. Cloud
 * consent is bound to this exact string: ticking for origin A must
 * never carry over to origin B after the URL is edited (build .21).
 */
export function normalizeRelayConsentOrigin(raw: string): string {
  try {
    const u = new URL(raw.trim());
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return '';
    const tls = u.protocol === 'https:' || u.protocol === 'wss:';
    return `${tls ? 'https' : 'http'}://${u.host}`;
  } catch {
    return '';
  }
}

/** Consent counts only when ticked AND ticked for the current origin. */
export function relayConsentAllows(currentOrigin: string, tickedOrigin: string, ticked: boolean): boolean {
  return ticked && !!currentOrigin && tickedOrigin === currentOrigin;
}

// --- Push notifications: interface only, honestly disabled --------------------
// No push is sent until a VAPID key pair + subject are configured on the
// relay AND a browser subscription exists. Until then every status read
// says disabled with the reason; there is no fake "enabled" state.

export interface PushConfig {
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  /** mailto: or https: contact required by RFC 8292. */
  subject?: string;
}

export interface PushStatus {
  enabled: boolean;
  reason: string;
}

export function pushStatus(config: PushConfig | undefined): PushStatus {
  if (!config?.vapidPublicKey || !config?.vapidPrivateKey)
    return { enabled: false, reason: 'push disabled: no VAPID keys configured on the relay' };
  if (!config.subject || !/^(mailto:|https:)/.test(config.subject))
    return { enabled: false, reason: 'push disabled: VAPID subject (mailto:/https:) not configured' };
  return { enabled: true, reason: 'push configured (VAPID); delivery still needs a live subscription' };
}

export interface PushHook {
  status: PushStatus;
  /** Resolves delivered:false while disabled; never throws, never fakes delivery. */
  notify: (event: RelayEvent) => Promise<{ delivered: boolean; reason: string }>;
}

export function createPushHook(
  config: PushConfig | undefined,
  send?: (event: RelayEvent) => Promise<boolean>,
): PushHook {
  const status = pushStatus(config);
  return {
    status,
    notify: async event => {
      if (!status.enabled || !send) return { delivered: false, reason: status.reason };
      try {
        const delivered = await send(event);
        return { delivered, reason: delivered ? 'sent to push provider' : 'push provider refused' };
      } catch {
        return { delivered: false, reason: 'push send failed' };
      }
    },
  };
}

export function pairingExpired(createdAt: number, now: number): boolean {
  return now - createdAt > RELAY_PAIRING_TTL_MS;
}

/** Audit line: ids/types/timing only, text redacted + truncated. */
export function relayAuditLine(kind: string, id: string, text = '', at = Date.now()): string {
  const safe = redactText(text).text.slice(0, 80).replace(/\s+/g, ' ');
  return `${new Date(at).toISOString()} ${kind} id=${id}${safe ? ` text="${safe}"` : ''}`;
}

/** Map a panel event body to a phone-safe relay event (or null). */
export function relayEventFromPanel(id: string, body: { type: string; [k: string]: unknown }): RelayEvent | null {
  const at = Date.now();
  if (body.type === 'status' && typeof body.status === 'string') return { type: 'status', id, status: body.status, at };
  if (body.type === 'prompt' || body.type === 'handover' || body.type === 'consent')
    return { type: 'needs-panel', id, detail: 'Approval needed in the extension panel. Remote cannot approve.', at };
  if (body.type === 'message_end') {
    const entry = body.entry as { kind?: string; text?: string } | undefined;
    if (entry?.kind === 'assistant' && entry.text)
      return { type: 'result', id, text: redactText(entry.text).text.slice(0, 8000), at };
  }
  if (body.type === 'agent_end') return { type: 'status', id, status: 'done', at };
  if (body.type === 'error')
    return { type: 'error', id, detail: redactText(String(body.message ?? 'error')).text.slice(0, 300), at };
  return null;
}
