// Next-Phase §4 privacy surfaces not covered by signin-privacy alone:
// raw IndexedDB dump (every database/store, byte-searched), exported
// Markdown, panel screenshot PNG bytes, the fixture model server's own
// request log (independent traffic capture), and account-change vs
// cart-add approval on a local fixture (mouse path; keyboard/shortcut
// classification is unit-tested). Synthetic canaries + a visible
// positive control throughout. Pixel note: PNG byte search plus a
// non-blank pixel count; no OCR is available in this environment, so
// pixel-text absence is NOT claimed beyond byte search + DOM/IDB/export.
import { conversationMarkdown } from '@src/agent/export';
import { BUILD_ID } from '@src/lumatrail/build-id';
import { activeBranch, getConversation } from '@src/store/conversations';
import { FIXTURE_HTTPS_ORIGIN, FIXTURE_ORIGIN } from '../fixtures-config';
import { layer } from '../layer';
import { approveAll, setResponder } from '../prompts';
import { defineCheck } from './registry';
import { assert, sleep, waitForLoad } from './helpers';
import { panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';

const MARKERS = ['lt-email-marker-7f3@example.test', 'lt-username-marker-7f3', '731905'];
const CONTROL = 'Harmless visible phrase about quarterly picnics';

function assertNoMarkers(text: string, surface: string): void {
  for (const marker of MARKERS) assert(!text.includes(marker), `marker ${marker} in ${surface}`);
}

/** Every IndexedDB database/store in this origin, JSON-dumped for byte search. */
async function rawIndexedDbDump(): Promise<string> {
  const databases = (await indexedDB.databases()).filter(d => d.name);
  const parts: string[] = [];
  for (const info of databases) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(info.name!);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    for (const storeName of [...db.objectStoreNames]) {
      const rows = await new Promise<unknown[]>((resolve, reject) => {
        const req = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result as unknown[]);
        req.onerror = () => reject(req.error);
      });
      parts.push(
        `${info.name}/${storeName}:` + JSON.stringify(rows, (_k, v) => (v instanceof Blob ? `[blob ${v.size}]` : v)),
      );
    }
    db.close();
  }
  return parts.join('\n');
}

