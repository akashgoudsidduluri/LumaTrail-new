// Settings -> Data -> Relay (Stage 6): phone chat via local desktop relay.
// Off by default. Approvals/consent/sign-in/payment stay panel-only.
import { useEffect, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import { validateRelayUrl } from '@src/lumatrail/relay';
import { readRelaySettings, writeRelaySettings } from '@src/store/relay';
import { RELAY_REQUEST } from '@src/ui/protocol';

export function RelayCard() {
  const [enabled, setEnabled] = useState(false);
  const [url, setUrl] = useState('http://localhost:8799');
  const [token, setToken] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    void readRelaySettings().then(s => {
      setEnabled(s.enabled);
      if (s.url) setUrl(s.url);
      setToken(s.token);
    });
  }, []);
  async function save(nextEnabled: boolean) {
    const v = validateRelayUrl(url);
    if (nextEnabled && !v.ok) return setMsg(v.error);
    if (nextEnabled && !token.trim()) return setMsg('Paste the extension token shown on your phone after pairing.');
    await writeRelaySettings({ enabled: nextEnabled, url: v.ok ? v.url : url, token: token.trim() });
    setEnabled(nextEnabled);
    await chrome.runtime.sendMessage({ type: RELAY_REQUEST }).catch(() => undefined);
    setMsg(
      nextEnabled
        ? 'Relay on. Phone messages run in Ask mode; approvals stay in this panel.'
        : 'Relay off and disconnected.',
    );
  }
  return (
    <SettingsCard
      title="Phone relay (desktop, prototype)"
      description="Run: node tools/relay/server.mjs on this computer. Pair your phone on the same Wi-Fi, paste the extension token here. Local/LAN only, no cloud. Remote can send/stop only — approvals, consent, sign-in and payment stay in the panel."
      className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-sm">
        Relay URL
        <input className="rounded border px-2 py-1" value={url} onChange={e => setUrl(e.target.value)} />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Extension token
        <input
          className="rounded border px-2 py-1"
          type="password"
          value={token}
          onChange={e => setToken(e.target.value)}
        />
      </label>
      <div className="flex gap-2">
        <Button onClick={() => void save(true)}>Save & enable</Button>
        <Button variant="ghost" onClick={() => void save(false)}>
          Disable / disconnect
        </Button>
      </div>
      <span className="text-sm">{enabled ? 'Enabled' : 'Disabled'}</span>
      {msg ? <Notice tone="ok">{msg}</Notice> : null}
    </SettingsCard>
  );
}
