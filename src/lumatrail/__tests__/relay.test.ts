import { describe, expect, it } from 'vitest';
import {
  createPushHook,
  pairingExpired,
  pushStatus,
  relayAuditLine,
  normalizeRelayConsentOrigin,
  relayConsentAllows,
  relayEventFromPanel,
  validateRelayCommand,
  validateRelayUrl,
} from '../relay';

describe('relay policy', () => {
  it('accepts chat and stop, bounds text', () => {
    expect(validateRelayCommand({ type: 'chat', id: 'a1', text: 'hi' }).ok).toBe(true);
    expect(validateRelayCommand({ type: 'stop', id: 'a1' }).ok).toBe(true);
    expect(validateRelayCommand({ type: 'chat', id: 'a1', text: 'x'.repeat(4001) }).ok).toBe(false);
    expect(validateRelayCommand({ type: 'chat', id: 'a1', text: '  ' }).ok).toBe(false);
  });
  it('remote approvals have no representation', () => {
    for (const type of ['approve', 'answer', 'consent', 'submit', 'pay', 'sign-in', 'otp'])
      expect(validateRelayCommand({ type, id: 'a1', text: 'yes' }).ok).toBe(false);
  });
  it('relay URL localhost/LAN only', () => {
    expect(validateRelayUrl('http://localhost:8799').ok).toBe(true);
    expect(validateRelayUrl('http://192.168.1.5:8799').ok).toBe(true);
    expect(validateRelayUrl('https://relay.example.com').ok).toBe(false);
    expect(validateRelayUrl('http://8.8.8.8:8799').ok).toBe(false);
  });
  it('pairing expiry and redacted audit', () => {
    expect(pairingExpired(0, 11 * 60_000)).toBe(true);
    const line = relayAuditLine('chat', 'a1', 'mail me at akash@example.com Bearer abcdefgh123');
    expect(line).not.toContain('akash@example.com');
    expect(line).not.toContain('abcdefgh123');
  });
  it('panel prompts become needs-panel, never remote-approvable', () => {
    const ev = relayEventFromPanel('a1', { type: 'prompt' });
    expect(ev?.type).toBe('needs-panel');
    const res = relayEventFromPanel('a1', { type: 'message_end', entry: { kind: 'assistant', text: 'done' } });
    expect(res).toMatchObject({ type: 'result', text: 'done' });
  });

  it('cloud relay: https/wss only, explicit consent for exact origin', () => {
    expect(validateRelayUrl('http://relay.example.com').ok).toBe(false);
    expect(validateRelayUrl('ws://relay.example.com').ok).toBe(false);
    expect(validateRelayUrl('https://relay.example.com').ok).toBe(false);
    expect(validateRelayUrl('https://relay.example.com', { cloudConsentOrigin: 'https://other.example.com' }).ok).toBe(
      false,
    );
    const cloud = validateRelayUrl('wss://relay.example.com', { cloudConsentOrigin: 'https://relay.example.com' });
    expect(cloud.ok).toBe(true);
    if (cloud.ok) {
      expect(cloud.scope).toBe('cloud');
      expect(cloud.tls).toBe(true);
      expect(cloud.url).toBe('https://relay.example.com');
      expect(cloud.consentScope).toContain('panel');
    }
  });
  it('LAN http allowed but labelled plain HTTP; LAN https labelled TLS', () => {
    const lan = validateRelayUrl('http://192.168.1.5:8799');
    expect(lan.ok && lan.scope === 'lan' && !lan.tls && lan.label.includes('plain HTTP')).toBe(true);
    const lanTls = validateRelayUrl('https://192.168.1.5:8799');
    expect(lanTls.ok && lanTls.tls && lanTls.label.includes('TLS')).toBe(true);
    expect(validateRelayUrl('http://user:pass@192.168.1.5:8799').ok).toBe(false);
  });
  it('push is honestly disabled until VAPID configured, never fakes delivery', async () => {
    expect(pushStatus(undefined).enabled).toBe(false);
    expect(pushStatus({ vapidPublicKey: 'a' }).enabled).toBe(false);
    expect(pushStatus({ vapidPublicKey: 'a', vapidPrivateKey: 'b', subject: 'mailto:x@example.com' }).enabled).toBe(
      true,
    );
    const hook = createPushHook(undefined);
    const res = await hook.notify({ type: 'result', id: 'a1', text: 'done', at: 0 });
    expect(res.delivered).toBe(false);
    expect(res.reason).toContain('disabled');
  });
  it('cloud consent is bound to the exact ticked origin (.21)', () => {
    expect(normalizeRelayConsentOrigin('wss://relay.example.com/path')).toBe('https://relay.example.com');
    expect(normalizeRelayConsentOrigin('https://relay.example.com:8443')).toBe('https://relay.example.com:8443');
    expect(normalizeRelayConsentOrigin('not a url')).toBe('');
    // Ticked for A, URL edited to B -> denied until re-ticked for B.
    expect(relayConsentAllows('https://a.example.com', 'https://a.example.com', true)).toBe(true);
    expect(relayConsentAllows('https://b.example.com', 'https://a.example.com', true)).toBe(false);
    // Unticked / cleared (disable) -> denied even for the same origin.
    expect(relayConsentAllows('https://a.example.com', 'https://a.example.com', false)).toBe(false);
    expect(relayConsentAllows('https://a.example.com', '', true)).toBe(false);
    expect(relayConsentAllows('', '', true)).toBe(false);
  });
});
