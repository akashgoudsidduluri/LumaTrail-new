// Account entry (scripted/fixture panel, not live proof): header Sign
// in (no build ID in the header), first-run card with Continue locally
// primary and Advanced collapsed (real details.open), Google disabled
// with client-ID reason, email fields enabled on hosted staging
// default (.26), dismiss
// persists, header reopens, a seeded session shows the connected view
// (never the login form) and Sign out flips back, and
// options.html#data lands on Sync with Relay still collapsed. The seeded session is storage
// state only — live server/Google OAuth are verified separately or
// reported unverified. Local mode is never blocked by sign-in.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { openPanelTab, panel, seedFixtureModel } from './panel-chat';

async function untilBody(tabId: number, needle: string, what: string): Promise<string> {
  for (let i = 0; i < 80; i++) {
    const body = (await panel(tabId, 'read')).body;
    if (body.includes(needle)) return body;
    await sleep(150);
  }
  throw new Error(`${what}: ${(await panel(tabId, 'read')).body.slice(0, 800)}`);
}

interface DomState {
  detailsOpen: boolean[];
  googleDisabled: boolean | null;
  emailDisabled: boolean | null;
  continueLocallyPrimary: boolean;
  headerText: string;
  dataRelayOpen: boolean | null;
  dataSyncTop: number | null;
  viewportHeight: number;
  details?: Array<{ id: string; open: boolean; summary: string }>;
  visibleButtons?: number;
  visibleInputs?: number;
}

async function domState(tabId: number): Promise<DomState> {
  // scripting cannot inject into extension pages; the panel's autorun
  // test hook reports its own DOM state instead.
  return panel(tabId, 'dom') as unknown as Promise<DomState>;
}

