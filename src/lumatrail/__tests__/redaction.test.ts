import { describe, expect, it } from 'vitest';
import { containsCredential, redactCredentials, redactMessages, redactText } from '../redaction';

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

describe('configured provider key in prose (.30.4 P2-05)', () => {
  it('preview redaction matches dispatch for custom provider keys', () => {
    for (const text of [
      'my provider key is lt-configured-key-12345',
      'the configured key: lt-configured-key-12345',
      'custom key = lt-configured-key-12345',
    ]) {
      expect(containsCredential(text), text).toBe(true);
      expect(redactCredentials(text).text).not.toContain('lt-configured-key-12345');
    }
  });
});

describe('preview equals outbound (.30.5 P2-02)', () => {
  it('outboundPreview is a fixed point and keeps contact data', async () => {
    const { outboundPreview } = await import('../redaction');
    const preview = outboundPreview('mail a@example.com, my provider key is lt-secret-12345 please');
    expect(preview.text).toContain('a@example.com');
    expect(preview.text).not.toContain('lt-secret-12345');
    expect(preview.text).toContain('[redacted:api-key]');
    // Worker/agent re-redaction cannot change the approved text.
    expect(redactCredentials(preview.text).text).toBe(preview.text);
    expect(outboundPreview(preview.text).text).toBe(preview.text);
  });
  it('an existing redaction marker is not a credential and is never stripped', async () => {
    const { outboundPreview } = await import('../redaction');
    const text = 'my key is [redacted:api-key] and password=[redacted:password]';
    expect(containsCredential(text)).toBe(false);
    expect(outboundPreview(text).text).toBe(text);
  });
});

describe('.30.8 P0-19 canary corpus', () => {
  const canaries: Array<[string, string]> = [
    ['my passphrase is correct horse battery staple', 'battery'],
    ['PIN is 4829', '4829'],
    ['CVV 123', '123'],
    ['token=abc123secret', 'abc123secret'],
    ['refresh_token=abc123secret', 'abc123secret'],
    ['auth_token: abc123secret', 'abc123secret'],
    ['client_secret=abc123secret', 'abc123secret'],
    ['session=abc123secret', 'abc123secret'],
    ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['Cookie: sessionid=abc123secret', 'abc123secret'],
    ['ghp_1234567890abcdef', 'ghp_1234567890abcdef'],
    ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart', 'eyJhbGciOiJIUzI1NiJ9'],
    ['https://x.example/cb?session_id=abc123secret&next=/home', 'abc123secret'],
    ['card 4111.1111.1111.1111', '4111.1111'],
    ['my secret is hunter2value', 'hunter2value'],
    ['private key: abc123secret', 'abc123secret'],
    ['seed phrase: alpha bravo charlie delta', 'bravo'],
    ['recovery code 123456', '123456'],
    ['2FA code 123456', '123456'],
    ['login code is 123456', '123456'],
  ];
  it.each(canaries)('redacts %s', (text, secret) => {
    expect(redactCredentials(text).text).not.toContain(secret);
  });
  it('ordinary prices/dates survive', () => {
    const text = 'Price ₹4,999 on 12 Dec 2026, order 123456, quantity 3';
    expect(redactCredentials(text).text).toContain('4,999');
    expect(redactCredentials(text).text).toContain('12 Dec 2026');
  });
});

describe('.30.9 credential classes', () => {
  const canaries: Array<[string, string]> = [
    ['{"password": "canary-json-pw"}', 'canary-json-pw'],
    ["{'api_key': 'canary-single-key'}", 'canary-single-key'],
    ['{"aws_secret_access_key": "canary-aws-secret"}', 'canary-aws-secret'],
    ['AWS_SECRET_ACCESS_KEY=canary-env-secret', 'canary-env-secret'],
    ['DATABASE_PASSWORD=canary-db-pw', 'canary-db-pw'],
    ['key AKIAIOSFODNN7EXAMPLE end', 'AKIAIOSFODNN7EXAMPLE'],
    ['key AIzaSyA1234567890abcdefghijklmnopqrstu end', 'AIzaSyA'],
    ['key xoxb-1234567890-abcdefghij end', 'xoxb-1234567890'],
    ['key sk_live_1234567890abcdefghij end', 'sk_live_'],
    ['key glpat-1234567890abcdefghij end', 'glpat-'],
    ['key hf_1234567890abcdefghijklmnopqrstuv end', 'hf_1234'],
    ['key npm_1234567890abcdefghijklmnopqrstuv end', 'npm_1234'],
    ['bearer canarylowertoken123', 'canarylowertoken123'],
    ['Bearer: canarycolontoken123', 'canarycolontoken123'],
    ['Authorization: Token canaryauthtoken123', 'canaryauthtoken123'],
    ['X-Auth: canaryxauth123', 'canaryxauth123'],
    ['X-Api-Key: canaryxapi123', 'canaryxapi123'],
    ['https://user:canaryurlpw@host.example/path', 'canaryurlpw'],
    ['postgres://user:canarydbpw@db.example:5432/app', 'canarydbpw'],
    ['https://x.example/cb?auth=canaryauthparam&next=/home', 'canaryauthparam'],
    ['https://x.example/reset/canaryresettoken123', 'canaryresettoken123'],
    ['my password is correct horse battery staple', 'battery'],
    ['passwords: canarypluralpw', 'canarypluralpw'],
    ['PIN is a1b2c3', 'a1b2c3'],
    ['passcode: X9K2P7', 'X9K2P7'],
    ['OTP 4 8 2 9 1 0', '4 8 2 9'],
    ['OTP is 482-910', '482-910'],
    ['verification code 12 34 56', '12 34 56'],
    ['seed: alpha bravo charlie delta', 'bravo'],
    ['recovery codes are alpha bravo charlie', 'bravo'],
    ['totp secret is canarytotpsecret', 'canarytotpsecret'],
    ['card number 1234/5678/9012/3456', '1234/5678'],
    ['card 4111_1111_1111_1111', '4111_1111'],
    ['amex 3782.822463.10005', '3782.822463'],
    ['IBAN DE89 3704 0044 0532 0130 00', '3704 0044'],
    ['account DE89370400440532013000 end', 'DE8937040044'],
    ['ssn 123-45-6789', '123-45-6789'],
    ['aadhaar 2345 6789 0124', '2345 6789'],
    ['id 2345 6789 0124 end', '2345 6789'],
    ['Set-Cookie: session=canarycookie123; Path=/', 'canarycookie123'],
  ];
  it.each(canaries)('redacts %s', (text, secret) => {
    expect(redactCredentials(text).text).not.toContain(secret);
  });
  it('redacts a PEM block whole', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\ncanarypemline1\ncanarypemline2\n-----END PRIVATE KEY-----';
    const out = redactCredentials(`key:\n${pem}\ndone`).text;
    expect(out).not.toContain('canarypemline');
    expect(out).toContain('done');
  });
  it('ordinary env names and grouped numbers survive', () => {
    for (const text of ['token_count=5', 'MAX_TOKENS=4096', 'group 5678 9012 3456 stays', 'auth=oauth flow']) {
      expect(redactCredentials(text).text).toBe(text);
    }
  });
});
