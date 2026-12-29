// `/compact` in the panel: an idle conversation is compacted on demand with its model. The notice appears in the
// transcript, the transcript itself keeps every message, and the next request carries the user's messages, the summary
// in its notes block and the ledger.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { FIXTURE_PROVIDER, panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';

defineCheck({
  name: 'panel-compact',
  title: '/compact in the panel',
  description: 'Three long answers, /compact, then a message: the notice, the kept messages and the notes block.',
  async run() {
    await seedFixtureModel();
    // A small window, so three long answers are enough to have an older part. Every run has the full tool list (about
    // 9,000 tokens with the system prompt): in 24k, two answers of about 2,850 tokens stay under the threshold (65%),
    // and three are more than the recent part (30%).
    const settings = (await chrome.storage.local.get('nb.settings'))['nb.settings'] ?? {};
    await chrome.storage.local.set({
      'nb.providers': [
        { ...FIXTURE_PROVIDER, models: [{ name: 'fixture-model', overrides: { contextWindow: 24_576 } }] },
      ],
    });
    const tab = await chrome.tabs.create({ url: chrome.runtime.getURL('/sidepanel.html'), active: true });
    await waitForLoad(tab.id!);
    await sleep(600);
    const id = tab.id!;
    // Isolation (.30.3 P1-08): in a batch this panel may inherit prior
    // checks' conversation/requests. A unique marker ties every
    // assertion to this run's turns, and the next request is found by
    // marker — never assumed to be the last one recorded.
    const marker = `compact-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`;
    // Isolation (.30.4 P1-05): start from a brand-new conversation so
    // batch order cannot hand this check another check's conversation,
    // grants or history-off state. Consent for earlier history is then
    // granted explicitly on the card (consentCheck below) — history is
    // never forced by the product.
    await panel(id, 'click', { label: 'New chat' });
    for (let i = 0; i < 40; i++) {
      const read = await panel(id, 'read').catch(() => undefined);
      if (read?.body.includes('How can I help you?')) break;
      if (read?.body.includes('Move this tab to a new chat anyway?')) await panel(id, 'click', { label: 'New chat' });
      await sleep(200);
    }
    const long = (n: number) => `Answer ${n} ${marker}. ` + 'Details of the flat listings. '.repeat(380);
    try {
      for (const n of [1, 2, 3]) {
        await scriptReplies([{ text: long(n) }]);
        await panel(id, 'type-send', { text: `Question ${n} about flats ${marker}` });
        await waitForText(id, `Answer ${n} ${marker}.`);
        for (let i = 0; i < 200 && (await panel(id, 'read')).status !== 'Done'; i++) await sleep(150);
      }
      await scriptReplies([
        { text: `## Progress\nAnswered three questions about flats ${marker}.\n## Data gathered\nNone.` },
      ]);
      await panel(id, 'type-send', { text: '/compact' });
      const after = await waitForText(id, 'Earlier steps were compacted', 10_000, {
        consentCheck: ['Earlier conversation history (present in this conversation)'],
      });
      const requests = (await (await fetch('http://localhost:8787/__llm/requests')).json()) as Array<{
        tools?: unknown[];
      }>;
      const summaryRequest =
        [...requests]
          .reverse()
          .find(r => JSON.stringify(r).includes(marker) && JSON.stringify(r).includes('Progress')) ?? requests.at(-1)!;
      await scriptReplies([{ text: 'Still with you.' }]);
      await panel(id, 'type-send', { text: `Question 4 ${marker}` });
      await waitForText(id, 'Still with you.', 10_000, {
        consentCheck: ['Earlier conversation history (present in this conversation)'],
      });
      let next = '';
      for (let i = 0; i < 60 && !next; i++) {
        const all = (await (await fetch('http://localhost:8787/__llm/requests')).json()) as unknown[];
        const found = [...all]
          .reverse()
          .find(r => JSON.stringify(r).includes(`Question 4 ${marker}`) && JSON.stringify(r).includes('<agent-notes>'));
        if (found) next = JSON.stringify(found);
        else await sleep(250);
      }
      if (!next) throw new Error(`no post-compact request carrying marker ${marker} was recorded`);
      const finalRead = await panel(id, 'read').catch(() => undefined);
      const report = {
        notice: after.transcript.split('\n').find(l => l.includes('Earlier steps were compacted')),
        transcriptKeepsAnswers: after.transcript.includes(`Answer 1 ${marker}.`),
        summaryCallHadNoTools: !summaryRequest.tools || summaryRequest.tools.length === 0,
        userMessagesKept:
          [1, 2, 3].every(n => next.includes(`Question ${n} about flats ${marker}`)) &&
          next.includes(`Question 4 ${marker}`),
        summaryInNotes:
          next.includes('<agent-notes>') && next.includes(`Answered three questions about flats ${marker}`),
        oldAnswerGone: !next.includes(`Answer 1 ${marker}. Details`),
        // Boolean diagnostics only (.30.4 P1-05): which piece was
        // missing, never a payload dump.
        diag: {
          q1: next.includes(`Question 1 about flats ${marker}`),
          q2: next.includes(`Question 2 about flats ${marker}`),
          q3: next.includes(`Question 3 about flats ${marker}`),
          q4: next.includes(`Question 4 ${marker}`),
          summary: next.includes(`Answered three questions about flats ${marker}`),
          agentNotes: next.includes('<agent-notes>'),
          historyOffBanner: !!finalRead?.body.includes('Earlier history is off'),
        },
        image: await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }),
      };
      const failed = Object.entries(report).filter(([, v]) => v === false || v === undefined);
      if (failed.length) throw new Error(JSON.stringify({ ...report, image: undefined }));
      return report;
    } finally {
      await chrome.storage.local.set({ 'nb.providers': [FIXTURE_PROVIDER], 'nb.settings': settings });
      await chrome.tabs.remove(id).catch(() => undefined);
    }
  },
});
