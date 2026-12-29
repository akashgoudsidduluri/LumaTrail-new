// The product's wiring in the service worker. Listener registration stays synchronous at worker start.
import { notifySignIn } from './notify';
import './panel';
import { addFirstShortcuts } from './first-run';
import { listenForPanels } from './panel-port';
import { RunManager } from './run-manager';
import { listenForSelections } from './selection';
import { upgradeFromOldVersion } from './upgrade';
import { setUninstallPage } from './uninstall';
import { openWhatsNew } from '@src/store/whats-new';
import { WHATS_NEW, whatsNewRelease } from '@src/ui/whats-new';
import {
  CONNECTOR_REQUEST,
  DATA_REQUEST,
  SYNC_REQUEST,
  RELAY_REQUEST,
  MEMORY_REQUEST,
  VAULT_REQUEST,
  WATCH_REQUEST,
} from '@src/ui/protocol';
import { connectGoogleCalendar, disconnectGoogleCalendar } from './google-calendar';
import { calendarConnected, getCalendarClientId } from '@src/store/google-calendar';
import { connectGoogleConnector, disconnectConnector, githubDevicePoll, githubDeviceStart } from './connectors';
import { connectorConnected, getConnectorClientId } from '@src/store/connectors';
import {
  exportBackup,
  importBackup,
  previewBackup,
  syncAccountStatus,
  syncChangePassword,
  syncForgotPassword,
  syncQuarantineRestore,
  syncAuth,
  syncAuthMethods,
  syncCreateRecovery,
  syncDeleteCategory,
  syncDeleteAccount,
  syncGoogleAuth,
  syncLogout,
  syncMagicConsume,
  syncMagicLink,
  syncPull,
  syncPush,
  syncRecoverPassphrase,
  syncRevokeOthers,
  syncRevokeSession,
  syncIdentityStatus,
  syncSaveGoogleSetup,
  syncSessions,
  syncSetCategories,
} from './sync-client';
import { getSyncConfig } from '@src/store/sync';
import { handleWatchRequest, listenForWatchAlarms } from './watch-runner';
import type { WatchRequestMessage } from './watch-runner';
import { stopRelayClient, syncRelayClient } from './relay-client';
import { lockVault } from '@src/store/vault';
import { rememberedConsentStore } from './consent-store';
import { siteRulesStorage } from '@src/store/settings';
import { handleVaultRequest } from './vault-request';
import { handleMemoryRequest } from './memory-request';
import type { MemoryRequestMessage } from './memory-request';
import type { VaultRequestMessage } from './vault-request';
import { currentWipeEpoch } from '@src/store/generation';
import { principalSwitch } from '@src/store/principal';

