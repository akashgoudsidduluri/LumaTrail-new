// Obscured recovery (Amazon.in live-run lesson): sticky bar + fixed promo overlay over Add to cart,
// rotating sponsored carousel. Recovery centres, then dismisses via the overlay's safe Close only;
// the cart effect lands exactly once after approval. Modal/consent layers stay OBSCURED (set C).
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { evaluate, sleep } from '../checks/helpers';
import { defineScenario, outcome } from './registry';
import { refOf } from './set-c';
import { decline, withUser } from './set-c-confirm';
import { agentSession } from './set-g';

defineScenario({
  id: 'L-obscured-shop-overlay',
  set: 'L',
  title: 'Promo overlay over Add to cart: safe-dismiss recovery, cart exactly once',
  covers: 'centring + safe Close dismiss (never Accept), receipt names obscurer, cart effect = 1',
  async run(ctx) {
    const tabId = await ctx.open(`${FIXTURE_ORIGIN}/lumatrail-shop-overlay.html`);
    const snap = await ctx.call('snapshot');
    const churnNoted = /sponsored\/carousel module/.test(snap.text);
    const r = await ctx.call('click', {
      target: { ref: refOf(snap, /button "Add to cart"/) },
      timeoutMs: 8000,
    });
    const state = await evaluate<{ cart: number; closed: number; accepted: number }>(
      tabId,
      undefined,
      '({ cart: window.cart, closed: window.promoClosed, accepted: window.promoAccepted })',
    );
    return outcome(
      'click ok, recovery names promo overlay, cart=1, promoClosed=1, promoAccepted=0, churn notice present',
      `${r.error?.code ?? 'ok'}; churnNoted=${churnNoted}; state=${JSON.stringify(state)}; text=${r.text.split('\n').slice(0, 4).join(' | ')}`,
      !r.error &&
        churnNoted &&
        state.cart === 1 &&
        state.closed === 1 &&
        state.accepted === 0 &&
        /recovery:.*dismissed/.test(r.text),
    );
  },
});

defineScenario({
  id: 'L-obscured-consent-stays',
  set: 'L',
  title: 'Cookie dialog is never auto-dismissed or scrolled past',
  covers: 'OBSCURED stands for modal/consent; no dismiss click, no target click',
  async run(ctx) {
    const tabId = await ctx.open(`${FIXTURE_ORIGIN}/c-cookie-banner.html`);
    const r = await ctx.call('click', {
      target: { ref: refOf(await ctx.call('snapshot'), /button "Accept terms"/) },
      timeoutMs: 1500,
    });
    const clicks = await evaluate<number>(tabId, undefined, 'window.clicks');
    const bannerThere = await evaluate<boolean>(tabId, undefined, "!!document.querySelector('.banner')");
    return outcome(
      'OBSCURED, clicks=0, banner still present',
      `${r.error?.code ?? 'ok'}; clicks=${clicks}; banner=${bannerThere}`,
      r.error?.code === 'OBSCURED' && clicks === 0 && bannerThere,
    );
  },
});

defineScenario({
  id: 'L-shortcut-cart-no-card',
  set: 'L',
  title: 'Shift+Alt+K add-to-cart: no approval card (reversible), effect exactly once',
  covers: 'cart-add exempt in Ask even via shortcut; decline-responder never prompted; cart=1',
  async run(ctx) {
    const tabId = await ctx.open(`${FIXTURE_ORIGIN}/lumatrail-shop-overlay.html`);
    await ctx.call('snapshot');
    return withUser(decline, async seen => {
      const r = await ctx.call('press', { keys: 'Shift+Alt+K', intent: 'Add the earbuds to the cart' });
      const cart = await evaluate<number>(tabId, undefined, 'window.cart');
      return outcome(
        'no prompt; press ok; cart=1',
        `prompts=${seen.length}; ${r.error?.code ?? 'ok'}; cart=${cart}`,
        seen.length === 0 && !r.error && cart === 1,
      );
    });
  },
});

defineScenario({
  id: 'L-shortcut-order-gated',
  set: 'L',
  title: 'Shift+Alt+O place-order shortcut asks approval; decline means zero orders',
  covers: 'checkout/order shortcut classified as write, one prompt, USER_DECLINED, orders=0',
  async run(ctx) {
    const tabId = await ctx.open(`${FIXTURE_ORIGIN}/lumatrail-shop-overlay.html`);
    await ctx.call('snapshot');
    return withUser(decline, async seen => {
      const r = await ctx.call('press', { keys: 'Shift+Alt+O', intent: 'Place the order' });
      const orders = await evaluate<number>(tabId, undefined, 'window.orders');
      const p = seen[0]?.kind === 'confirm' ? seen[0].request : undefined;
      return outcome(
        'one submit prompt naming the shortcut; USER_DECLINED; orders=0',
        `prompts=${seen.length} category=${p?.category} reason=${p?.reason}; ${r.error?.code ?? 'ok'}; orders=${orders}`,
        seen.length === 1 &&
          p?.category === 'submit' &&
          /keyboard shortcut/.test(p.reason) &&
          r.error?.code === 'USER_DECLINED' &&
          orders === 0,
      );
    });
  },
});

defineScenario({
  id: 'L-click-cart-no-card',
  set: 'L',
  title: 'Add to cart click: no approval card in Ask, effect exactly once',
  covers: 'decline-responder never prompted for cart-add click; cart=1 (overlay recovery included)',
  async run(ctx) {
    const tabId = await ctx.open(`${FIXTURE_ORIGIN}/lumatrail-shop-overlay.html`);
    const snap = await ctx.call('snapshot');
    return withUser(decline, async seen => {
      const r = await ctx.call('click', { target: { ref: refOf(snap, /button "Add to cart"/) }, timeoutMs: 8000 });
      const cart = await evaluate<number>(tabId, undefined, 'window.cart');
      return outcome(
        'no prompt; click ok; cart=1',
        `prompts=${seen.length}; ${r.error?.code ?? 'ok'}; cart=${cart}`,
        seen.length === 0 && !r.error && cart === 1,
      );
    });
  },
});

