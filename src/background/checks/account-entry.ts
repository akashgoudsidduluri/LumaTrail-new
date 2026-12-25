// Account entry discoverability (scripted/fixture panel, not live proof):
// header shows a Sign in button, first-run card offers Google/email with
// Continue locally, dismissing persists, header entry remains and opens
// Settings → Data. Local mode is never blocked by sign-in.
import { defineCheck } from './registry';
import { sleep } from './helpers';
import { openPanelTab, panel, seedFixtureModel } from './panel-chat';

async function untilBody(tabId: number, needle: string, what: string): Promise<string> {
  for (let i = 0; i < 80; i++) {
    const body = (await panel(tabId, 'read')).body;
    if (body.includes(needle)) return body;
    await sleep(150);
  }
  throw new Error(`${what}: ${(await panel(tabId, 'read')).body.slice(0, 800)}`);
}

defineCheck({
  name: 'account-entry',
  title: 'Account entry: header Sign in + first-run optional card, local skip',
  description:
    'Header Account/Sign in button and first-run optional sign-in card are visible; ' +
    'Continue locally dismisses and persists; header entry opens Settings data section.',
  async run() {
    await seedFixtureModel();
    await chrome.storage.local.remove('lumatrail-account-card-dismissed');
    const tab = await openPanelTab();
    const id = tab.id!;
    const report: Record<string, unknown> = {};
    try {
      const body = await untilBody(id, 'Sign in to sync across devices (optional)', 'account card');
      report.cardVisible = true;
      report.googleButton = body.includes('Sign in with Google');
      report.emailButton = body.includes('Email sign-in');
      report.localSkip = body.includes('Continue locally');
      report.localModeWording = body.includes('works fully in local mode with no account');
      report.headerSignIn = body.includes('Sign in');
      report.image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });

      await panel(id, 'click', { label: 'Continue locally' });
      await sleep(400);
      const after = (await panel(id, 'read')).body;
      report.cardDismissed = !after.includes('Sign in to sync across devices');
      report.headerRemainsAfterSkip = after.includes('Sign in');
      const stored = await chrome.storage.local.get('lumatrail-account-card-dismissed');
      report.dismissPersisted = stored['lumatrail-account-card-dismissed'] === true;

      report.advancedCollapsed = body.includes('Advanced: sync server');
      await panel(id, 'click', { label: 'Sign in' });
      await sleep(500);
      const reopened = (await panel(id, 'read')).body;
      report.headerReopensCardInPanel = reopened.includes('Sign in to sync across devices (optional)');
      report.emailFormInline = reopened.includes('Email sign-in') && reopened.includes('Create account');

      const ok = Object.entries(report).every(([k, v]) => k === 'image' || v === true);
      if (!ok) throw new Error(`account-entry failed: ${JSON.stringify({ ...report, image: undefined })}`);
      return report;
    } finally {
      await chrome.tabs.remove(id).catch(() => undefined);
    }
  },
});