export const runManager = new RunManager();
// Principal switch stops active runs (.30.2 eval): work started under
// one account/local space never continues under another.
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  const change = changes['lt.sync.v1'];
  // Local principal rotation (.30.9) is a switch too: a new local id
  // replacing an old one clears the same device-global grants.
  const localChange = changes['lt.localPrincipal.v1'];
  const localRotation =
    !!localChange &&
    typeof localChange.oldValue === 'string' &&
    typeof localChange.newValue === 'string' &&
    localChange.oldValue !== localChange.newValue;
  if (localRotation || (change && principalSwitch(change.oldValue, change.newValue))) {
    runManager.stopAllForIdentityChange();
    // Device-global grants do not survive a principal switch
    // (.30.8 P0-16): vault locks, relay active command clears,
    // remembered consent and site-allow rules are revoked. Blocked
    // sites (a safety list) and provider/connector configuration
    // remain device-global — see the .30.8 report.
    lockVault();
    stopRelayClient();
    void rememberedConsentStore()
      .revokeAll()
      .catch(() => undefined);
    void siteRulesStorage
      .set(rules => Object.fromEntries(Object.entries(rules).filter(([, e]) => e.rule !== 'allow')))
      .catch(() => undefined);
  }
});
listenForPanels(runManager);
listenForSelections(runManager);
// The watchdog alarm only wakes the worker; starting it is what restores an unfinished run.
// The welcome page and the first shortcut on install. Unattended check builds are installed on every run, so they
// skip both.
chrome.runtime.onInstalled.addListener(details => {
  if (details.reason === 'update') {
    console.info(`[install] updated from ${details.previousVersion}`);
    // A release with highlights shows its card once in the side panel.
    const release = whatsNewRelease(chrome.runtime.getManifest().version);
    if (WHATS_NEW[release] && whatsNewRelease(details.previousVersion ?? '') !== release) {
      void openWhatsNew(release).catch(error => console.error('[install] what is new failed', error));
    }
  }
  if (details.reason !== 'install' || import.meta.env.WXT_AUTORUN_URL) return;
  void addFirstShortcuts().catch(error => console.error('[install] first shortcut failed', error));
  void chrome.tabs.create({ url: chrome.runtime.getURL('/welcome.html') });
});
// Connectors: Google Calendar connect/disconnect/status in the worker
// (identity flow + vault tokens); options page only sends the client ID.
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const m = message as {
    type?: string;
    op?: string;
    clientId?: string;
    kind?: 'gmail' | 'drive' | 'github';
    deviceCode?: string;
  };
  if (m?.type !== CONNECTOR_REQUEST || sender.id !== chrome.runtime.id) return;
  const done = (async () => {
    let extra: Record<string, unknown> = {};
    if (m.op === 'calendar-connect') await connectGoogleCalendar(m.clientId ?? '');
    else if (m.op === 'calendar-disconnect') extra = { ...(await disconnectGoogleCalendar()) };
    else if (m.op === 'connect' && (m.kind === 'gmail' || m.kind === 'drive'))
      await connectGoogleConnector(m.kind, m.clientId ?? '');
    else if (m.op === 'disconnect' && m.kind) extra = { ...(await disconnectConnector(m.kind)) };
    else if (m.op === 'github-start') extra = await githubDeviceStart(m.clientId ?? '');
    else if (m.op === 'github-poll') extra = await githubDevicePoll(m.deviceCode ?? '');
    else if (m.op !== 'calendar-status' && m.op !== 'status') throw new Error('unknown connector request');
    const statuses: Record<string, unknown> = {};
    for (const k of ['gmail', 'drive', 'github'] as const)
      statuses[k] = { clientId: await getConnectorClientId(k), connected: await connectorConnected(k) };
    return {
      ok: true,
      clientId: await getCalendarClientId(),
      connected: await calendarConnected(),
      redirectUri: chrome.identity?.getRedirectURL() ?? '',
      statuses,
      ...extra,
    };
  })();
  done.then(
    r => reply(r),
    error => reply({ ok: false, error: String(error instanceof Error ? error.message : error) }),
  );
  return true;
});
// E2E sync + encrypted backup (ciphertext only; passphrase stays local).
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const m = message as {
    type?: string;
    op?: string;
    serverUrl?: string;
    email?: string;
    password?: string;
    passphrase?: string;
    text?: string;
    category?: never;
    categories?: never;
    clientId?: string;
    code?: string;
    id?: string;
    recoveryKey?: string;
    confirmPurge?: boolean;
    revision?: string;
  };
  if (m?.type !== SYNC_REQUEST || sender.id !== chrome.runtime.id) return;
  const done = (async () => {
    switch (m.op) {
      case 'status': {
        const c = await getSyncConfig();
        const identity = await syncIdentityStatus();
        return {
          ok: true,
          serverUrl: c.serverUrl,
          email: c.email,
          // Read-only authenticated identity + its revision (.27 P0):
          // views display these, never the editable fields, and send
          // the revision back with every account operation.
          authenticatedEmail: identity.authenticatedEmail,
          authenticatedServerUrl: identity.authenticatedServerUrl,
          revision: identity.revision,
          connected: identity.connected,
          categories: c.categories,
          versions: c.versions,
          googleClientId: c.googleClientId,
          redirectUri: chrome.identity?.getRedirectURL() ?? '',
        };
      }
      case 'methods':
        return { ok: true, methods: await syncAuthMethods(m.serverUrl ?? '') };
      case 'save-google-setup':
        await syncSaveGoogleSetup(m.serverUrl ?? '', m.clientId ?? '', m.revision ?? '');
        return { ok: true };
      case 'google-login': {
        const epoch = currentWipeEpoch();
        try {
          const email = await syncGoogleAuth(m.serverUrl ?? '', m.clientId ?? '', {
            password: m.password || undefined,
            confirmPurge: m.confirmPurge === true,
          });
          await notifySignIn('linked', 'Google sign-in completed for sync. Your synced data was kept.', epoch).catch(
            () => undefined,
          );
          return { ok: true, email };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/password|link|claim|quarantine/i.test(message))
            await notifySignIn(
              'action-needed',
              'Google sign-in needs your account password to link safely, or an explicit claim. Nothing was deleted. Open Settings → Data → Sync.',
              epoch,
            ).catch(() => undefined);
          throw error;
        }
      }
      case 'magic-link':
        await syncMagicLink(m.serverUrl ?? '', m.email ?? '');
        return { ok: true };
      case 'magic-consume': {
        const epoch = currentWipeEpoch();
        try {
          const email = await syncMagicConsume(m.code ?? '', {
            password: m.password || undefined,
            confirmPurge: m.confirmPurge === true,
          });
          await notifySignIn(
            'linked',
            'Magic-link sign-in completed for sync. Your synced data was kept.',
            epoch,
          ).catch(() => undefined);
          return { ok: true, email };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/password|link|claim|quarantine/i.test(message))
            await notifySignIn(
              'action-needed',
              'Magic-link sign-in needs your account password to link safely, or an explicit claim. Nothing was deleted. Open Settings → Data → Sync.',
              epoch,
            ).catch(() => undefined);
          throw error;
        }
      }
      case 'sessions':
        return { ok: true, sessions: await syncSessions(m.revision ?? '') };
      case 'revoke-session':
        await syncRevokeSession(m.id ?? '', m.revision ?? '');
        return { ok: true };
      case 'revoke-others':
        return { ok: true, revoked: await syncRevokeOthers(m.revision ?? '') };
      case 'logout':
        await syncLogout(m.revision ?? '');
        return { ok: true, connected: false };
      case 'delete-account':
        await syncDeleteAccount(m.revision ?? '');
        return { ok: true, connected: false };
      case 'recovery-create':
        return { ok: true, recoveryKey: await syncCreateRecovery(m.passphrase ?? '', m.revision ?? '') };
      case 'recovery-restore':
        return { ok: true, passphrase: await syncRecoverPassphrase(m.recoveryKey ?? '', m.revision ?? '') };
      case 'categories':
        await syncSetCategories(m.categories as never, m.revision ?? '');
        return { ok: true };
      case 'register':
      case 'login':
        await syncAuth(m.op, m.serverUrl ?? '', m.email ?? '', m.password ?? '');
        return { ok: true, email: m.email ?? '', connected: true };
      case 'push':
        return { ok: true, done: await syncPush(m.passphrase ?? '', m.revision ?? '') };
      case 'pull':
        return { ok: true, done: await syncPull(m.passphrase ?? '', m.revision ?? '') };
      case 'delete-category':
        await syncDeleteCategory(m.category as never, m.revision ?? '');
        return { ok: true };
      case 'export':
        return { ok: true, ...(await exportBackup(m.passphrase ?? '')) };
      case 'import':
        return { ok: true, done: await importBackup(m.text ?? '', m.passphrase ?? '') };
      case 'import-preview':
        return { ok: true, done: await previewBackup(m.text ?? '', m.passphrase ?? '') };
      case 'account-status':
        return { ok: true, account: await syncAccountStatus(m.revision ?? '') };
      case 'quarantine-restore':
        return { ok: true, restored: await syncQuarantineRestore(m.password ?? '', m.revision ?? '') };
      case 'forgot-password':
        await syncForgotPassword(m.serverUrl ?? '', m.email ?? '');
        return { ok: true };
      case 'change-password':
        return { ok: true, revoked: await syncChangePassword(m.password ?? '', m.revision ?? '') };
      default:
        throw new Error('unknown sync request');
    }
  })();
  done.then(
    r => reply(r),
    error => reply({ ok: false, error: String(error instanceof Error ? error.message : error) }),
  );
  return true;
});
// Settings → Data → Delete everything goes through the RunManager, which stops running tasks first.
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const m = message as { type?: string; op?: 'delete-all' };
  if (m?.type !== DATA_REQUEST || sender.id !== chrome.runtime.id) return;
  const done = m.op === 'delete-all' ? runManager.deleteAll() : Promise.reject(new Error('unknown request'));
  done.then(
    () => reply({ ok: true }),
    error => reply({ ok: false, error: String(error) }),
  );
  return true;
});
chrome.alarms?.onAlarm.addListener(() => undefined);
listenForWatchAlarms();
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const m = message as { type?: string } & WatchRequestMessage;
  if (m?.type !== WATCH_REQUEST || sender.id !== chrome.runtime.id) return;
  // All Settings watch mutations route through the runner's serialized queue.
  handleWatchRequest(m).then(
    result => reply(result),
    error => reply({ ok: false, error: String(error) }),
  );
  return true;
});
void runManager.restore().catch(error => console.error('[runs] restore failed', error));
// An update from the previous version: its data is moved on the first start that finds it, whenever that comes.
void upgradeFromOldVersion().catch(error => console.error('[upgrade] move failed', error));
// LumaTrail: no analytics, no survey, no uninstall page. The uninstall URL is explicitly cleared.
setUninstallPage();

// Experimental vault: the worker is the sole owner/writer of the
// unlocked session (.25 A). Options pages send generation-bound
// requests; stale editors are rejected, never persisted.
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const m = message as { type?: string } & VaultRequestMessage;
  if (m?.type !== VAULT_REQUEST || sender.id !== chrome.runtime.id) return;
  handleVaultRequest(m).then(
    r => reply(r),
    error => reply({ ok: false, error: String(error instanceof Error ? error.message : error) }),
  );
  return true;
});

// Desktop relay (Stage 6): outbound long-poll to user's local relay only.
syncRelayClient(runManager);
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const m = message as { type?: string };
  if (m?.type !== RELAY_REQUEST || sender.id !== chrome.runtime.id) return;
  syncRelayClient(runManager);
  reply({ ok: true });
  return true;
});

// Long-term memory facts: worker is sole writer/exporter (.28 A1).
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const m = message as { type?: string } & MemoryRequestMessage;
  if (m?.type !== MEMORY_REQUEST || sender.id !== chrome.runtime.id) return;
  handleMemoryRequest(m).then(
    r => reply(r),
    error => reply({ ok: false, error: String(error instanceof Error ? error.message : error) }),
  );
  return true;
});
