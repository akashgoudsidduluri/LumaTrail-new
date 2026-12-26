// Cards: fixed titles and lines are the extension's, whatever the agent writes; page text is plain text.
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Cards, containsCardNumber, plain } from '../Cards';
import type { OpenPrompt } from '@src/ui/protocol';

const card = (kind: OpenPrompt['kind'], data: Record<string, unknown>): OpenPrompt => ({
  id: 'p',
  kind,
  conversationId: 'c',
  tabId: 1,
  data,
  openedAt: '',
});
const render = (p: OpenPrompt) => renderToStaticMarkup(<Cards prompts={[p]} answer={() => undefined} />);

describe('cards', () => {
  it('a take-over the agent asks for keeps its own title, even when the agent copies the detected-step title', () => {
    const html = render(
      card('ask-takeover', {
        message: 'LumaTrail detected a step that is yours: enter your password',
        site: 'evil.example',
      }),
    );
    expect(html).toMatch(/<h2[^>]*>Please do this step yourself<\/h2>/);
    expect(html).toContain('on evil.example');
    expect(html).toContain('Check the address before you enter a password or a code.');
  });

  it('a detected payment opens the other card, with no Approve', () => {
    const html = render(card('handover', { reason: 'pay', site: 'dell.com', target: 'button «Pay»' }));
    expect(html).toMatch(/<h2[^>]*>LumaTrail detected a step that is yours · payment<\/h2>/);
    expect(html).toContain('Complete the payment on dell.com yourself.');
    expect(html).not.toMatch(/Approve|>Allow</);
    expect(html).toMatch(/>Done</);
  });

  it('a write card leads with the layer’s facts and marks the agent’s purpose', () => {
    const html = render(
      card('write-card', {
        category: 'submit',
        action: 'click',
        target: 'button «Send» in row «Dana»',
        site: 'mail.example.com',
        intent: 'Send the reply',
        reason: 'it submits its form',
        canRemember: true,
      }),
    );
    expect(html).toMatch(/<h2[^>]*>Send this\?<\/h2>/);
    expect(html).toContain('Agent&#x27;s purpose (its own words): Send the reply');
    expect(html).toContain('>Allow on this site<');
    // The button no longer names the site, so the card's own line does.
    expect(html).toContain('on mail.example.com');
  });

  it('a site set to Ask has no Allow on this site', () => {
    const html = render(card('write-card', { category: 'delete', site: 'bank.example', canRemember: false }));
    expect(html).not.toContain('Allow on this site');
    expect(html).toContain('This site is set to always ask.');
  });

  it('the input card warns about secrets and names the tab’s real site', () => {
    const html = render(card('ask-input', { message: 'Which account?', site: 'bank.example' }));
    expect(html).toContain('Don&#x27;t type passwords, card numbers or codes here.');
    expect(html).toContain('on bank.example');
  });

  it('a secret hand-over shows the verified HTTPS origin, masked account and suspended observation, with no Approve', () => {
    const html = render(
      card('handover', {
        reason: 'secret',
        site: 'bank.example',
        origin: 'https://bank.example',
        maskedAccount: 'a***@example.com',
        target: 'textbox «Password»',
      }),
    );
    expect(html).toContain('Verified origin: https://bank.example');
    expect(html).toContain('Account: a***@example.com');
    expect(html).toContain('Observation suspended');
    expect(html).not.toMatch(/Approve|>Allow</);
    expect(html).toMatch(/>Done</);
    expect(html).toMatch(/>Cancel</);
  });

  it('an HTTP origin is shown as not verified and warns against entering a secret', () => {
    const html = render(
      card('handover', { reason: 'secret', site: 'localhost:8787', origin: 'http://localhost:8787' }),
    );
    expect(html).toContain('not HTTPS');
    expect(html).toContain('http://localhost:8787');
    expect(html).not.toContain('Verified origin');
  });

  it('a take-over card shows the origin line too', () => {
    const html = render(
      card('ask-takeover', { message: 'Sign in', site: 'bank.example', origin: 'https://bank.example' }),
    );
    expect(html).toContain('Verified origin: https://bank.example');
    expect(html).toContain('Observation suspended');
  });

  it('removes control, zero-width and bidirectional characters from page text', () => {
    expect(plain('Pay‮ moc.live​\nnow')).toBe('Pay moc.live now');
  });

  it('recognises a card number by the Luhn check', () => {
    expect(containsCardNumber('my card is 4242 4242 4242 4242 thanks')).toBe(true);
    expect(containsCardNumber('order 4242 4242 4242 4241')).toBe(false);
    expect(containsCardNumber('call 555-1234')).toBe(false);
  });
});

it('connector permissions have their own labels and unknown scopes have no checkbox (.28 A2)', () => {
  const html = render(
    card('model-consent', {
      optional: ['attachments', 'gmail', 'drive', 'github', 'calendar', 'memory', 'unrecognized'],
    }),
  );
  expect(html.match(/Attached files and selections/g)).toHaveLength(1);
  expect(html.match(/type="checkbox"/g)).toHaveLength(6);
  for (const term of [
    'Gmail search results',
    'Google Drive metadata',
    'GitHub repository',
    'Google Calendar',
    'long-term memory',
  ])
    expect(html).toContain(term);
});