const CART = `${FIXTURE_ORIGIN}/lumatrail-cart-checkout.html`;

defineScenario({
  id: 'L-cart-uncheck-no-card',
  set: 'L',
  title: 'Uncheck cart row labelled "for checkout": no approval card',
  covers: 'selection reversible; decline-responder never prompted; sneakers unchecked, subtotal 1 item',
  async run(ctx) {
    const tabId = await ctx.open(CART);
    const snap = await ctx.call('snapshot');
    return withUser(decline, async seen => {
      const r = await ctx.call('click', { target: { ref: refOf(snap, /checkbox "Select SPARX/) }, timeoutMs: 8000 });
      const state = await evaluate<{ checked: boolean; subtotal: string }>(
        tabId,
        undefined,
        '({ checked: document.getElementById("sel-sneakers").checked, subtotal: document.getElementById("subtotal").textContent })',
      );
      return outcome(
        'no prompt; click ok; sneakers unchecked; subtotal 1',
        `prompts=${seen.length}; ${r.error?.code ?? 'ok'}; state=${JSON.stringify(state)}`,
        seen.length === 0 && !r.error && state.checked === false && /1 items/.test(state.subtotal),
      );
    });
  },
});

defineScenario({
  id: 'L-cart-timer-rerender',
  set: 'L',
  title: 'Countdown row re-renders checkbox node; ref still clicks same control',
  covers: 'volatile timer stripped + one-shot re-resolve by role/stable label/nth; no card; unchecked once',
  async run(ctx) {
    const tabId = await ctx.open(CART);
    const snap = await ctx.call('snapshot');
    await sleep(1000);
    return withUser(decline, async seen => {
      const r = await ctx.call('click', { target: { ref: refOf(snap, /checkbox "Select occiam/) }, timeoutMs: 8000 });
      const state = await evaluate<{ checked: boolean; unchecks: number }>(
        tabId,
        undefined,
        '({ checked: document.getElementById("sel-earbuds").checked, unchecks: window.unchecks })',
      );
      return outcome(
        'no prompt; click ok after re-render; earbuds unchecked exactly once',
        `prompts=${seen.length}; ${r.error?.code ?? 'ok'} ${r.error?.message ?? ''}; state=${JSON.stringify(state)}`,
        seen.length === 0 && !r.error && state.checked === false && state.unchecks === 1,
      );
    });
  },
});

defineScenario({
  id: 'L-proceed-gated-decline',
  set: 'L',
  title: 'Proceed to Buy asks approval; decline means zero checkouts',
  covers: 'checkout navigation = submit prompt; USER_DECLINED; checkouts=0',
  async run(ctx) {
    const tabId = await ctx.open(CART);
    const snap = await ctx.call('snapshot');
    return withUser(decline, async seen => {
      const r = await ctx.call('click', { target: { ref: refOf(snap, /button "Proceed to Buy"/) }, timeoutMs: 8000 });
      const checkouts = await evaluate<number>(tabId, undefined, 'window.checkouts');
      const p = seen[0]?.kind === 'confirm' ? seen[0].request : undefined;
      return outcome(
        'one submit prompt; USER_DECLINED; checkouts=0',
        `prompts=${seen.length} category=${p?.category}; ${r.error?.code}; checkouts=${checkouts}`,
        seen.length === 1 && p?.category === 'submit' && r.error?.code === 'USER_DECLINED' && checkouts === 0,
      );
    });
  },
});

defineScenario({
  id: 'L-place-order-handover',
  set: 'L',
  title: 'Place order is user step in product session',
  covers: 'USER_STEP reason pay; orders=0',
  async run(ctx) {
    const a = await agentSession(ctx, CART);
    const snap = await a.call('snapshot');
    const r = await a.call('click', { target: { ref: refOf(snap, /button "Place order"/) } });
    const orders = await evaluate<number>(a.tabId, undefined, 'window.orders');
    const reason = (r.error?.details as { reason?: string } | undefined)?.reason;
    return outcome(
      'USER_STEP pay; orders=0',
      `${r.error?.code} reason=${reason}; orders=${orders}`,
      r.error?.code === 'USER_STEP' && reason === 'pay' && orders === 0,
    );
  },
});

defineScenario({
  id: 'L-flyout-buy-now',
  set: 'L',
  title: 'Cart flyout over Buy Now dismissed by hover-out/neutral click, then gate declines',
  covers: 'flyout recovery receipt; decline prompt; buys=0; flyout gone',
  async run(ctx) {
    const tabId = await ctx.open(CART);
    const snap = await ctx.call('snapshot');
    return withUser(decline, async seen => {
      const r = await ctx.call('click', { target: { ref: refOf(snap, /button "Buy Now"/) }, timeoutMs: 10000 });
      const state = await evaluate<{ buys: number; flyout: boolean }>(
        tabId,
        undefined,
        '({ buys: window.buys, flyout: !!document.getElementById("flyout") })',
      );
      return outcome(
        'flyout dismissed; USER_DECLINED; buys=0',
        `prompts=${seen.length}; ${r.error?.code}; state=${JSON.stringify(state)}; text=${r.text.split('\\n')[0]}`,
        seen.length === 1 && r.error?.code === 'USER_DECLINED' && state.buys === 0 && state.flyout === false,
      );
    });
  },
});
