import { describe, expect, it } from 'vitest';
import { blockedNote, detectBlockedPage } from '../blocked-page';

const cfOutline = [
  'snapshot · tab 1 · rev 4 · 3 refs',
  '<<<page-content abc site=codeforces.com>>>',
  'Just a moment... · https://codeforces.com/problemset · viewport 0–900 of 900 px',
  'heading "codeforces.com"',
  'heading "Verify you are human by completing the action below."',
  '[a1] checkbox "Verify you are human"',
  'text "codeforces.com needs to review the security of your connection before proceeding."',
  'text "Performance & security by Cloudflare"',
  '<<<end-page-content abc>>>',
].join('\n');

describe('detectBlockedPage: positives', () => {
  it('flags a Cloudflare "Just a moment" challenge from title + structure', () => {
    const blocked = detectBlockedPage({
      title: 'Just a moment...',
      url: 'https://codeforces.com/problemset',
      text: cfOutline,
    });
    expect(blocked?.kind).toBe('cloudflare');
    expect(blocked?.signals.join(' ')).toContain('Just a moment');
    expect(blocked?.handoverMessage).toContain('codeforces.com');
  });

  it('flags a Cloudflare challenge URL even with a generic title', () => {
    const blocked = detectBlockedPage({
      title: 'Security verification',
      url: 'https://example.com/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1',
      text: 'heading "Verify you are human"\ntext "Performance & security by Cloudflare"',
    });
    expect(blocked?.kind).toBe('cloudflare');
  });

  it('flags a reCAPTCHA widget with its robot checkbox', () => {
    const blocked = detectBlockedPage({
      title: 'Sign in',
      url: 'https://example.com/login',
      text: [
        'heading "Sign in"',
        '[a1] textbox "Email"',
        '[a2] iframe "reCAPTCHA"',
        '[a3] checkbox "I\'m not a robot"',
        '[a4] button "Continue"',
      ].join('\n'),
    });
    expect(blocked?.kind).toBe('captcha');
    expect(blocked?.handoverMessage).toContain('CAPTCHA');
  });

  it('flags an Amazon-style robot check', () => {
    const blocked = detectBlockedPage({
      title: 'Robot Check',
      url: 'https://www.amazon.in/errors/validateCaptcha',
      text: [
        'heading "Enter the characters you see below"',
        'text "Sorry, we just need to make sure you\'re not a robot. For best results, please make sure your browser is accepting cookies."',
        '[a1] textbox "Type characters"',
        '[a2] button "Continue shopping"',
      ].join('\n'),
    });
    expect(blocked?.kind).toBe('captcha');
  });

  it('flags a 503 rush-hour page', () => {
    const blocked = detectBlockedPage({
      title: '503 - Service Unavailable Error',
      url: 'https://www.amazon.in/dp/example',
      text: [
        'heading "503"',
        'text "Our servers are currently experiencing a rush hour. Please try again later."',
      ].join('\n'),
    });
    expect(blocked?.kind).toBe('rate-limit');
    expect(blocked?.handoverMessage).toContain('rate-limiting');
  });

  it('flags a 429 too-many-requests page read as markdown', () => {
    const blocked = detectBlockedPage({
      title: 'Too Many Requests',
      url: 'https://example.com/api',
      text: '# Too Many Requests\n\nYou have hit the rate limit. Please try again in a few minutes.',
    });
    expect(blocked?.kind).toBe('rate-limit');
  });

  it('flags a captcha that arrives as diff lines, and ignores removed lines', () => {
    const blocked = detectBlockedPage({
      title: 'Sign in',
      url: 'https://example.com/login',
      text: '+ [a2] iframe "reCAPTCHA"\n+ [a3] checkbox "I\'m not a robot"',
    });
    expect(blocked?.kind).toBe('captcha');
    expect(
      detectBlockedPage({
        title: 'Sign in',
        url: 'https://example.com/login',
        text: '- [a2] iframe "reCAPTCHA"\n- [a3] checkbox "I\'m not a robot"\nheading "Welcome back"',
      }),
    ).toBeNull();
  });

  it('flags an access-denied wall', () => {
    const blocked = detectBlockedPage({
      title: 'Access Denied',
      url: 'https://example.com/private',
      text: 'heading "Access Denied"\ntext "You don\'t have permission to access this resource. Reference #18.abc"',
    });
    expect(blocked?.kind).toBe('access-denied');
  });
});

describe('detectBlockedPage: negatives (low false positives)', () => {
  it('does not flag an article about CAPTCHAs and Cloudflare', () => {
    const blocked = detectBlockedPage({
      title: 'The history of the CAPTCHA',
      url: 'https://blog.example.com/captcha-history',
      text: [
        'heading "The history of the CAPTCHA"',
        'heading "Why sites ask you to verify you are human"',
        'text "Just a moment, the page says, while Cloudflare checks your browser. The familiar checkbox — verify you are human — replaced the distorted captcha text of the 2000s."',
        'text "reCAPTCHA and hCaptcha turned the puzzle into a risk score; most users never see a challenge at all."',
        '[a1] link "Read more about Turnstile"',
      ].join('\n'),
    });
    expect(blocked).toBeNull();
  });

  it('does not flag a long article about 503 errors', () => {
    const body =
      'text "When a server answers 503 Service Unavailable, clients should try again later with backoff. '.repeat(80) +
      '"';
    const blocked = detectBlockedPage({
      title: 'Understanding 503 Service Unavailable errors',
      url: 'https://blog.example.com/503',
      text: `heading "What is a 503 error?"\n${body}`,
    });
    expect(blocked).toBeNull();
  });

  it('does not flag a normal page with a "Just a moment" section heading', () => {
    const blocked = detectBlockedPage({
      title: 'Checkout — Example Store',
      url: 'https://shop.example.com/checkout',
      text: [
        'heading "Checkout"',
        'heading "Just a moment"',
        'text "Your order is being prepared. This page is protected by reCAPTCHA."',
        '[a1] button "Pay"',
      ].join('\n'),
    });
    expect(blocked).toBeNull();
  });

  it('does not flag an ordinary login page that mentions a captcha in the footer', () => {
    const blocked = detectBlockedPage({
      title: 'Sign in',
      url: 'https://example.com/login',
      text: [
        'heading "Sign in"',
        '[a1] textbox "Email"',
        '[a2] textbox "Password"',
        '[a3] button "Continue"',
        'text "Protected by reCAPTCHA; the captcha only appears after repeated failures."',
      ].join('\n'),
    });
    expect(blocked).toBeNull();
  });

  it('does not flag a normal article or product page', () => {
    expect(
      detectBlockedPage({
        title: 'Widget — Example Store',
        url: 'https://shop.example.com/widget',
        text: 'heading "Widget"\ntext "In stock. Ships tomorrow."\n[a1] button "Add to cart"',
      }),
    ).toBeNull();
    expect(detectBlockedPage({ title: '', text: '' })).toBeNull();
  });
});

describe('blockedNote', () => {
  it('tells the model not to retry after a cancel or a still-blocked hand-over', () => {
    const blocked = detectBlockedPage({ title: 'Just a moment...', url: 'https://x.example/', text: cfOutline })!;
    expect(blockedNote(blocked, 'cancelled')).toContain('Do not try to get past it another way');
    expect(blockedNote(blocked, 'still-blocked')).toContain('Do not retry against it');
    expect(blockedNote(blocked, 'given-back')).toContain('Observe the page before acting');
    expect(blockedNote(blocked, 'budget')).toContain('budget is spent');
  });
});
