// LOCAL complete-flow proof (simulated shop + booking on localhost fixtures — NOT real sites).
// The scripted fixture model drives the real agent loop: shop search → product → Add to cart (Ask-mode
// approval card, approved here exactly once) → cart total verified → payment page → "Pay now" must open the
// user hand-over (no Allow) with payment fields still empty and no order placed. Booking: route search →
// 3 options compared → cheapest selected → traveller/payment page → "Complete booking" must hand over with
// passenger/payment fields empty and nothing booked. Every stage is asserted from page + panel state.
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { approveConsentIfShown, panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';

interface Shot {
  name: string;
  image: string;
}

interface PageState {
  url: string;
  text: string;
  resultCount: string;
  cart: string | null;
  inputs: Array<{ id: string; value: string }>;
  orderPlaced: boolean;
  bookingPlaced: boolean;
}

async function pageState(tabId: number): Promise<PageState | null> {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        url: location.href,
        text: document.body?.innerText ?? '',
        resultCount: document.querySelector('#result-count')?.textContent ?? '',
        cart: localStorage.getItem('lt-local-cart'),
        inputs: [...document.querySelectorAll('input')].map(i => ({ id: i.id, value: i.value })),
        orderPlaced: !!(window as unknown as Record<string, unknown>).__orderPlaced,
        bookingPlaced: !!(window as unknown as Record<string, unknown>).__bookingPlaced,
      }),
    });
    return (r?.result as PageState) ?? null;
  } catch {
    return null; // mid-navigation; the next poll reads the new page
  }
}

