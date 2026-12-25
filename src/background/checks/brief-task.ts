// Phase A evaluation, kept separate from real-sites.ts (whose tasks and
// approval policy are preserved unchanged; no shopping approvals run here).
//
// - `panel-brief`: scripted fixture model calls `create_brief`; proves the
//   generated preview card, approval-to-save, and the downloaded file name
//   in the installed panel. The saved file is removed afterwards.
// - `brief-task`: the live task. Packaged Agent (autorun build), disposable
//   profile, new-tab start, ordinary side panel, real model via the
//   localhost Antseed proxy (dummy key in the extension). The agent gets
//   exactly one user request and must discover sources itself. The harness
//   approves ONLY the save card, as the recorded user decision; every other
//   approval card is denied and every handover cancelled, and recorded.
//   The saved file is left in Downloads for independent verification.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { approveConsentIfShown, panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';
import { FIXTURE_ORIGIN } from '../fixtures-config';

const REQUEST =
  'Find two public, primary sources about making browser agents more private. Compare one concrete technique from each, explain one limitation and save a one-page Markdown brief with citations I can open.';

defineCheck({
  name: 'panel-brief',
  title: 'create_brief preview and approved save (scripted model)',
  description:
    'A scripted create_brief call shows the generated brief preview on the Save card; approving saves the .md file.',
  async run() {
    await seedFixtureModel();
    const page = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/c-text.html`, active: false });
    await waitForLoad(page.id!);
    const view = await chrome.tabs.create({
      url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
      active: true,
    });
    await waitForLoad(view.id!);
    await sleep(600);
    const id = page.id!;
    const saved: number[] = [];
    const listener = (item: chrome.downloads.DownloadItem) => saved.push(item.id);
    chrome.downloads.onCreated.addListener(listener);
    try {
      await scriptReplies([
        {
          toolCalls: [
            {
              name: 'create_brief',
              input: {
                filename: 'nb-check-brief.md',
                title: 'Fixture brief',
                sections: [
                  {
                    heading: 'Techniques',
                    claims: [
                      { text: 'Alpha masks secrets on device.', sourceIds: ['S1'] },
                      { text: 'Beta asks before sending.', sourceIds: ['S2'] },
                    ],
                  },
                ],
                sources: [
                  {
                    id: 'S1',
                    title: 'Alpha paper',
                    url: 'https://example.invalid/alpha?utm_source=check&id=1',
                    excerpt: 'We mask secrets on device before any model call.',
                  },
                  {
                    id: 'S2',
                    title: 'Beta docs',
                    url: 'https://example.invalid/beta',
                    excerpt: 'The agent asks before sending page content.',
                  },
                ],
              },
            },
          ],
        },
        { text: 'Brief saved.' },
      ]);
      await panel(id, 'type-send', { text: 'Save a cited brief' });
      let card = '';
      for (let i = 0; i < 60 && !card.includes('Save this file?'); i++) {
        await approveConsentIfShown(id).catch(() => false);
        await sleep(150);
        card = (await panel(id, 'read')).body;
      }
      const image = await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' });
      await panel(id, 'click', { label: 'Save' });
      const done = await waitForText(id, 'Brief saved.');
      const items = await Promise.all(saved.map(async d => (await chrome.downloads.search({ id: d }))[0]));
      const names = items.map(i => i?.filename.split(/[/\\]/).pop());
      const report = {
        cardShown: card.includes('Save this file?') && card.includes('nb-check-brief.md'),
        previewHasBrief:
          card.includes('# Fixture brief') &&
          card.includes('Alpha masks secrets on device. [1]') &&
          card.includes('2 source(s) · 2 claim(s), 2 cited, 0 unverified'),
        previewTrackingRemoved: !card.includes('utm_source'),
        savedName: names[0],
        transcriptSaved: /create_brief · saved/.test(done.transcript) || done.transcript.includes('Brief saved.'),
        image,
      };
      const failed = Object.entries(report).filter(([, v]) => v === false);
      if (failed.length) throw new Error(JSON.stringify({ ...report, image: undefined, card: card.slice(0, 800) }));
      return report;
    } finally {
      chrome.downloads.onCreated.removeListener(listener);
      for (const d of saved) {
        await chrome.downloads.removeFile(d).catch(() => undefined);
        await chrome.downloads.erase({ id: d }).catch(() => undefined);
      }
      await chrome.tabs.remove(view.id!).catch(() => undefined);
      await chrome.tabs.remove(page.id!).catch(() => undefined);
    }
  },
});

defineCheck({
  name: 'brief-task',
  title: 'Phase A live brief task (real model, new tab, save approval only)',
  description:
    'One plain-language request from a new tab; the agent discovers two primary sources, drafts a cited brief, ' +
    'the harness approves only the save preview card, and the saved file is left for verification.',
  async run(args) {
    const model = String(args.model ?? 'deepseek-v4.1-flash');
    const contextWindow = Number(args.contextWindow ?? 65536);
    const budgetMs = Number(args.budgetMs ?? 660_000);
    const stored = (await chrome.storage.local.get('nb.settings'))['nb.settings'] ?? {};
    await chrome.storage.local.set({
      'nb.providers': [
        {
          id: 'antseed-proxy',
          kind: 'openai-compatible',
          name: 'Antseed (via localhost proxy)',
          baseUrl: 'http://127.0.0.1:8791/v1',
          models: [{ name: model, overrides: { contextWindow, maxOutput: 4096 } }],
        },
      ],
      'nb.keys': { 'antseed-proxy': 'dummy-local-proxy' },
      'nb.settings': {
        ...stored,
        defaultMode: 'ask',
        defaultModel: { providerId: 'antseed-proxy', model },
        allowRemoteScreenshots: false,
        onboarded: true,
      },
    });

    const started = Date.now();
    const rec: Record<string, unknown> = {
      request: REQUEST,
      model,
      contextWindow,
      startState: 'disposable profile, new tab, Ask mode, remote screenshots off',
      destinations: [] as string[],
      saveApprovals: [] as string[],
      consentApprovals: [] as string[],
      approvalsDenied: [] as string[],
      handoversCancelled: [] as string[],
    };
    const shots: Array<{ name: string; image: string }> = [];
    let page: chrome.tabs.Tab | undefined;
    let view: chrome.tabs.Tab | undefined;
    const downloads: number[] = [];
    const listener = (item: chrome.downloads.DownloadItem) => downloads.push(item.id);
    chrome.downloads.onCreated.addListener(listener);
    try {
      try {
        page = await chrome.tabs.create({ url: 'chrome://newtab', active: false });
        rec.startUrl = 'chrome://newtab';
      } catch {
        page = await chrome.tabs.create({ url: 'about:blank', active: false });
        rec.startUrl = 'about:blank (chrome://newtab refused)';
      }
      await sleep(800);
      view = await chrome.tabs.create({
        url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
        active: true,
      });
      await waitForLoad(view.id!);
      await sleep(900);
      await panel(page.id!, 'type-send', { text: REQUEST });

      let settled = false;
      let lastStatus = '';
      let lastTranscript = '';
      let saveCardSeen = false;
      while (Date.now() - started < budgetMs) {
        await sleep(1500);
        const tabs = await chrome.tabs.query({});
        for (const t of tabs) {
          if (t.url && /^https?:/.test(t.url) && !(rec.destinations as string[]).includes(t.url)) {
            (rec.destinations as string[]).push(t.url);
          }
        }
        const read = await panel(page.id!, 'read').catch(() => undefined);
        if (!read) continue;
        lastStatus = read.status ?? '';
        lastTranscript = read.transcript ?? '';
        const lines = read.body.split('\n').map(l => l.trim());
        // The model-consent card (§C2): approved for the least-privilege
        // scope as the recorded user decision, before any data is released.
        if (read.body.includes('Send to this model?') && lines.includes('Allow once')) {
          (rec.consentApprovals as string[]).push(
            read.body.slice(read.body.indexOf('Send to this model?')).slice(0, 1200),
          );
          await panel(page.id!, 'click', { label: 'Allow once' }).catch(() => undefined);
          await sleep(1000);
          continue;
        }
        // The save preview card: the only other approval this harness grants.
        if (read.body.includes('Save this file?') && lines.includes('Save')) {
          if (!saveCardSeen) {
            saveCardSeen = true;
            rec.saveCard = read.body.slice(read.body.indexOf('Save this file?')).slice(0, 12000);
            await chrome.tabs.update(view.id!, { active: true }).catch(() => undefined);
            await sleep(500);
            shots.push({
              name: 'A-preview',
              image: await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' }),
            });
          }
          (rec.saveApprovals as string[]).push(new Date().toISOString());
          await panel(page.id!, 'click', { label: 'Save' }).catch(() => undefined);
          await sleep(1000);
          continue;
        }
        if (lines.includes('Deny')) {
          const waitIdx = read.body.lastIndexOf('Waiting for you');
          (rec.approvalsDenied as string[]).push(
            (waitIdx >= 0 ? read.body.slice(waitIdx, waitIdx + 600) : read.body.slice(-600)).slice(0, 600),
          );
          await panel(page.id!, 'click', { label: 'Deny' }).catch(() => undefined);
          continue;
        }
        if ((lines.includes('Cancel') || lines.includes('Skip')) && /Waiting for you/.test(lastTranscript)) {
          (rec.handoversCancelled as string[]).push(read.body.slice(-600));
          await panel(page.id!, 'click', { label: lines.includes('Cancel') ? 'Cancel' : 'Skip' }).catch(
            () => undefined,
          );
          continue;
        }
        if (lastStatus === 'Done' || /^Worked for /m.test(lastTranscript)) {
          if (!/Thinking|Working|Waiting for you/.test(lastTranscript.split('\n').slice(-8).join('\n'))) {
            settled = true;
            break;
          }
        }
        if (/could not|failed|error/i.test(lastStatus) && lastStatus !== 'Done') {
          settled = true;
          break;
        }
      }
      rec.settled = settled;
      rec.status = lastStatus;
      rec.durationMs = Date.now() - started;
      const final = await panel(page.id!, 'read').catch(() => undefined);
      rec.transcript = (final?.transcript ?? lastTranscript).slice(0, 20000);
      rec.bodyTail = (final?.body ?? '').slice(-2000);

      // Downloads created during the run (the brief, if saved).
      await sleep(1000);
      const items = [];
      for (const d of downloads) {
        const [item] = await chrome.downloads.search({ id: d });
        if (item) {
          items.push({
            id: item.id,
            filename: item.filename,
            state: item.state,
            bytes: item.fileSize,
            mime: item.mime,
          });
        }
      }
      rec.downloads = items;

      // Panel shot with the activity row expanded.
      const worked = String(rec.transcript ?? '')
        .split('\n')
        .find(l => /^Worked for /.test(l.trim()));
      if (worked) {
        await panel(page.id!, 'click', { label: worked.trim() }).catch(() => undefined);
        await sleep(500);
      }
      await chrome.tabs.update(view.id!, { active: true }).catch(() => undefined);
      await sleep(400);
      shots.push({
        name: 'A-panel',
        image: await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' }),
      });

      // Open the saved file itself for the saved-doc shot.
      const brief = items.find(i => /\.md$/i.test(i.filename) && i.state === 'complete');
      if (brief) {
        try {
          const docTab = await chrome.tabs.create({
            url: `file://${brief.filename.split('/').map(encodeURIComponent).join('/')}`,
            active: true,
          });
          await waitForLoad(docTab.id!, 15_000).catch(() => undefined);
          await sleep(800);
          rec.savedDocTab = { url: (await chrome.tabs.get(docTab.id!)).url };
          shots.push({
            name: 'A-saved-doc',
            image: await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' }),
          });
          await chrome.tabs.remove(docTab.id!).catch(() => undefined);
        } catch (e) {
          rec.savedDocError = String(e).slice(0, 300);
        }
      }
      const tabs = await chrome.tabs.query({});
      rec.finalTabs = tabs.map(t => ({ url: t.url, title: t.title }));
    } catch (e) {
      rec.error = String(e).slice(0, 500);
      rec.durationMs = Date.now() - started;
    } finally {
      chrome.downloads.onCreated.removeListener(listener);
    }
    return { ...rec, shots };
  },
});
