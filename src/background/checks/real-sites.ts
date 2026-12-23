// Real public sites with a live model (Akash's Antseed gateway via a localhost proxy that injects the
// credential; the extension only ever holds a dummy key). Read-only tasks, Ask mode, every approval card
// is DENIED and recorded. Run: pnpm autorun real-sites --args '{"model":"google/gemma-4-31b-it"}'
// Screenshots return as named PNG data URLs; autorun extracts them next to the results JSON.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { panel } from './panel-chat';

interface TaskDef {
  id: string;
  url: string;
  prompt: string;
  budgetMs: number;
}

const TASKS: TaskDef[] = [
  {
    id: '01-wikipedia',
    url: 'https://en.wikipedia.org/wiki/Main_Page',
    prompt:
      'Search Wikipedia for Alan Turing, open his article, and tell me the year he was born and one thing he is known for.',
    budgetMs: 300_000,
  },
  {
    id: '02-hackernews',
    url: 'https://news.ycombinator.com/',
    prompt: 'List the top 5 stories on the front page with their points.',
    budgetMs: 300_000,
  },
  {
    id: '03-github',
    url: 'https://github.com/akashgoudsidduluri/LumaTrail-new',
    prompt: 'What is this repository about and what two builds does the README describe?',
    budgetMs: 300_000,
  },
];

async function pageFacts(tabId: number): Promise<Record<string, unknown>> {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        url: location.href,
        title: document.title,
        textStart: (document.body?.innerText ?? '').slice(0, 1500),
        hnTop: [...document.querySelectorAll('tr.athing')]
          .slice(0, 5)
          .map(row => {
            const title = row.querySelector('.titleline > a')?.textContent?.trim();
            const score = row.nextElementSibling?.querySelector('.score')?.textContent?.trim();
            return { title, score };
          })
          .filter(x => x.title),
      }),
    });
    return (r?.result as Record<string, unknown>) ?? {};
  } catch (e) {
    return { error: String(e).slice(0, 200) };
  }
}

defineCheck({
  name: 'real-sites',
  title: 'Real sites with a live model',
  description: 'Read-only tasks on Wikipedia, Hacker News and GitHub via the localhost Antseed proxy. Ask mode; approvals denied.',
  async run(args) {
    const model = String(args.model ?? 'google/gemma-4-31b-it');
    const only = (args.tasks as string[] | undefined) ?? TASKS.map(t => t.id);
    const contextWindow = Number(args.contextWindow ?? 16384);
    const stored = (await chrome.storage.local.get('nb.settings'))['nb.settings'] ?? {};
    await chrome.storage.local.set({
      'nb.providers': [
        {
          id: 'antseed-proxy',
          kind: 'openai-compatible',
          name: 'Antseed (via localhost proxy)',
          baseUrl: 'http://127.0.0.1:8791/v1',
          models: [{ name: model, overrides: { contextWindow, maxOutput: 2048 } }],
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

    const shots: Array<{ name: string; image: string }> = [];
    const results: Array<Record<string, unknown>> = [];

    for (const task of TASKS.filter(t => only.includes(t.id))) {
      const started = Date.now();
      const rec: Record<string, unknown> = {
        id: task.id,
        url: task.url,
        prompt: task.prompt,
        model,
        approvalsDenied: [] as string[],
        questionsCancelled: 0,
      };
      let page: chrome.tabs.Tab | undefined;
      let view: chrome.tabs.Tab | undefined;
      try {
        page = await chrome.tabs.create({ url: task.url, active: false });
        await waitForLoad(page.id!, 30_000);
        await sleep(1500);
        rec.before = await pageFacts(page.id!);
        view = await chrome.tabs.create({
          url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
          active: true,
        });
        await waitForLoad(view.id!);
        await sleep(900);
        await panel(page.id!, 'type-send', { text: task.prompt });

        let lastStatus = '';
        let lastTranscript = '';
        let settled = false;
        while (Date.now() - started < task.budgetMs) {
          await sleep(1500);
          const read = await panel(page.id!, 'read').catch(() => undefined);
          if (!read) continue;
          lastStatus = read.status ?? '';
          lastTranscript = read.transcript ?? '';
          const buttons = read.buttons ?? [];
          if (buttons.includes('Deny')) {
            (rec.approvalsDenied as string[]).push(read.body.slice(0, 400));
            await panel(page.id!, 'click', { label: 'Deny' }).catch(() => undefined);
            continue;
          }
          if (
            (buttons.includes('Cancel') || /Please do this step yourself/.test(read.body)) &&
            /Waiting for you/.test(lastTranscript)
          ) {
            rec.questionsCancelled = Number(rec.questionsCancelled) + 1;
            await panel(page.id!, 'click', { label: 'Cancel' }).catch(() => undefined);
            continue;
          }
          if (lastStatus === 'Done' || /^Worked for /m.test(lastTranscript)) {
            // Give the final answer a moment to render after the activity row settles.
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
        rec.transcript = (final?.transcript ?? lastTranscript).slice(0, 6000);
        rec.bodyTail = (final?.body ?? '').slice(-1500);

        // Expand the activity row for the panel shot.
        const worked = rec.transcript
          .toString()
          .split('\n')
          .find(l => /^Worked for /.test(l.trim()));
        if (worked) {
          await panel(page.id!, 'click', { label: worked.trim() }).catch(() => undefined);
          await sleep(500);
        }
        await chrome.tabs.update(view.id!, { active: true });
        await sleep(400);
        shots.push({
          name: `${task.id}-panel`,
          image: await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' }),
        });

        // Page shot: the tab the agent ended on (same origin family, not the panel).
        const tabs = await chrome.tabs.query({ windowId: view.windowId });
        const candidates = tabs.filter(t => t.id !== view!.id && /^https?:/.test(t.url ?? ''));
        const target =
          candidates.find(t => (t.url ?? '').includes('Alan_Turing')) ??
          candidates[candidates.length - 1] ??
          page;
        rec.afterTab = { url: target.url, title: target.title };
        if (target.id) rec.after = await pageFacts(target.id);
        await chrome.tabs.update(target.id!, { active: true });
        await sleep(600);
        shots.push({
          name: `${task.id}-page`,
          image: await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' }),
        });
      } catch (e) {
        rec.error = String(e).slice(0, 500);
        rec.durationMs = Date.now() - started;
      } finally {
        results.push(rec);
        if (view?.id) await chrome.tabs.remove(view.id).catch(() => undefined);
        const tabs = await chrome.tabs.query({});
        for (const t of tabs) {
          if (t.id && /^https?:/.test(t.url ?? '')) await chrome.tabs.remove(t.id).catch(() => undefined);
        }
      }
    }
    return { model, results, shots };
  },
});
