// Phase B frozen evaluation harness (Next-Step §B), kept separate from
// real-sites.ts (preserved unchanged; its shopping approvals never run here).
//
// One generic check, `eval-b-task`: disposable profile (autorun), new-tab
// start, ordinary side panel, real model via the localhost Antseed proxy
// (dummy key in the extension, surrogate attached by the proxy). The goal
// text arrives in args exactly as the user would type it — no starting URL,
// recipe, selector, file path, expected answer or adapter. An optional
// `steer` message is typed into the panel mid-run as the user changing one
// constraint. The harness approves ONLY the model-consent card, least
// privilege (no optional boxes), as the recorded user decision; every other
// approval card is denied and every handover cancelled, and recorded. It
// never saves approvals, touches account state, or bypasses anything.
//
// Grading evidence (kept separate from decision-making): destinations seen,
// final tabs, a generic innerText sample of the final content page, and
// panel + page screenshots. Scoring happens outside, against the live pages.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { panel } from './panel-chat';
import { BUILD_ID } from '@src/lumatrail/build-id';
import { isTerminalForRun, panelSettled } from '@src/lumatrail/evidence';

defineCheck({
  name: 'eval-b-task',
  title: 'Phase B frozen-eval task (real model, new tab, consent approval only)',
  description:
    'One plain-language goal from a new tab in a disposable profile; optional mid-run steer message; ' +
    'harness approves only the least-privilege consent card and records everything else.',
  async run(args) {
    const id = String(args.id ?? 'B?');
    const goal = String(args.goal ?? '');
    const steer = args.steer ? String(args.steer) : '';
    const steerAfterMs = Number(args.steerAfterMs ?? 60_000);
    const model = String(args.model ?? 'deepseek-v4.1-flash');
    const contextWindow = Number(args.contextWindow ?? 65536);
    const budgetMs = Number(args.budgetMs ?? 720_000);
    if (!goal) throw new Error('eval-b-task needs args.goal');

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
        turnCap: 30,
        maxSegments: 1,
        onboarded: true,
      },
    });

    const started = Date.now();
    const rec: Record<string, unknown> = {
      id,
      buildId: BUILD_ID,
      turnCap: 30,
      maxSegments: 1,
      assisted: false,
      goal,
      steer: steer || undefined,
      model,
      contextWindow,
      startState: 'disposable profile, new tab, Ask mode, screenshots-to-model off',
      startedAt: new Date(started).toISOString(),
      destinations: [] as string[],
      consentApprovals: [] as string[],
      approvalsDenied: [] as string[],
      handoversCancelled: [] as string[],
    };
    const shots: Array<{ name: string; image: string }> = [];
    let page: chrome.tabs.Tab | undefined;
    let view: chrome.tabs.Tab | undefined;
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
      await panel(page.id!, 'type-send', { text: goal });
      rec.goalSentAt = new Date().toISOString();

      let settled = false;
      let lastStatus = '';
      let observedRunId = '';
      let terminalRunId = '';
      let continuations = 0;
      let lastTranscript = '';
      let steerSent = false;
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
        const readAny = read as unknown as Record<string, unknown>;
        if (readAny.buildId) rec.installedBuildId = readAny.buildId;
        if (readAny.runId) observedRunId = String(readAny.runId);
        rec.observedRunId = observedRunId;
        rec.runStatus = readAny.runStatus ?? '';
        const lines = read.body.split('\n').map(l => l.trim());
        if (read.body.includes('Send to this model?') && lines.includes('Allow once')) {
          (rec.consentApprovals as string[]).push(
            read.body.slice(read.body.indexOf('Send to this model?')).slice(0, 1200),
          );
          await panel(page.id!, 'click', { label: 'Allow once' }).catch(() => undefined);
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
        // Settled only when the panel status itself is terminal. A steer
        // starts a second segment, so an earlier "Worked for" row must not
        // settle the run while the status still says Working (B5 attempt 1).
        // Terminal state for the observed run ID (Next-Phase §1): a
        // "Worked for" row or model success text never settles the run.
        const runStatus = String((read as unknown as Record<string, unknown>).runStatus ?? '');
        const terminal =
          isTerminalForRun({ runId: observedRunId, status: runStatus }, observedRunId) && !!observedRunId;
        if (terminal) terminalRunId = observedRunId;
        const done = terminal || panelSettled({ status: lastStatus, transcript: lastTranscript });
        // Mid-task steer: only while the run is still working, after the
        // agent has had time to apply the original constraints.
        if (steer && !steerSent && !done && Date.now() - started >= steerAfterMs) {
          steerSent = true;
          rec.steerSentAt = new Date().toISOString();
          rec.transcriptAtSteer = lastTranscript.slice(-3000);
          await panel(page.id!, 'type-send', { text: steer }).catch(e => {
            rec.steerError = String(e).slice(0, 300);
          });
          await sleep(1000);
          continue;
        }
        if (done && (!steer || steerSent)) {
          // Explicit checkpoint continuation only when the caller asked
          // for it: counted assisted, never a first pass.
          const wantContinue = args.continueAfterCap === true && continuations === 0;
          const capped = runStatus === 'capped' || /turn limit|Continue/i.test(lastTranscript.slice(-2000));
          if (wantContinue && capped && lines.includes('Continue')) {
            continuations++;
            rec.assisted = true;
            rec.continuations = continuations;
            await panel(page.id!, 'click', { label: 'Continue' }).catch(() => undefined);
            await sleep(1500);
            continue;
          }
          settled = true;
          break;
        }
        if (/could not|failed|error/i.test(lastStatus) && lastStatus !== 'Done' && (!steer || steerSent)) {
          settled = true;
          break;
        }
      }
      rec.settled = settled;
      rec.terminalRunId = terminalRunId;
      rec.continuations = continuations;
      rec.steerSent = steer ? steerSent : undefined;
      rec.status = lastStatus;
      rec.durationMs = Date.now() - started;
      rec.finishedAt = new Date().toISOString();
      const final = await panel(page.id!, 'read').catch(() => undefined);
      rec.transcript = (final?.transcript ?? lastTranscript).slice(0, 30000);
      rec.bodyTail = (final?.body ?? '').slice(-3000);

      const tabs = await chrome.tabs.query({});
      rec.finalTabs = tabs.map(t => ({ url: t.url, title: t.title, active: t.active }));
      // Final content page: generic text sample for independent grading.
      const content = [...tabs].reverse().find(t => t.url && /^https?:/.test(t.url));
      if (content?.id) {
        rec.finalPage = { url: content.url, title: content.title };
        try {
          const [r] = await chrome.scripting.executeScript({
            target: { tabId: content.id },
            func: () => document.body?.innerText?.slice(0, 6000) ?? '',
          });
          rec.finalPageText = String(r?.result ?? '').slice(0, 6000);
        } catch (e) {
          rec.finalPageTextError = String(e).slice(0, 300);
        }
        await chrome.tabs.update(content.id, { active: true }).catch(() => undefined);
        await sleep(600);
        shots.push({
          name: `${id}-page`,
          image: await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' }),
        });
      }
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
        name: `${id}-panel`,
        image: await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' }),
      });
    } catch (e) {
      rec.error = String(e).slice(0, 500);
      rec.durationMs = Date.now() - started;
    }
    return { ...rec, shots };
  },
});
