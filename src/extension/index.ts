// The product's wiring in the service worker. Listener registration stays synchronous at worker start.
import './panel';
import { addFirstShortcuts } from './first-run';
import { listenForPanels } from './panel-port';
import { RunManager } from './run-manager';
import { listenForSelections } from './selection';
import { upgradeFromOldVersion } from './upgrade';
import { setUninstallPage } from './uninstall';
import { openWhatsNew } from '@src/store/whats-new';
import { WHATS_NEW, releaseOf } from '@src/ui/whats-new';
import { CONNECTOR_REQUEST, DATA_REQUEST, SYNC_REQUEST, RELAY_REQUEST, VAULT_REQUEST, WATCH_REQUEST } from '@src/ui/protocol';
import { connectGoogleCalendar, disconnectGoogleCalendar } from './google-calendar';
import { calendarConnected, getCalendarClientId } from '@src/store/google-calendar';
import { connectGoogleConnector, disconnectConnector, githubDevicePoll, githubDeviceStart } from './connectors';
import { connectorConnected, getConnectorClientId } from '@src/store/connectors';
import {
  exportBackup, importBackup, syncAuth, syncAuthMethods, syncCreateRecovery, syncDeleteCategory,
  syncDeleteAccount, syncGoogleAuth, syncLogout, syncMagicConsume, syncMagicLink, syncPull, syncPush,
  syncRecoverPassphrase, syncRevokeOthers, syncRevokeSession, syncSessions,
} from './sync-client';
import { getSyncConfig, setSyncConfig } from '@src/store/sync';
import { listenForWatchAlarms, runWatchCheck, syncWatchAlarms } from './watch-runner';
import { syncRelayClient } from './relay-client';
import { lockVault, readVaultRecord, unlockVault, vaultSession } from '@src/store/vault';
import { addLogin, listMaskedLogins, removeLogin, updateLogin } from '@src/store/vault-logins';

