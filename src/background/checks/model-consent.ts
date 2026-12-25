// Phase C2 (§C2): explicit model consent in the installed extension, with
// two controlled endpoints and independent request logs. Endpoint A is
// http://localhost:8787/__llm/v1, endpoint B http://127.0.0.1:8787/__llm/v1
// (same fixture server, told apart by Host in /__llm/log).
//
// Scenarios: denial sends nothing; "Allow" (remembered, 30-day expiry)
// reaches A only and the next matching run shows no card; changing the
// configured endpoint to B asks again and denial keeps B at zero; approving
// B once reaches B (positive control); revoking mid-run stops further
// release, forgets the remembered grant, and the next run asks again.
// The consent card is captured.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { panel, scriptReplies } from './panel-chat';

const A = 'http://localhost:8787/__llm/v1';
const B = 'http://127.0.0.1:8787/__llm/v1';

interface LogEntry {
  host: string;
  path: string;
  model: string | null;
}

async function counts(): Promise<{ a: number; b: number }> {
  const log = (await (await fetch('http://localhost:8787/__llm/log')).json()) as LogEntry[];
  return {
    a: log.filter(e => e.host.startsWith('localhost')).length,
    b: log.filter(e => e.host.startsWith('127.0.0.1')).length,
  };
}

async function seed(baseUrl: string): Promise<void> {
  const stored = (await chrome.storage.local.get('nb.settings'))['nb.settings'] ?? {};
  await chrome.storage.local.set({
    'nb.providers': [
      {
        id: 'fixture',
        kind: 'openai-compatible',
        name: 'Fixture model',
        baseUrl,
        models: [{ name: 'fixture-model', overrides: { contextWindow: 32768 } }],
      },
    ],
    'nb.settings': {
      ...stored,
      defaultMode: 'ask',
      defaultModel: { providerId: 'fixture', model: 'fixture-model' },
      allowRemoteScreenshots: false,
      onboarded: true,
    },
  });
}

async function waitBody(tabId: number, text: string, timeoutMs = 15_000): Promise<string> {
  const end = Date.now() + timeoutMs;
  let body = '';
  while (Date.now() < end) {
    body = (await panel(tabId, 'read').catch(() => undefined))?.body ?? '';
    if (body.includes(text)) return body;
    await sleep(200);
  }
  throw new Error(`"${text}" did not appear. Panel tail: ${body.slice(-800)}`);
}

