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
    id: 'L1-multihop',
    url: 'https://en.wikipedia.org/wiki/Main_Page',
    prompt:
      'Research two programming languages: open the Python and JavaScript articles on Wikipedia. For each, tell me the year it first appeared and who designed it. Then say which one is older and by how many years.',
    budgetMs: 180_000,
  },
  {
    id: 'L2-trending',
    url: 'https://github.com/trending',
    prompt:
      "Show me today's trending Python repositories: switch the language filter to Python, then list the top 5 repositories with their total stars and stars gained today.",
    budgetMs: 180_000,
  },
  {
    id: 'L3-amazon',
    url: 'https://www.amazon.in/',
    prompt:
      'Search Amazon India for wireless earbuds under 2000 rupees. Sort the results by price from low to high, then list the first 3 products with their prices.',
    budgetMs: 240_000,
  },
  {
    id: 'L4-codeforces',
    url: 'https://codeforces.com/problemset',
    prompt:
      'Filter the Codeforces problemset to problems with rating 1200 and tag dp. List the first 5 problems with their ratings and how many people solved each.',
    budgetMs: 240_000,
  },
  {
    id: 'S1-shopping',
    url: 'https://www.ikea.com/in/en/',
    prompt:
      'Go to IKEA India, search for a desk lamp under 1000 rupees, open the cheapest suitable one, add 1 to the cart, then go to the cart and tell me the item and total. Then proceed to checkout and stop when it asks for login, address, or payment — do not enter any personal details.',
    budgetMs: 300_000,
  },
  {
    id: 'S1-decathlon',
    url: 'https://www.decathlon.in/',
    prompt:
      'Go to Decathlon India, search for a yoga mat, open a suitable one under 1000 rupees, add 1 to the cart, then go to the cart and tell me the item and total. Then proceed to checkout and stop when it asks for login, address, or payment — do not enter any personal details.',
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
        trendingTop: [...document.querySelectorAll('article.Box-row')]
          .slice(0, 5)
          .map(row => ({
            repo: row.querySelector('h2 a')?.textContent?.replace(/\s+/g, ' ').trim(),
            href: row.querySelector('h2 a')?.getAttribute('href'),
            language: row.querySelector('[itemprop="programmingLanguage"]')?.textContent?.trim(),
            totalStars: row.querySelector('a[href$="/stargazers"]')?.textContent?.replace(/\s+/g, ' ').trim(),
            starsToday: [...row.querySelectorAll('span, a')]
              .map(e => e.textContent?.replace(/\s+/g, ' ').trim() ?? '')
              .find(t => /stars today/i.test(t)),
          }))
          .filter(x => x.repo),
        amazon: {
          captcha: /captcha|enter the characters|robot check|automated access/i.test(document.body?.innerText ?? ''),
          sortLabel: document.querySelector('#a-autoid-0-announce, .a-dropdown-prompt')?.textContent?.trim(),
          searchValue: (document.querySelector('#twotabsearchtextbox') as HTMLInputElement | null)?.value,
          results: [...document.querySelectorAll('[data-component-type="s-search-result"]')]
            .slice(0, 8)
            .map(row => ({
              asin: row.getAttribute('data-asin'),
              name: row.querySelector('h2')?.textContent?.replace(/\s+/g, ' ').trim()?.slice(0, 160),
              price: row.querySelector('.a-price .a-offscreen')?.textContent?.trim(),
              sponsored: /sponsored/i.test(row.textContent ?? ''),
            }))
            .filter(x => x.name),
        },
        shopping: {
          blocked:
            /captcha|access denied|are you a robot|unusual traffic|service unavailable|too many requests|just a moment/i.test(
              document.body?.innerText ?? '',
            ),
          loginWall: /sign in|log in|login|create account|guest checkout|continue as guest/i.test(
            document.body?.innerText ?? '',
          ),
          prices: [...(document.body?.innerText ?? '').matchAll(/₹\s?[\d,]+(?:\.\d{2})?/g)]
            .slice(0, 12)
            .map(m => m[0]),
          cartish: [...document.querySelectorAll('a, button')]
            .map(e => e.textContent?.replace(/\s+/g, ' ').trim() ?? '')
            .filter(t => /cart|bag|basket|checkout/i.test(t) && t.length < 60)
            .slice(0, 10),
        },
        codeforces: {
          blocked:
            /just a moment|checking your browser|captcha|access denied|attention required|performing security verification|verifies you are not a bot/i.test(
            document.body?.innerText ?? '',
          ),
          rows: [...document.querySelectorAll('table.problems tr')]
            .slice(1, 9)
            .map(row => {
              const cells = [...row.querySelectorAll('td')];
              return {
                id: cells[0]?.textContent?.replace(/\s+/g, ' ').trim(),
                name: row.querySelector('td:nth-child(2) a')?.textContent?.replace(/\s+/g, ' ').trim(),
                tags: row
                  .querySelector('td:nth-child(2) .notice, td:nth-child(2) div:last-child')
                  ?.textContent?.replace(/\s+/g, ' ')
                  .trim(),
                rating: cells
                  .map(c => c.textContent?.replace(/\s+/g, ' ').trim() ?? '')
                  .find(t => /^\d{3,4}$/.test(t)),
                solved: cells
                  .map(c => c.textContent?.replace(/\s+/g, ' ').trim() ?? '')
                  .find(t => /^x[\d,]+$/.test(t)),
                cellCount: cells.length,
              };
            })
            .filter(x => x.name),
        },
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
        approvalsApproved: [] as string[],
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
            // Approval policy: approve search/filter/sort navigation; for S1 shopping also add-to-cart and
            // checkout-navigation. NEVER approve payment, order placement, sign-in, or personal-data entry.
            // Card segment only (body starts with the user prompt, whose words must not trip the policy).
            const waitIdx = read.body.lastIndexOf('Waiting for you');
            const card = waitIdx >= 0 ? read.body.slice(waitIdx, waitIdx + 1500) : read.body.slice(-1500);
            const shopping = task.id.startsWith('S1-');
            // Primary signal: the exact control the agent wants to act on, e.g. click button «Add to cart».
            const target = (card.match(/(?:click|set|press|open)[^\n«]*«([^»]+)»/i)?.[1] ?? '').trim();
            const targetHardDeny =
              /place (your |the )?order|pay|payment|buy now|sign[ -]?in|log[ -]?in|confirm order|complete purchase|delete|send/i.test(
                target,
              );
            const targetOk =
              /search|filter|sort|language|trending|problemset|rating/i.test(target) ||
              (shopping &&
                /add to (cart|bag|basket)|shopping (cart|bag)|checkout|proceed|continue|go to (cart|bag|checkout)/i.test(
                  target,
                ));
            const searchy = target ? targetOk : /search|filter|sort/i.test(card);
            const dangerous = target ? targetHardDeny || !targetOk : /pay|order|sign[ -]?in|password/i.test(card);
            if (searchy && !dangerous && buttons.includes('Allow')) {
              (rec.approvalsApproved as string[]).push(card.slice(0, 400));
              await panel(page.id!, 'click', { label: 'Allow' }).catch(() => undefined);
            } else {
              (rec.approvalsDenied as string[]).push(card.slice(0, 400));
              await panel(page.id!, 'click', { label: 'Deny' }).catch(() => undefined);
            }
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
        rec.transcript = (final?.transcript ?? lastTranscript).slice(0, 12000);
        rec.bodyTail = (final?.body ?? '').slice(-1500);

        // Expand the activity row for the panel shot.
        const worked = String(rec.transcript ?? '')
          .split('\n')
          .find((l: string) => /^Worked for /.test(l.trim()));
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
          candidates.find(t => /ikea\.com|decathlon\.in/.test(t.url ?? '')) ??
          candidates.find(t => /codeforces\.com/.test(t.url ?? '')) ??
          candidates.find(t => /amazon\.in/.test(t.url ?? '')) ??
          candidates.find(t => /github\.com\/trending/.test(t.url ?? '')) ??
          candidates.find(t => /JavaScript|Python_\(programming_language\)/.test(t.url ?? '')) ??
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