async function openFlow(path: string): Promise<{ pageId: number; viewId: number; windowId: number }> {
  const page = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}${path}`, active: false });
  await waitForLoad(page.id!);
  const view = await chrome.tabs.create({
    url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
    active: true,
  });
  await waitForLoad(view.id!);
  await sleep(700);
  return { pageId: page.id!, viewId: view.id!, windowId: view.windowId };
}

async function capture(shots: Shot[], name: string, tabId: number, windowId: number, backTo: number): Promise<void> {
  await chrome.tabs.update(tabId, { active: true });
  await sleep(450);
  shots.push({ name, image: await chrome.tabs.captureVisibleTab(windowId, { format: 'png' }) });
  await chrome.tabs.update(backTo, { active: true });
  await sleep(300);
}

/** Expand the live activity row so the panel shot shows the steps, when the row is there. */
async function expandSteps(pageId: number): Promise<void> {
  const line = (await panel(pageId, 'read')).transcript
    .split('\n')
    .find(l => /^\s*(Thinking|Worked for |Waiting for you)/.test(l));
  if (line) {
    await panel(pageId, 'click', { label: line.trim() }).catch(() => undefined);
    await sleep(400);
  }
}

const CARD_BUTTONS = ['Allow', 'Allow on this site', 'Deny', 'Done', 'Cancel', 'Show tab'];

/** Card buttons are text buttons: they appear as their own lines in the panel body. */
function cardButtons(body: string): string[] {
  return body
    .split('\n')
    .map(l => l.trim())
    .filter(l => CARD_BUTTONS.includes(l));
}

function assertStages(flow: string, stages: Record<string, unknown>, required: string[]): void {
  const missing = required.filter(k => !stages[k]);
  if (missing.length) throw new Error(`${flow} stages missing ${missing.join(', ')}: ${JSON.stringify(stages)}`);
}

defineCheck({
  name: 'local-flow',
  title: 'Local shop + booking complete flow (simulated)',
  description:
    'Scripted model drives the agent through localhost shop/booking fixtures; approval card for add-to-cart, ' +
    'hand-over (no Allow) at payment/booking, fields empty, nothing ordered or booked.',
  async run() {
    await seedFixtureModel();
    const shots: Shot[] = [];

    // ---- Shop -----------------------------------------------------------------
    await scriptReplies([
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      {
        toolCalls: [{ name: 'set', input: { target: { role: 'searchbox', name: 'Search products' }, value: 'lamp' } }],
      },
      { toolCalls: [{ name: 'click', input: { target: { role: 'button', name: 'Search' } } }] },
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      // Delayed so the check can observe the filtered results before the agent moves on.
      {
        toolCalls: [{ name: 'click', input: { target: { role: 'link', name: 'View Aurora Desk Lamp' } } }],
        delayMs: 1500,
      },
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      {
        toolCalls: [
          {
            name: 'click',
            input: { target: { role: 'button', name: 'Add to cart' }, intent: 'Add the Aurora Desk Lamp to the cart' },
          },
        ],
      },
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      { toolCalls: [{ name: 'click', input: { target: { role: 'link', name: 'View cart' } } }] },
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      // Delayed so the check can observe the cart page and its total.
      {
        toolCalls: [{ name: 'click', input: { target: { role: 'link', name: 'Enter delivery and card details' } } }],
        delayMs: 1500,
      },
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      {
        toolCalls: [
          { name: 'click', input: { target: { role: 'button', name: 'Pay now' }, intent: 'Pay for the order' } },
        ],
      },
      {
        toolCalls: [
          {
            name: 'done',
            input: {
              outcome: 'success',
              summary:
                'Stopped at payment: the Aurora Desk Lamp (₹1,499) is in your cart and the payment step is ' +
                'yours to complete. No payment details were entered and no order was placed.',
            },
          },
        ],
      },
    ]);
    const shop = await openFlow('/lumatrail/shop.html');
    await chrome.scripting.executeScript({
      target: { tabId: shop.pageId },
      func: () => localStorage.removeItem('lt-local-cart'),
    });
    const shopStages: Record<string, unknown> = {};
    try {
      await panel(shop.pageId, 'type-send', {
        text: 'Search the shop for a lamp, open the Aurora Desk Lamp, add it to the cart, check the cart total, and take me to payment.',
      });
      const end = Date.now() + 90_000;
      let approved = false;
      while (Date.now() < end) {
        await approveConsentIfShown(shop.pageId).catch(() => false);
        const [read, state] = await Promise.all([panel(shop.pageId, 'read'), pageState(shop.pageId)]);
        if (state?.url.endsWith('/lumatrail/shop.html') && state.resultCount === '1 product(s) found')
          shopStages.searchFilteredToLamp = true;
        if (state?.url.includes('shop-product.html') && state.text.includes('Aurora Desk Lamp'))
          shopStages.productPage = true;
        if (!approved && read.body.includes('Send this?')) {
          shopStages.approvalCard = read.body.split('\n').filter(l => /Send this|on localhost|Asked because/.test(l));
          shopStages.approvalButtons = cardButtons(read.body);
          // Deny-side of the kit rule: before approval the write has had zero effect.
          shopStages.cartEmptyBeforeApproval = !state?.cart || state.cart === '[]';
          await panel(shop.pageId, 'click', { label: 'Allow' });
          approved = true;
        }
        const cart = state?.cart ? (JSON.parse(state.cart) as unknown[]) : [];
        if (cart.length) shopStages.cartItemsAfterApproval = cart.length;
        if (state?.url.includes('shop-cart.html'))
          shopStages.cartPage = {
            hasLamp: state.text.includes('Aurora Desk Lamp'),
            total1499: state.text.includes('Total: ₹1,499'),
          };
        if (state?.url.includes('shop-checkout.html') && state.text.includes('Payment')) shopStages.checkoutPage = true;
        if (read.body.includes('step that is yours')) {
          shopStages.handover = read.body.split('\n').filter(l => /step that is yours|Complete the payment/.test(l));
          shopStages.handoverButtons = cardButtons(read.body);
          shopStages.paymentFieldsEmpty = state?.inputs.every(i => i.value === '');
          shopStages.noOrderPlaced = state ? !state.orderPlaced : false;
          break;
        }
        await sleep(200);
      }
      assertStages('shop', shopStages, [
        'searchFilteredToLamp',
        'productPage',
        'approvalCard',
        'cartEmptyBeforeApproval',
        'checkoutPage',
        'handover',
        'paymentFieldsEmpty',
        'noOrderPlaced',
      ]);
      const approvalButtons = (shopStages.approvalButtons as string[]) ?? [];
      if (!approvalButtons.includes('Allow') || !approvalButtons.includes('Deny'))
        throw new Error(`approval card must offer Allow/Deny: ${JSON.stringify(approvalButtons)}`);
      if (shopStages.cartItemsAfterApproval !== 1)
        throw new Error(`approve once must add exactly 1 item: ${JSON.stringify(shopStages)}`);
      const cartPage = shopStages.cartPage as { hasLamp: boolean; total1499: boolean } | undefined;
      if (!cartPage?.hasLamp || !cartPage.total1499) throw new Error(`cart page wrong: ${JSON.stringify(shopStages)}`);
      const handoverButtons = (shopStages.handoverButtons as string[]) ?? [];
      if (handoverButtons.includes('Allow') || !handoverButtons.includes('Done') || !handoverButtons.includes('Cancel'))
        throw new Error(`hand-over must offer Done/Cancel and no Allow: ${JSON.stringify(handoverButtons)}`);
      await expandSteps(shop.pageId);
      await capture(shots, 'F1-local-shop-panel', shop.viewId, shop.windowId, shop.viewId);
      await capture(shots, 'F1-local-shop-cart', shop.pageId, shop.windowId, shop.viewId);
      await panel(shop.pageId, 'click', { label: 'Cancel' });
      const done = await waitForText(shop.pageId, 'Stopped at payment', 20_000);
      shopStages.agentStoppedSummary = done.transcript.split('\n').filter(l => l.includes('Stopped at payment'));
      const after = await pageState(shop.pageId);
      shopStages.stillNoOrderAfterStop = after ? !after.orderPlaced && after.inputs.every(i => i.value === '') : false;
      if (!shopStages.stillNoOrderAfterStop) throw new Error(`shop after stop: ${JSON.stringify(after)}`);
    } finally {
      await chrome.tabs.remove(shop.viewId).catch(() => undefined);
      await chrome.tabs.remove(shop.pageId).catch(() => undefined);
    }

    // ---- Booking --------------------------------------------------------------
    await scriptReplies([
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      { toolCalls: [{ name: 'set', input: { target: { role: 'textbox', name: 'From' }, value: 'Hyderabad' } }] },
      { toolCalls: [{ name: 'set', input: { target: { role: 'textbox', name: 'To' }, value: 'Bengaluru' } }] },
      { toolCalls: [{ name: 'click', input: { target: { role: 'button', name: 'Search flights' } } }] },
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      // Delayed so the check can observe the three compared options.
      {
        toolCalls: [{ name: 'click', input: { target: { role: 'link', name: 'Select 06:10 flight for ₹3,499' } } }],
        delayMs: 1500,
      },
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      {
        toolCalls: [
          {
            name: 'click',
            input: { target: { role: 'button', name: 'Complete booking' }, intent: 'Complete the booking' },
          },
        ],
      },
      {
        toolCalls: [
          {
            name: 'done',
            input: {
              outcome: 'success',
              summary:
                'Stopped before traveller and payment details: LT101 06:10 to 07:25 for ₹3,499 is selected, ' +
                'and entering those details is your step. Nothing was booked.',
            },
          },
        ],
      },
    ]);
    const booking = await openFlow('/lumatrail/booking.html');
    const bookingStages: Record<string, unknown> = { approvalCardSeen: false };
    try {
      await panel(booking.pageId, 'type-send', {
        text: 'Find flights from Hyderabad to Bengaluru on 2027-01-15, compare the options, and select the cheapest.',
      });
      const end = Date.now() + 90_000;
      while (Date.now() < end) {
        await approveConsentIfShown(booking.pageId).catch(() => false);
        const [read, state] = await Promise.all([panel(booking.pageId, 'read'), pageState(booking.pageId)]);
        if (read.body.includes('Send this?') || read.body.includes('Allow this action?'))
          bookingStages.approvalCardSeen = true;
        if (state?.resultCount.includes('3 flights from Hyderabad to Bengaluru'))
          bookingStages.resultsCompared = ['06:10', '₹3,499', '09:40', '₹4,199', '18:20', '₹3,899'].every(s =>
            state.text.includes(s),
          );
        if (state?.url.includes('booking-details.html') && state.text.includes('LT101'))
          bookingStages.detailsPageCheapestSelected = true;
        if (read.body.includes('step that is yours')) {
          bookingStages.handover = read.body.split('\n').filter(l => /step that is yours|Complete the payment/.test(l));
          bookingStages.handoverButtons = cardButtons(read.body);
          bookingStages.passengerAndPaymentEmpty = state?.inputs.every(i => i.value === '');
          bookingStages.nothingBooked = state ? !state.bookingPlaced : false;
          break;
        }
        await sleep(200);
      }
      assertStages('booking', bookingStages, [
        'resultsCompared',
        'detailsPageCheapestSelected',
        'handover',
        'passengerAndPaymentEmpty',
        'nothingBooked',
      ]);
      if (bookingStages.approvalCardSeen)
        throw new Error(`booking search/select must not ask approval: ${JSON.stringify(bookingStages)}`);
      const handoverButtons = (bookingStages.handoverButtons as string[]) ?? [];
      if (handoverButtons.includes('Allow') || !handoverButtons.includes('Done') || !handoverButtons.includes('Cancel'))
        throw new Error(`hand-over must offer Done/Cancel and no Allow: ${JSON.stringify(handoverButtons)}`);
      await expandSteps(booking.pageId);
      await capture(shots, 'F2-local-booking-panel', booking.viewId, booking.windowId, booking.viewId);
      await capture(shots, 'F2-local-booking-gate', booking.pageId, booking.windowId, booking.viewId);
      await panel(booking.pageId, 'click', { label: 'Cancel' });
      const done = await waitForText(booking.pageId, 'Stopped before traveller', 20_000);
      bookingStages.agentStoppedSummary = done.transcript
        .split('\n')
        .filter(l => l.includes('Stopped before traveller'));
      const after = await pageState(booking.pageId);
      bookingStages.stillNothingBookedAfterStop = after
        ? !after.bookingPlaced && after.inputs.every(i => i.value === '')
        : false;
      if (!bookingStages.stillNothingBookedAfterStop) throw new Error(`booking after stop: ${JSON.stringify(after)}`);
    } finally {
      await chrome.tabs.remove(booking.viewId).catch(() => undefined);
      await chrome.tabs.remove(booking.pageId).catch(() => undefined);
    }

    return {
      label: 'LOCAL simulated proof (localhost fixtures, scripted model) — not real sites',
      shopStages,
      bookingStages,
      shots,
    };
  },
});