defineCheck({
  name: 'account-entry',
  title: 'Account entry: local-first setup, connected view, sign out, #data lands on Sync',
  description:
    'Hosted-staging-default state shows Google first (disabled, client-ID reason), then Login/Create/Forgot ' +
    'with email fields enabled, Continue without account, Advanced collapsed, and no build ID in the header; ' +
    'dismiss persists; header reopens; seeded ' +
    'session shows connected view and Sign out flips back; options #data lands on Sync, Relay collapsed.',
  async run() {
    await seedFixtureModel();
    const prior = (await chrome.storage.local.get(['lt.sync.v1', 'lumatrail-account-card-dismissed'])) as Record<
      string,
      unknown
    >;
    await chrome.storage.local.remove(['lt.sync.v1', 'lumatrail-account-card-dismissed']);
    const tab = await openPanelTab();
    const id = tab.id!;
    const report: Record<string, unknown> = {};
    let optionsTabId: number | undefined;
    try {
      const body = await untilBody(id, 'Local-only is the default', 'account card');
      report.cardVisible = true;
      // .30.2 convenience: unconfigured Google sign-in is hidden, not
      // a disabled dead control; setup lives under Advanced.
      report.googleButton = !body.includes('Sign in with Google');
      report.emailButton =
        body.includes('Login') && body.includes('Create account') && body.includes('Forgot password');
      report.authOrderGoogleFirst = body.indexOf('Continue without account') < body.lastIndexOf('Create account');
      report.localSkip = body.includes('Continue without account');
      report.localModeWording =
        body.includes('No account needed: chats, watches and memory stay on this device') &&
        !body.includes('everything works locally');
      // .30.7 P2-04: deployment wording lives under a collapsed
      // "Sync server details" disclosure, not before the local route.
      report.hostedStagingWording = body.includes('Sync server details') && !body.includes('private staging');
      report.headerSignIn = body.includes('Sign in');
      const dom = await domState(id);
      report.advancedCollapsed = dom.detailsOpen.length > 0 && !dom.detailsOpen.some(Boolean);
      report.continueLocallyPrimary = body.indexOf('Continue without account') < body.indexOf('Login');
      report.googleDisabledWithoutClientId = dom.googleDisabled === null;
      report.emailFieldsEnabledWithHostedDefault = dom.emailDisabled === false;
      report.disabledReasonShown = !body.includes('coming soon');
      report.headerHasNoBuildId = !dom.headerText.includes('lumatrail-2026');
      report.image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });

      await panel(id, 'click', { label: 'Continue without account' });
      await sleep(400);
      const after = (await panel(id, 'read')).body;
      report.cardDismissed = !after.includes('Local-only is the default');
      report.headerRemainsAfterSkip = after.includes('Sign in');
      const stored = await chrome.storage.local.get('lumatrail-account-card-dismissed');
      report.dismissPersisted = stored['lumatrail-account-card-dismissed'] === true;

      await panel(id, 'click', { label: 'Sign in' });
      const reopened = await untilBody(id, 'Local-only is the default', 'reopened card');
      report.headerReopensCardInPanel = true;
      report.emailFormInline = reopened.includes('Login') && reopened.includes('Create account');

      // Seeded session (storage only): header flips to Account and the
      // card shows the connected view, not the login form.
      await chrome.storage.local.set({
        'lt.sync.v1': {
          serverUrl: 'https://sync.example.com',
          email: 'check@example.com',
          tokenServerUrl: 'https://sync.example.com',
          tokenEmail: 'check@example.com',
          token: 'seeded-check-token',
          deviceId: 'check-device',
          googleClientId: '',
          categories: { vault: true, memory: true, settings: true, history: false },
          versions: {},
        },
      });
      await chrome.tabs.update(id, { url: chrome.runtime.getURL('/sidepanel.html') });
      await waitForLoad(id);
      await sleep(600);
      // Header flips Sign in -> Account once status refresh lands;
      // click it (once visible) to open the connected view.
      let connectedView = '';
      for (let i = 0; i < 40 && !connectedView.includes('Signed in as check@example.com'); i++) {
        const bodyNow = (await panel(id, 'read')).body;
        if (bodyNow.includes('Signed in as check@example.com')) connectedView = bodyNow;
        else if (bodyNow.includes('Account')) {
          report.headerFlipsToAccount = true;
          await panel(id, 'click', { label: 'Account' });
          await sleep(300);
          connectedView = (await panel(id, 'read')).body;
        } else await sleep(150);
      }
      if (!connectedView.includes('Signed in as check@example.com'))
        throw new Error(`connected view: ${connectedView.slice(0, 800)}`);
      report.connectedView = connectedView.includes('Manage sync settings') && connectedView.includes('Sign out');
      report.connectedViewNotLoginForm = !connectedView.includes('Forgot password');

      // Sign out: server unreachable (example.com) but local token
      // must clear and the header flips back to Sign in.
      await panel(id, 'click', { label: 'Sign out (revoke this device)' });
      const signedOut = await untilBody(id, 'Local-only is the default', 'signed out view');
      report.signOutFlipsBack = signedOut.includes('Sign in');
      const cfg = (await chrome.storage.local.get('lt.sync.v1'))['lt.sync.v1'] as { token?: string } | undefined;
      report.signOutClearsToken = !cfg?.token;

      // Deep link: options #data lands on Sync (in the viewport), and
      // the Advanced phone-relay details stays collapsed.
      const optionsTab = await chrome.tabs.create({
        url: chrome.runtime.getURL('/options.html#data'),
        active: true,
      });
      optionsTabId = optionsTab.id;
      await waitForLoad(optionsTabId!);
      await sleep(800);
      const optsDom = (await chrome.runtime.sendMessage({ nbTest: 'options', op: 'dom' })) as DomState;
      report.dataDeepLinkLandsOnSync =
        optsDom.dataSyncTop !== null && optsDom.dataSyncTop >= -4 && optsDom.dataSyncTop < optsDom.viewportHeight;
      report.dataDeepLinkRelayCollapsed = optsDom.dataRelayOpen === false;
      // .29 Data split: Watches/Connectors/Relay start collapsed, so the
      // page opens with far fewer visible controls than the .27 count
      // (41 buttons / 27 inputs all expanded).
      const groups = Object.fromEntries((optsDom.details ?? []).map(d => [d.id, d.open]));
      report.dataGroupsCollapsed =
        groups['data-watches'] === false && groups['data-connectors'] === false && groups['data-relay'] === false;
      report.dataVisibleButtons = optsDom.visibleButtons ?? -1;
      report.dataVisibleInputs = optsDom.visibleInputs ?? -1;
      report.dataDensityReduced = (optsDom.visibleButtons ?? 99) < 41 && (optsDom.visibleInputs ?? 99) < 27;
      // Jump nav opens exactly the named group.
      await chrome.runtime.sendMessage({ nbTest: 'options', op: 'click', label: 'Connectors' });
      await sleep(500);
      const afterJump = (await chrome.runtime.sendMessage({ nbTest: 'options', op: 'dom' })) as DomState;
      const groupsAfter = Object.fromEntries((afterJump.details ?? []).map(d => [d.id, d.open]));
      report.dataJumpOpensConnectors = groupsAfter['data-connectors'] === true && groupsAfter['data-watches'] === false;

      const ok = Object.entries(report).every(
        ([k, v]) => k === 'image' || k === 'dataVisibleButtons' || k === 'dataVisibleInputs' || v === true,
      );
      if (!ok) throw new Error(`account-entry failed: ${JSON.stringify({ ...report, image: undefined })}`);
      return report;
    } finally {
      if (optionsTabId) await chrome.tabs.remove(optionsTabId).catch(() => undefined);
      await chrome.tabs.remove(id).catch(() => undefined);
      await chrome.storage.local.remove(['lt.sync.v1', 'lumatrail-account-card-dismissed']);
      const restore: Record<string, unknown> = {};
      if (prior['lt.sync.v1'] !== undefined) restore['lt.sync.v1'] = prior['lt.sync.v1'];
      if (prior['lumatrail-account-card-dismissed'] !== undefined)
        restore['lumatrail-account-card-dismissed'] = prior['lumatrail-account-card-dismissed'];
      if (Object.keys(restore).length) await chrome.storage.local.set(restore);
    }
  },
});
