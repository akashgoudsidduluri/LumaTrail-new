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

/** Relay URL must be localhost or private LAN, http(s); no cloud default. */
export function validateRelayUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { ok: false, error: 'not a URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'http(s) only' };
  if (u.username || u.password) return { ok: false, error: 'no credentials in URL' };
  const host = u.hostname.toLowerCase();
  const priv =
    host === 'localhost' ||
    host === '::1' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.endsWith('.local');
  if (!priv) return { ok: false, error: 'relay must be localhost or private LAN' };
  return { ok: true, url: u.origin };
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
  if (body.type === 'error') return { type: 'error', id, detail: String(body.message ?? 'error').slice(0, 300), at };
  return null;
}
