// Settings -> Data -> Relay: phone chat via LAN or cloud desktop relay.
// Off by default. LAN http is labelled plain-HTTP; a cloud relay needs
// https/wss AND explicit consent for that exact origin, with the scope
// shown before enabling. Approvals/consent/sign-in/payment stay
// panel-only in every mode. Push notifications are disabled until VAPID
// keys are configured on the relay (no fake enabled state).
import { useEffect, useMemo, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import { pushStatus, validateRelayUrl } from '@src/lumatrail/relay';
import { readRelaySettings, writeRelaySettings } from '@src/store/relay';
import { RELAY_REQUEST } from '@src/ui/protocol';

export function RelayCard() {
  const [enabled, setEnabled] = useState(false);
  const [url, setUrl] = useState('http://localhost:8799');
  const [token, setToken] = useState('');
  const [cloudConsent, setCloudConsent] = useState(false);
  const [consentOrigin, setConsentOrigin] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    void readRelaySettings().then(s => {
      setEnabled(s.enabled);
      if (s.url) setUrl(s.url);
      setToken(s.token);
      setConsentOrigin(s.cloudConsentOrigin);
      setCloudConsent(!!s.cloudConsentOrigin);
    });
  }, []);
  // Probe validation: first as LAN, then as cloud with a placeholder
  // consent to learn the scope/label the user would be consenting to.
  const probe = useMemo(() => {
    const lan = validateRelayUrl(url);
    if (lan.ok) return lan;
    try {
      const u = new URL(url.trim());
      const origin = `${u.protocol === 'wss:' ? 'https' : u.protocol}//${u.host}`;
      return validateRelayUrl(url, { cloudConsentOrigin: origin });
    } catch {
      return lan;
    }
  }, [url]);
  const isCloud = probe.ok && probe.scope === 'cloud';
  async function save(nextEnabled: boolean) {
    if (nextEnabled && isCloud && !cloudConsent)
      return setMsg('Tick the cloud-relay consent for this exact origin first.');
    const v = validateRelayUrl(url, {
      cloudConsentOrigin: isCloud && cloudConsent && probe.ok ? probe.url : consentOrigin || undefined,
    });
    if (nextEnabled && !v.ok) return setMsg(v.error);
    if (nextEnabled && !token.trim()) return setMsg('Paste the extension token shown on your phone after pairing.');
    await writeRelaySettings({
      enabled: nextEnabled,
      url: v.ok ? v.url : url,
      token: token.trim(),
      cloudConsentOrigin: nextEnabled && v.ok && v.scope === 'cloud' ? v.url : '',
      cloudConsentAt: nextEnabled && v.ok && v.scope === 'cloud' ? Date.now() : 0,
    });
    setEnabled(nextEnabled);
    setConsentOrigin(nextEnabled && v.ok && v.scope === 'cloud' ? v.url : '');
    await chrome.runtime.sendMessage({ type: RELAY_REQUEST }).catch(() => undefined);
    setMsg(
      nextEnabled
        ? 'Relay on. Phone messages run in Ask mode; approvals stay in this panel.'
        : 'Relay off and disconnected. Cloud consent cleared.',
    );
  }
  return (
    <SettingsCard
      title="Phone relay (LAN or cloud)"
      description="Run: node tools/relay/server.mjs on your computer (LAN), or deploy it with TLS for cloud use — see docs/RELAY.md. Pair your phone, paste the extension token here. Remote can send/stop only — approvals, consent, sign-in and payment stay in the panel."
      className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-sm">
        Relay URL (LAN http/https, or cloud https/wss)
        <input className="rounded border px-2 py-1" value={url} onChange={e => setUrl(e.target.value)} />
      </label>
      {probe.ok ? (
        <span className="text-sm">
          {probe.label}
          {probe.scope === 'lan' && !probe.tls ? ' — anyone on this Wi-Fi could see relay traffic.' : ''}
        </span>
      ) : (
        <span className="text-sm">{probe.error}</span>
      )}
      {isCloud && probe.ok ? (
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={cloudConsent} onChange={e => setCloudConsent(e.target.checked)} />
          <span>I consent to this cloud relay. {probe.consentScope}</span>
        </label>
      ) : null}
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
      <span className="text-sm">Push notifications: {pushStatus(undefined).reason}.</span>
      {msg ? <Notice tone="ok">{msg}</Notice> : null}
    </SettingsCard>
  );
}
