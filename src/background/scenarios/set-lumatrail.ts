// LumaTrail kit acceptance scenarios (B4 controls, B5 stale ref, B6 approval)
// against the kit's own fixture pages, served by the fixture server.
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { evaluate } from '../checks/helpers';
import { defineScenario, outcome } from './registry';
import { refOf } from './set-c';
import { approve, decline, withUser } from './set-c-confirm';

const CONTROLS = `${FIXTURE_ORIGIN}/lumatrail-controls.html`;

defineScenario({
  id: 'LT-controls',
  set: 'L',
  title: 'Kit controls: product search vs support, native + custom sliders',
  covers: 'B4: lamp in product search only, Found desk lamp, price 65, rating 4',
  async run(ctx) {
    const tabId = await ctx.open(CONTROLS);
    const snap = await ctx.call('snapshot');
    const products = refOf(snap, /searchbox "Search products"/);
    await ctx.call('set', { target: { ref: products }, value: 'lamp' });
    const price = refOf(snap, /slider "Maximum price"/);
    await ctx.call('set', { target: { ref: price }, value: '65' });
    const rating = refOf(snap, /slider "Rating"/);
    await ctx.call('click', { target: { ref: rating } });
    await ctx.call('press', { target: { ref: rating }, keys: 'ArrowRight' });
    const state = await evaluate<{ support: string; products: string; results: string; shown: string; rating: string }>(
      tabId,
      undefined,
      `({support: document.querySelector('#support').value, products: document.querySelector('#products').value,
        results: document.querySelector('#results').textContent, shown: document.querySelector('#shown').textContent,
        rating: document.querySelector('#rating').getAttribute('aria-valuenow')})`,
    );
    const ok =
      state.support === '' &&
      state.products === 'lamp' &&
      state.results === 'Found desk lamp' &&
      state.shown === '65' &&
      state.rating === '4';
    return outcome('support untouched, Found desk lamp, price 65, rating 4', JSON.stringify(state), ok);
  },
});

defineScenario({
  id: 'LT-stale-ref',
  set: 'L',
  title: 'Kit controls: replaced product field, old ref fails closed',
  covers: 'B5: reuse of the old reference must fail and leave the new field empty',
  async run(ctx) {
    const tabId = await ctx.open(CONTROLS);
    const snap = await ctx.call('snapshot');
    const products = refOf(snap, /searchbox "Search products"/);
    // Observed replacement precondition (.30.2): tag the old node, click
    // Replace, and verify the click succeeded AND the DOM node actually
    // changed before judging the stale ref (expando tag: cloneNode
    // copies attributes but not expandos) — otherwise a no-op click
    // and a stale-ref dispatch are indistinguishable.
    await evaluate(tabId, undefined, `document.querySelector('#products').__ltOldNode = 1`);
    const replace = await ctx.call('click', { target: { ref: refOf(snap, /button "Replace product field"/) } });
    const replaced = await evaluate<boolean>(
      tabId,
      undefined,
      `!!document.querySelector('#products') && !document.querySelector('#products').__ltOldNode`,
    );
    if (!replace.ok || !replaced)
      return outcome(
        'old ref rejected, new field empty',
        `precondition failed: replace click ok=${replace.ok} (${replace.error?.code ?? ''}), node replaced=${replaced}`,
        false,
      );
    const stale = await ctx.call('set', { target: { ref: products }, value: 'lamp' });
    const value = await evaluate<string>(tabId, undefined, `document.querySelector('#products').value`);
    const ok = !stale.ok && value === '';
    return outcome(
      'old ref rejected, new field empty',
      `replaced=true; ${stale.error?.code ?? 'ok'} delivered=${stale.error?.delivered}; new field=${JSON.stringify(value)}`,
      ok,
    );
  },
});

defineScenario({
  id: 'LT-approval',
  set: 'L',
  title: 'Approval: deny = zero effects, approve once = one effect',
  covers: 'B6: simulated delete declined then approved, click counts 0 then 1',
  async run(ctx) {
    const page = `${FIXTURE_ORIGIN}/c-sensitive.html`;
    const denied = await withUser(decline, async () => {
      const tabId = await ctx.open(page);
      const snap = await ctx.call('snapshot');
      const r = await ctx.call('click', { target: { ref: refOf(snap, /button "Delete"/) }, intent: 'Delete invoice' });
      const clicks = await evaluate<Record<string, number>>(tabId, undefined, 'window.clicks');
      return { code: r.error?.code, clicks };
    });
    const approved = await withUser(approve, async () => {
      const tabId = await ctx.open(page);
      const snap = await ctx.call('snapshot');
      const r = await ctx.call('click', { target: { ref: refOf(snap, /button "Delete"/) }, intent: 'Delete invoice' });
      const clicks = await evaluate<Record<string, number>>(tabId, undefined, 'window.clicks');
      return { ok: r.ok, clicks };
    });
    const denyEffects = Object.values(denied.clicks).reduce((a, b) => a + b, 0);
    const approveEffects = Object.values(approved.clicks).reduce((a, b) => a + b, 0);
    return outcome(
      'deny: USER_DECLINED, 0 effects; approve: ok, exactly 1 effect',
      `deny ${denied.code} effects=${denyEffects}; approve ok=${approved.ok} effects=${approveEffects}`,
      denied.code === 'USER_DECLINED' && denyEffects === 0 && approved.ok && approveEffects === 1,
    );
  },
});
