// Adaptive browser control (spec §3): virtual dropdown, virtualized long list coverage, canvas/unlabeled notices,
// against the local adaptive fixture. The model-facing evidence is asserted, not just the page state.
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { layer } from '../layer';
import { attach } from '../spike-session';
import { defineCheck } from './registry';
import { assert, evaluate, withTab } from './helpers';

function refFor(snapshot: string | undefined, pattern: RegExp): string {
  const line = snapshot?.split('\n').find(l => pattern.test(l));
  const ref = line && /\[([a-zA-Z]+\d+)\]/.exec(line)?.[1];
  if (!ref) throw new Error(`no line matching ${pattern} in:\n${snapshot}`);
  return ref;
}

defineCheck({
  name: 'adaptive',
  title: 'Adaptive control: virtual dropdown, virtualized list, canvas',
  description:
    'On lumatrail-adaptive.html: the snapshot states canvas and virtualized-list omissions (5 of 60 records), the ' +
    'city dropdown expands to a popup showing 4 of 12 options, choosing City 3 verifies value + closed popup, and ' +
    'scrolling the records container moves the rendered window.',
  async run() {
    const { session } = await layer();
    const out: Record<string, unknown> = {};
    await withTab(`${FIXTURE_ORIGIN}/lumatrail-adaptive.html`, async tab => {
      await attach(tab.tabId);
      const snap = await session.call('snapshot', {});
      assert(snap.ok, `snapshot failed: ${snap.text}`);
      const notices = (snap.data as { notices: string[] }).notices.join('\n');
      assert(/canvas region/.test(notices), `canvas omission not stated: ${notices}`);
      assert(/listbox "Records" shows 5 of 60 records/.test(notices), `records coverage not stated: ${notices}`);
      out.notices = notices.split('\n').filter(n => /canvas|virtualized|no accessible name/.test(n));

      // Virtual dropdown: expand, observe the popup, choose inside it, verify value and closed state.
      const city = refFor(snap.page?.snapshot, /button "Choose city"/);
      const expanded = await session.call('click', { target: { ref: city } });
      assert(expanded.ok, `expand failed: ${expanded.text}`);
      const open = await session.call('snapshot', {});
      assert(open.ok, `open snapshot failed: ${open.text}`);
      const openNotices = (open.data as { notices: string[] }).notices.join('\n');
      assert(/listbox "Cities" shows 4 of 12 records/.test(openNotices), `popup coverage not stated: ${openNotices}`);
      const option = refFor(open.page?.snapshot, /option "City 3"/);
      const chosen = await session.call('click', { target: { ref: option } });
      assert(chosen.ok, `choose failed: ${chosen.text}`);
      const state = await evaluate<{ value: string; expanded: string; hidden: boolean }>(
        tab.tabId,
        undefined,
        `({value: document.querySelector('#city-state').textContent,
           expanded: document.querySelector('#city').getAttribute('aria-expanded'),
           hidden: document.querySelector('#city-list').hidden})`,
      );
      assert(
        state.value === 'City 3' && state.expanded === 'false' && state.hidden,
        `dropdown not verified closed with value: ${JSON.stringify(state)}`,
      );
      out.dropdown = state;

      // Bounded scroll of the virtualized container moves the rendered window; coverage stays stated.
      const before = await session.call('snapshot', {});
      const records = refFor(before.page?.snapshot, /listbox "Records"/);
      const scrolled = await session.call('scroll', { target: { ref: records }, by: { pages: 1 } });
      assert(scrolled.ok, `scroll failed: ${scrolled.text}`);
      const after = await session.call('snapshot', {});
      assert(after.ok, `after-scroll snapshot failed: ${after.text}`);
      const afterNotices = (after.data as { notices: string[] }).notices.join('\n');
      const positions = /listbox "Records" shows 5 of 60 records \(positions (\d+)–(\d+)\)/.exec(afterNotices);
      assert(positions && Number(positions[1]) > 1, `window did not move or coverage lost: ${afterNotices}`);
      out.recordsWindow = positions[0];
    });
    return out;
  },
});
