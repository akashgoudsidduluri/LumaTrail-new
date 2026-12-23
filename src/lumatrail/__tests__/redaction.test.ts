import { describe, expect, it } from 'vitest';
import { redactMessages, redactText } from '../redaction';

describe('redactText kinds', () => {
  it('redacts email addresses', () => {
    const { text, redactions } = redactText('mail me at akash.goud+test@example.co.in please');
    expect(text).toBe('mail me at [redacted:email] please');
    expect(redactions).toEqual([{ kind: 'email', count: 1 }]);
  });

  it('redacts international and Indian phone numbers', () => {
    expect(redactText('call +1 415-555-0132 now').text).toBe('call [redacted:phone] now');
    expect(redactText('call +91 98765 43210 now').text).toBe('call [redacted:phone] now');
    expect(redactText('call 9876543210 now').text).toBe('call [redacted:phone] now');
    expect(redactText('call 098765 43210 now').text).toBe('call [redacted:phone] now');
  });

  it('redacts labelled one-time codes, both orders', () => {
    expect(redactText('Your OTP is 482910. Do not share.').text).toBe('Your OTP is [redacted:otp]. Do not share.');
    expect(redactText('verification code: 123456').text).toBe('verification code: [redacted:otp]');
    expect(redactText('482910 is your OTP for login').text).toBe('[redacted:otp] is your OTP for login');
  });

  it('redacts password assignments', () => {
    expect(redactText('password=hunter2secret').text).toBe('password=[redacted:password]');
    expect(redactText('passwd: "correct horse"').text).toBe('passwd=[redacted:password]');
  });

  it('redacts Luhn-valid card numbers, grouped or plain', () => {
    expect(redactText('card 4111 1111 1111 1111 end').text).toBe('card [redacted:card] end');
    expect(redactText('card 4111111111111111 end').text).toBe('card [redacted:card] end');
    expect(redactText('amex 3782 822463 10005 end').text).toBe('amex [redacted:card] end');
  });

  it('redacts API-key-looking tokens and bearer credentials', () => {
    expect(redactText('key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789').text).not.toContain('sk-proj');
    expect(redactText('Authorization: Bearer abcDEF1234567890.token').text).toBe(
      'Authorization: Bearer [redacted:api-key]',
    );
    expect(redactText('api_key=supersecretvalue').text).toBe('api_key= [redacted:api-key]');
  });

  it('counts multiple redactions per kind', () => {
    const { redactions } = redactText('a@example.com and b@example.org, OTP 111222, otp: 333444');
    expect(redactions).toContainEqual({ kind: 'email', count: 2 });
    expect(redactions).toContainEqual({ kind: 'otp', count: 2 });
  });
});

describe('redactText leaves ordinary numbers alone', () => {
  it('does not redact prices, dates, years, quantities or unlabelled codes', () => {
    const samples = [
      'The desk lamp costs ₹1,299 and the rating is 4.5',
      'Price $49.99, total 1299.00, quantity 3',
      'Deadline is Friday 2026-12-25 at 16:00 UTC',
      'Order 123456 placed in 2026, 2 of 4 rows overdue, sum 11',
      'Native price 65 and custom rating 4',
      'A 16-digit non-card number 1234 5678 9012 3456 stays', // not Luhn-valid
      'Reference 1234567890 is not a mobile number', // 10 digits, not 6-9 start
    ];
    for (const sample of samples) {
      const { text, redactions } = redactText(sample);
      expect(text).toBe(sample);
      expect(redactions).toEqual([]);
    }
  });
});

describe('canaries never survive redaction (P1/B10)', () => {
  it('removes every seeded canary from a mixed blob', () => {
    const canaries = [
      'canary.user@example.com',
      '+91 98765 43210',
      '482910',
      'canary-password-value',
      '4111 1111 1111 1111',
      'sk-canaryabcdefghijklmnopqrstuvwxyz0123',
    ];
    const blob =
      `email canary.user@example.com phone +91 98765 43210 OTP is 482910 ` +
      `password=canary-password-value card 4111 1111 1111 1111 key sk-canaryabcdefghijklmnopqrstuvwxyz0123`;
    const { text } = redactText(blob);
    for (const canary of canaries) expect(text).not.toContain(canary);
  });
});

describe('redactMessages (history resend)', () => {
  it('redacts string and part content without mutating the input', () => {
    const messages = [
      { role: 'user', content: 'my email is a@example.com and OTP 482910' },
      { role: 'assistant', content: [{ type: 'text', text: 'noted, password=hunter2' }, { type: 'image' }] },
    ];
    const { messages: out, redactions } = redactMessages(messages);
    expect(out[0]?.content).toBe('my email is [redacted:email] and OTP [redacted:otp]');
    const parts = out[1]?.content as { type: string; text?: string }[];
    expect(parts[0]?.text).toBe('noted, password=[redacted:password]');
    expect(parts[1]).toEqual({ type: 'image' });
    expect(messages[0]?.content).toContain('a@example.com');
    expect(redactions).toContainEqual({ kind: 'email', count: 1 });
    expect(redactions).toContainEqual({ kind: 'otp', count: 1 });
    expect(redactions).toContainEqual({ kind: 'password', count: 1 });
  });
});