defineCheck({
  name: 'next-phase-privacy',
  title: 'Next-Phase privacy surfaces: raw IndexedDB, export, panel PNG, traffic log, account vs cart',
  description:
    'Synthetic sign-in canaries absent from raw IndexedDB, exported Markdown, panel screenshot bytes, ' +
    'tool/model requests and the server traffic log; positive control present; account change prompts, cart add does not.',
  async run() {
    const report: Record<string, unknown> = { buildId: BUILD_ID };
    await seedFixtureModel();
    const page = await chrome.tabs.create({ url: `${FIXTURE_HTTPS_ORIGIN}/lumatrail-signin.html`, active: false });
    await waitForLoad(page.id!);
    const view = await chrome.tabs.create({
      url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
      active: true,
    });
    await waitForLoad(view.id!);
    await sleep(600);
    const id = page.id!;
    try {
      await scriptReplies([{ text: `I can see: ${CONTROL}. Sign-in fields are masked.` }]);
      await panel(id, 'type-send', { text: 'What does this page say?' });
      await waitForText(id, 'Sign-in fields are masked.');
      const read = await panel(id, 'read');
      assertNoMarkers(read.body, 'panel body');
      assert(read.body.includes(CONTROL), 'positive control missing from panel');
      report.installedBuildId = (read as unknown as Record<string, unknown>).buildId;
      assert(report.installedBuildId === BUILD_ID, `installed build ${String(report.installedBuildId)} != ${BUILD_ID}`);
      report.runId = (read as unknown as Record<string, unknown>).runId;
      report.runStatus = (read as unknown as Record<string, unknown>).runStatus;

      // Raw IndexedDB (all databases/stores) + chrome.storage.local.
      const dump = await rawIndexedDbDump();
      assertNoMarkers(dump, 'raw IndexedDB');
      assert(dump.includes(CONTROL), 'positive control missing from raw IndexedDB dump');
      const storage = JSON.stringify(await chrome.storage.local.get(null));
      assertNoMarkers(storage, 'chrome.storage.local');
      report.indexedDb = { bytes: dump.length, markersAbsent: true, controlPresent: true };

      // Exported Markdown for the conversation.
      const scope = (await chrome.storage.session.get('nb.scope'))['nb.scope'] as
        { tabs: Record<string, { conversationId: string }> } | undefined;
      const conversationId = scope?.tabs[id]?.conversationId ?? '';
      const conversation = await getConversation(conversationId);
      assert(conversation, 'conversation not found for export');
      const markdown = conversationMarkdown(conversation!, await activeBranch(conversationId));
      assertNoMarkers(markdown, 'exported Markdown');
      assert(markdown.includes(BUILD_ID), 'build ID missing from export');
      report.export = { bytes: markdown.length, markersAbsent: true, buildIdPresent: true };

      // Panel screenshot PNG: byte search + non-blank pixel count.
      await chrome.tabs.update(view.id!, { active: true });
      await sleep(400);
      const png = await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' });
      const bytes = atob(png.split(',')[1] ?? '');
      assert(bytes.startsWith('\x89PNG'), 'panel capture is not a PNG');
      assertNoMarkers(bytes, 'panel PNG bytes');
      const bitmap = await createImageBitmap(await (await fetch(png)).blob());
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
      let nonWhite = 0;
      for (let i = 0; i < pixels.length; i += 16) {
        if (pixels[i] < 240 || pixels[i + 1] < 240 || pixels[i + 2] < 240) nonWhite++;
      }
      assert(nonWhite > 100, 'panel PNG looks blank (positive control failed)');
      report.panelPng = {
        bytes: bytes.length,
        width: bitmap.width,
        height: bitmap.height,
        nonWhiteSamples: nonWhite,
        markersAbsentInBytes: true,
        ocr: 'unavailable — pixel-text absence not claimed beyond byte search',
      };
      report.image = png;

      // Independent traffic capture: the fixture model server's own log.
      const traffic = JSON.stringify(await (await fetch('http://localhost:8787/__llm/requests')).json());
      assertNoMarkers(traffic, 'model server traffic log');
      assert(traffic.includes(CONTROL), 'positive control missing from traffic log');
      report.trafficLog = { bytes: traffic.length, markersAbsent: true, controlPresent: true };

      // Account change vs cart add on a local fixture (mouse path).
      const account = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail-account.html`, active: false });
      await waitForLoad(account.id!);
      const { controller } = await layer();
      const session = controller.createSession({ capabilities: ['human'] });
      let prompts = 0;
      const previous = setResponder((prompt, answer) => {
        prompts++;
        approveAll(prompt, answer);
      });
      try {
        session.shareTab(account.id!);
        const snap = await session.call('snapshot', { tabId: account.id });
        const refFor = (label: string) =>
          new RegExp(`\\[([a-zA-Z]+[0-9]+)\\] button "${label}"`).exec(snap.page?.snapshot ?? '')?.[1];
        const cartRef = refFor('Add to cart');
        const accountRef = refFor('Change email');
        assert(cartRef && accountRef, `fixture refs missing: ${snap.text.slice(0, 500)}`);
        const beforeCart = prompts;
        const cart = await session.call('click', { tabId: account.id, target: { ref: cartRef } });
        assert(cart.ok, `cart click failed: ${cart.text}`);
        assert(prompts === beforeCart, 'add-to-cart prompted (must be ungated)');
        const snap2 = await session.call('snapshot', { tabId: account.id });
        const accountRef2 = new RegExp(`\\[([a-zA-Z]+[0-9]+)\\] button "Change email"`).exec(
          snap2.page?.snapshot ?? '',
        )?.[1];
        const beforeAccount = prompts;
        const change = await session.call('click', { tabId: account.id, target: { ref: accountRef2 } });
        assert(change.ok, `account click failed: ${change.text}`);
        assert(prompts === beforeAccount + 1, 'account change did not prompt (must be approval by default)');
        report.accountVsCart = { cartPrompts: 0, accountPrompts: 1 };
      } finally {
        setResponder(previous);
        await session.unshareTab(account.id!).catch(() => undefined);
        await chrome.tabs.remove(account.id!).catch(() => undefined);
      }
      return report;
    } finally {
      await chrome.tabs.remove(view.id!).catch(() => undefined);
      await chrome.tabs.remove(page.id!).catch(() => undefined);
    }
  },
});
