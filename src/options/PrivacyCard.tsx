// Settings -> Data -> Privacy. LumaTrail has no analytics: the switches are shown disabled so the
// state is visible, and storage limits are stated plainly. Keys/history live in chrome.storage.local
// and IndexedDB, which are NOT a device-protected vault.
import { DEFAULT_SETTINGS, settingsStorage } from '@src/store/settings';
import { Switch } from '@src/ui/components';
import { useStorage } from '@src/ui/hooks';
import { t } from '@src/ui/i18n';
import { SettingsCard, SettingsRow } from './SettingsCard';

export const PRIVACY_URL = 'https://github.com/akashgoudsidduluri/LumaTrail-new/blob/main/PRIVACY.md';

export function PrivacyCard() {
  const settings = useStorage(settingsStorage, DEFAULT_SETTINGS);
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
      <a className="self-start text-sm text-nb-accent underline" href={PRIVACY_URL} target="_blank" rel="noreferrer">
        {t('privacy.policy')}
      </a>
    </SettingsCard>
  );
}