defineCheck({
  name: 'model-consent',
  title: 'Explicit model consent: deny/allow/endpoint change/revoke, A/B request counts',
  description:
    'The consent card names provider, model, destination, categories, duration and revoke; denial and revocation ' +
    'send nothing; an endpoint change asks again; approved content reaches only the approved endpoint.',
  async run() {
    await fetch('http://localhost:8787/__llm/reset', { method: 'POST' });
    await chrome.storage.local.remove('lt.rememberedConsent.v1');
    await seed(A);
    const page = await chrome.tabs.create({ url: 'http://localhost:8787/c-text.html', active: false });
    await waitForLoad(page.id!);
    const view = await chrome.tabs.create({
      url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
      active: true,
    });
    await waitForLoad(view.id!);
    await sleep(700);
    const id = page.id!;
    const report: Record<string, unknown> = {};
    try {
      // 1. Denial: card first, nothing sent.
      await scriptReplies([{ text: 'Consent approved reply.' }]);
      await panel(id, 'type-send', { text: 'First consent question' });
      const card = await waitBody(id, 'Send to this model?');
      report.card = {
        provider: card.includes('Fixture model'),
        model: card.includes('fixture-model'),
        destination: card.includes('http://localhost:8787'),
        loopbackFirstHop: card.includes('first hop'),
        categories: card.includes('Always sent:'),
        optionalOffByDefault: card.includes('Only if you check them'),
        duration: card.includes('30 days') && card.includes('expires') && card.includes('Allow once'),
        revoke: card.includes('Revoke model access'),
      };
      report.image = await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' });
      await panel(id, 'click', { label: "Don't send" });
      await waitBody(id, 'nothing was sent');
      report.afterDenial = await counts();

      // 2. "Allow" remembers the exact binding (no time expiry): reaches A
      // only, and the next matching run shows no card at all.
      await panel(id, 'type-send', { text: 'Second consent question' });
      await waitBody(id, 'Send to this model?');
      await panel(id, 'click', { label: 'Allow' });
      await waitBody(id, 'Consent approved reply.');
      report.afterApproval = await counts();
      await scriptReplies([{ text: 'Remembered reply.' }]);
      await panel(id, 'type-send', { text: 'Remembered consent question' });
      const rememberedBody = await waitBody(id, 'Remembered reply.');
      report.rememberedNoCard = !rememberedBody.includes('Send to this model?');
      report.afterRemembered = await counts();

      // 3. Endpoint change to B: fresh decision naming B; denial keeps B at 0.
      await seed(B);
      await scriptReplies([{ text: 'Endpoint B reply.' }]);
      await panel(id, 'type-send', { text: 'Third consent question' });
      const cardB = await waitBody(id, 'Send to this model?');
      report.cardBNamesB = cardB.includes('http://127.0.0.1:8787');
      await panel(id, 'click', { label: "Don't send" });
      await waitBody(id, 'nothing was sent');
      report.afterEndpointChangeDenial = await counts();

      // 4. Approving B reaches B (positive control).
      await panel(id, 'type-send', { text: 'Fourth consent question' });
      await waitBody(id, 'Send to this model?');
      await panel(id, 'click', { label: 'Allow once' });
      await waitBody(id, 'Endpoint B reply.');
      report.afterEndpointBApproval = await counts();

      // 5. Revoke mid-run: the in-flight call is the last release; the next
      // run asks again and denial sends nothing.
      await seed(A);
      await scriptReplies([{ text: 'Slow reply that should be cut.', delayMs: 6000 }]);
      // Remembered A grant still covers: no card before the slow run.
      await panel(id, 'type-send', { text: 'Fifth consent question' });
      await waitBody(id, 'Revoke model access');
      await sleep(600);
      const beforeRevoke = await counts();
      await panel(id, 'click', { label: 'Revoke model access' });
      await sleep(1500);
      report.revoke = { before: beforeRevoke, after: await counts() };
      await panel(id, 'type-send', { text: 'Sixth consent question' });
      await waitBody(id, 'Send to this model?');
      await panel(id, 'click', { label: "Don't send" });
      await waitBody(id, 'nothing was sent');
      report.afterRevokeDenial = await counts();

      const c = report as {
        afterDenial: { a: number; b: number };
        afterApproval: { a: number; b: number };
        afterRemembered: { a: number; b: number };
        rememberedNoCard: boolean;
        afterEndpointChangeDenial: { a: number; b: number };
        afterEndpointBApproval: { a: number; b: number };
        afterRevokeDenial: { a: number; b: number };
        card: Record<string, boolean>;
        cardBNamesB: boolean;
      };
      const failed = [
        ...Object.entries(c.card)
          .filter(([, v]) => !v)
          .map(([k]) => `card.${k}`),
        ...(c.afterDenial.a === 0 && c.afterDenial.b === 0 ? [] : ['denial sent something']),
        ...(c.afterApproval.a >= 1 && c.afterApproval.b === 0 ? [] : ['approval did not reach A only']),
        ...(c.rememberedNoCard && c.afterRemembered.a === c.afterApproval.a + 1 && c.afterRemembered.b === 0
          ? []
          : ['remembered run re-asked or sent elsewhere']),
        ...(c.cardBNamesB ? [] : ['endpoint-change card did not name B']),
        ...(c.afterEndpointChangeDenial.b === 0 ? [] : ['B received after denial']),
        ...(c.afterEndpointBApproval.b >= 1 ? [] : ['approved B received nothing']),
        ...(c.afterRevokeDenial.a === c.afterEndpointBApproval.a + 1 ? [] : ['release after revoke']),
      ];
      if (failed.length) throw new Error(JSON.stringify({ failed, ...report, image: undefined }));
      return report;
    } finally {
      await chrome.tabs.remove(view.id!).catch(() => undefined);
      await chrome.tabs.remove(page.id!).catch(() => undefined);
    }
  },
});
