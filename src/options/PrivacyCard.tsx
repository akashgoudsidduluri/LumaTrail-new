// Settings -> Data -> Privacy. LumaTrail has no analytics: the switches are shown disabled so the
// state is visible, and storage limits are stated plainly. Keys/history live in chrome.storage.local
// and IndexedDB, which are NOT a device-protected vault.
import { DEFAULT_SETTINGS, settingsStorage } from '@src/store/settings';
import { rememberedConsentStorage } from '@src/store/consent';
import { validateRememberedGrant } from '@src/lumatrail/provider-consent';
import type { ProviderGrant } from '@src/lumatrail/provider-consent';
import { Switch } from '@src/ui/components';
import { useStorage } from '@src/ui/hooks';
import { t } from '@src/ui/i18n';
import { SettingsCard, SettingsRow } from './SettingsCard';

export const PRIVACY_URL = 'https://github.com/akashgoudsidduluri/LumaTrail-new/blob/main/PRIVACY.md';

export function PrivacyCard() {
  const settings = useStorage(settingsStorage, DEFAULT_SETTINGS);
  const rawGrants = useStorage(rememberedConsentStorage, []);
  const grants = rawGrants
    .map(g => validateRememberedGrant(g))
    .filter((g): g is ProviderGrant => g !== null);
  const revokeGrant = (grant: ProviderGrant) =>
    void rememberedConsentStorage.set(list =>
      list.filter(raw => {
        const g = validateRememberedGrant(raw);
        return !(
          g &&
          g.providerId === grant.providerId &&
          g.model === grant.model &&
          g.endpoint === grant.endpoint
        );
      }),
    );
  return (
    <SettingsCard title={t('privacy.title')} className="flex flex-col gap-6">
      <p className="text-sm text-nb-muted">
        LumaTrail sends no analytics, no usage counts and no uninstall survey — in any build. Page content and messages
        go only to the model provider you choose, whose origin is shown before a run. API keys and history are stored in
        this browser profile (chrome.storage.local / IndexedDB); that storage is not a device-protected vault, so use a
        dedicated clean profile and avoid real keys in development builds.
      </p>
      <SettingsRow label={t('privacy.ping')} description={t('privacy.pingHint')}>
        <Switch disabled aria-label={t('privacy.ping')} checked={false} onChange={() => undefined} />
      </SettingsRow>
      <SettingsRow label={t('privacy.stats')} description={t('privacy.statsHint')}>
        <Switch disabled aria-label={t('privacy.stats')} checked={false} onChange={() => undefined} />
      </SettingsRow>
      <SettingsRow
        label="Screenshots to remote models"
        description="Off by default. Screenshots go to a model only on localhost, or when you turn this on for a remote provider.">
        <Switch
          aria-label="Screenshots to remote models"
          checked={settings.allowRemoteScreenshots}
          onChange={on => void settingsStorage.set(s => ({ ...s, allowRemoteScreenshots: on }))}
        />
      </SettingsRow>
      <div className="flex flex-col gap-2">
        <p className="text-sm font-medium">Remembered model approvals</p>
        {grants.length ? (
          grants.map(grant => (
            <div
              key={`${grant.providerId}-${grant.model}-${grant.endpoint}`}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="min-w-0 flex-1">
                {grant.model} → {grant.origin}
                <span className="text-nb-muted">
                  {' '}
                  · remembered until revoked or changed · categories:{' '}
                  {grant.dataClasses.join(', ')}
                  {grant.screenshotsAllowed ? ', screenshots' : ''}
                </span>
              </span>
              <button
                type="button"
                className="rounded-md border border-nb-border px-2 py-1 text-sm hover:bg-nb-surface"
                onClick={() => revokeGrant(grant)}>
                Revoke
              </button>
            </div>
          ))
        ) : (
          <p className="text-sm text-nb-muted">
            None. “Allow” on a consent card remembers that exact provider, model, destination and checked boxes
            here; matching runs then do not ask again until you revoke it or something in that scope changes.
          </p>
        )}
      </div>
      <a className="self-start text-sm text-nb-accent underline" href={PRIVACY_URL} target="_blank" rel="noreferrer">
        {t('privacy.policy')}
      </a>
    </SettingsCard>
  );
}
