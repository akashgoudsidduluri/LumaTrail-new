import { describe, expect, it } from 'vitest';
import { pairingExpired, relayAuditLine, relayEventFromPanel, validateRelayCommand, validateRelayUrl } from '../relay';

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
});