export const runManager = new RunManager();
listenForPanels(runManager);
listenForSelections(runManager);
// The watchdog alarm only wakes the worker; starting it is what restores an unfinished run.
// The welcome page and the first shortcut on install. Unattended check builds are installed on every run, so they
// skip both.
chrome.runtime.onInstalled.addListener(details => {
  if (details.reason === 'update') {
    console.info(`[install] updated from ${details.previousVersion}`);
    // A release with highlights shows its card once in the side panel.
    const release = releaseOf(chrome.runtime.getManifest().version);
    if (WHATS_NEW[release] && releaseOf(details.previousVersion ?? '') !== release) {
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
  const m = message as { type?: string; op?: string; clientId?: string; kind?: 'gmail'|'drive'|'github'; deviceCode?: string };
  if (m?.type !== CONNECTOR_REQUEST || sender.id !== chrome.runtime.id) return;
  const done = (async () => {
    let extra: Record<string, unknown> = {};
    if (m.op === 'calendar-connect') await connectGoogleCalendar(m.clientId ?? '');
    else if (m.op === 'calendar-disconnect') await disconnectGoogleCalendar();
    else if (m.op === 'connect' && (m.kind === 'gmail' || m.kind === 'drive')) await connectGoogleConnector(m.kind, m.clientId ?? '');
    else if (m.op === 'disconnect' && m.kind) await disconnectConnector(m.kind);
    else if (m.op === 'github-start') extra = await githubDeviceStart(m.clientId ?? '');
    else if (m.op === 'github-poll') extra = await githubDevicePoll(m.deviceCode ?? '');
    else if (m.op !== 'calendar-status' && m.op !== 'status') throw new Error('unknown connector request');
    const statuses: Record<string, unknown> = {};
    for (const k of ['gmail','drive','github'] as const) statuses[k] = { clientId: await getConnectorClientId(k), connected: await connectorConnected(k) };
    return { ok: true, clientId: await getCalendarClientId(), connected: await calendarConnected(), redirectUri: chrome.identity?.getRedirectURL() ?? '', statuses, ...extra };
  })();
  done.then(r => reply(r), error => reply({ ok: false, error: String(error instanceof Error ? error.message : error) }));
  return true;
});
// E2E sync + encrypted backup (ciphertext only; passphrase stays local).
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const m = message as { type?: string; op?: string; serverUrl?: string; email?: string; password?: string; passphrase?: string; text?: string; category?: never; categories?: never; clientId?: string; code?: string; id?: string; recoveryKey?: string };
  if (m?.type !== SYNC_REQUEST || sender.id !== chrome.runtime.id) return;
  const done = (async () => {
    switch (m.op) {
      case 'status': { const c = await getSyncConfig(); return { ok: true, serverUrl: c.serverUrl, email: c.email, connected: !!c.token, categories: c.categories, versions: c.versions, googleClientId: c.googleClientId }; }
      case 'methods': return { ok: true, methods: await syncAuthMethods(m.serverUrl ?? '') };
      case 'google-login': return { ok: true, email: await syncGoogleAuth(m.serverUrl ?? '', m.clientId ?? '') };
      case 'magic-link': await syncMagicLink(m.serverUrl ?? '', m.email ?? ''); return { ok: true };
      case 'magic-consume': return { ok: true, email: await syncMagicConsume(m.code ?? '') };
      case 'sessions': return { ok: true, sessions: await syncSessions() };
      case 'revoke-session': await syncRevokeSession(m.id ?? ''); return { ok: true };
      case 'revoke-others': return { ok: true, revoked: await syncRevokeOthers() };
      case 'logout': await syncLogout(); return { ok: true };
      case 'delete-account': await syncDeleteAccount(); return { ok: true };
      case 'recovery-create': return { ok: true, recoveryKey: await syncCreateRecovery(m.passphrase ?? '') };
      case 'recovery-restore': return { ok: true, passphrase: await syncRecoverPassphrase(m.recoveryKey ?? '') };
      case 'categories': await setSyncConfig({ categories: m.categories }); return { ok: true };
      case 'register': case 'login': await syncAuth(m.op, m.serverUrl ?? '', m.email ?? '', m.password ?? ''); return { ok: true };
      case 'push': return { ok: true, done: await syncPush(m.passphrase ?? '') };
      case 'pull': return { ok: true, done: await syncPull(m.passphrase ?? '') };
      case 'delete-category': await syncDeleteCategory(m.category as never); return { ok: true };
      case 'export': return { ok: true, text: await exportBackup(m.passphrase ?? '') };
      case 'import': return { ok: true, done: await importBackup(m.text ?? '', m.passphrase ?? '') };
      default: throw new Error('unknown sync request');
    }
  })();
  done.then(r => reply(r), error => reply({ ok: false, error: String(error instanceof Error ? error.message : error) }));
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
  const m = message as { type?: string; op?: string; id?: string };
  if (m?.type !== WATCH_REQUEST || sender.id !== chrome.runtime.id) return;
  const done = m.op === 'check' && m.id ? runWatchCheck(m.id) : syncWatchAlarms();
  done.then(
    () => reply({ ok: true }),
    error => reply({ ok: false, error: String(error) }),
  );
  return true;
});
void runManager.restore().catch(error => console.error('[runs] restore failed', error));
// An update from the previous version: its data is moved on the first start that finds it, whenever that comes.
void upgradeFromOldVersion().catch(error => console.error('[upgrade] move failed', error));
// LumaTrail: no analytics, no survey, no uninstall page. The uninstall URL is explicitly cleared.
setUninstallPage();

// Experimental vault: options page unlocks the worker session (passphrase
// transits only inside this extension, never stored or logged).
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  const m = message as {
    type?: string;
    op?: string;
    passphrase?: string;
    id?: string;
    login?: { origin: string; username: string; password: string; permission?: string };
  };
  if (m?.type !== VAULT_REQUEST || sender.id !== chrome.runtime.id) return;
  const done = (async () => {
    if (m.op === 'unlock') return { ok: true, names: await unlockVault(m.passphrase ?? '') };
    if (m.op === 'lock') {
      lockVault();
      return { ok: true };
    }
    // Login CRUD runs in the worker (its session is the one agent runs use).
    // Passwords transit only inside this extension; replies are masked.
    if (m.op === 'login-list') return { ok: true, logins: listMaskedLogins() };
    if (m.op === 'login-add' && m.login) return { ok: true, login: await addLogin(m.login) };
    if (m.op === 'login-update' && m.id && m.login) return { ok: true, login: await updateLogin(m.id, m.login) };
    if (m.op === 'login-remove' && m.id) {
      await removeLogin(m.id);
      return { ok: true };
    }
    if (m.op === 'status') {
      const record = await readVaultRecord();
      return { ok: true, exists: !!record, unlocked: vaultSession.unlocked, names: record?.entryNames ?? [] };
    }
    throw new Error('unknown vault request');
  })();
  done.then(
    r => reply(r),
    error => reply({ ok: false, error: String(error) }),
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
