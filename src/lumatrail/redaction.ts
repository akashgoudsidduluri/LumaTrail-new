/**
 * On-device redaction before anything leaves the device (Specification §3–§4,
 * Acceptance P1/B10). Applied to goals, messages, observations and history
 * resends so private canaries never reach a remote provider.
 *
 * Deliberately conservative about ordinary numbers: prices, dates, years,
 * quantities and short codes without a label are left alone. Card numbers are
 * only redacted when Luhn-valid; one-time codes only when labelled as such.
 * (Luhn is reimplemented here rather than imported from browser-control, to
 * keep this policy layer free of layer internals.)
 */

export type RedactionKind = 'email' | 'phone' | 'otp' | 'password' | 'card' | 'api-key';

export interface RedactionCount {
  kind: RedactionKind;
  count: number;
}

export interface RedactionResult {
  text: string;
  redactions: RedactionCount[];
}

const PLACEHOLDER: Record<RedactionKind, string> = {
  email: '[redacted:email]',
  phone: '[redacted:phone]',
  otp: '[redacted:otp]',
  password: '[redacted:password]',
  card: '[redacted:card]',
  'api-key': '[redacted:api-key]',
};

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return digits.length >= 13 && digits.length <= 19 && sum % 10 === 0;
}

function ibanValid(raw: string): boolean {
  const iban = raw.replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of code) remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return remainder === 1;
}

// Verhoeff checksum (Aadhaar's check digit): a bare grouped 12-digit
// number is only treated as Aadhaar when the checksum holds, so an
// ordinary grouped number is left alone.
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];
function verhoeffValid(digits: string): boolean {
  let c = 0;
  const reversed = digits.split('').reverse();
  for (let i = 0; i < reversed.length; i++) c = VERHOEFF_D[c]?.[VERHOEFF_P[i % 8]?.[Number(reversed[i])] ?? 0] ?? -1;
  return c === 0;
}

function redact(input: string, includeContact: boolean): RedactionResult {
  const counts = new Map<RedactionKind, number>();
  const bump = (kind: RedactionKind) => counts.set(kind, (counts.get(kind) ?? 0) + 1);
  let text = input;

  // API keys / bearer tokens first: they can contain digit runs other rules
  // would otherwise mangle.
  text = text.replace(/\bBearer\s*:?\s+(?!\[redacted:)[A-Za-z0-9._~+/=-]{8,}/gi, () => {
    bump('api-key');
    return `Bearer ${PLACEHOLDER['api-key']}`;
  });
  text = text.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, () => {
    bump('api-key');
    return PLACEHOLDER['api-key'];
  });
  text = text.replace(
    /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:=]\s*(?!\[redacted:)("[^"]*"|'[^']*'|\S+)/gi,
    m => {
      bump('api-key');
      return `${m.slice(0, m.search(/[:=]/) + 1)} ${PLACEHOLDER['api-key']}`;
    },
  );

  // Multi-word password in prose / after a colon: the value is the
  // rest of the clause ("my password is correct horse battery"),
  // not one word. The = form stays single-token (env style above).
  text = text.replace(
    new RegExp(
      String.raw`\b(passwords?|passwd|pwd)\b(\s*(?:\bis\b|\bwas\b|:)\s*)(?!\[redacted:)([^\n.;]{1,200})`,
      'gi',
    ),
    (_m, label: string) => {
      bump('password');
      return `${label}=${PLACEHOLDER.password}`;
    },
  );
  // Password assignments: password=..., passwd: "...", pwd = ..., and
  // prose forms typed in chat: "my password is hunter2" (.30.3 P1-05).
  text = text.replace(
    /\b(password|passwd|pwd)(\s*(?:[:=]|\bis\b|\bwas\b)\s*)(?!\[redacted:)("[^"]*"|'[^']*'|\S+)/gi,
    (_m, label: string) => {
      bump('password');
      return `${label}=${PLACEHOLDER.password}`;
    },
  );
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|secret[_-]?key)(\s*(?:[:=]|\bis\b)\s*)(?!\[redacted:)("[^"]*"|'[^']*'|\S+)/gi,
    (_m, label: string) => {
      bump('api-key');
      return `${label}= ${PLACEHOLDER['api-key']}`;
    },
  );
  // A configured/custom provider key named in prose ("my provider key
  // is lt-…", "the configured key: …") — the held-secret preview and
  // dispatch must agree on what travels (.30.4 P2-05).
  text = text.replace(
    /\b((?:provider|configured|custom|my|the)\s+key)(\s*(?:[:=]|\bis\b)\s*)(?!\[redacted:)("[^"]*"|'[^']*'|\S+)/gi,
    (_m, label: string) => {
      bump('api-key');
      return `${label}= ${PLACEHOLDER['api-key']}`;
    },
  );

  // Expanded credential labels/formats (.30.8 P0-19). Every labelled
  // secret form verified leaking in review is redacted to clause end
  // where the value is prose (passphrase / secret / seed phrase), and
  // as a single token where it is a code/key.
  const clauseValue = String.raw`[^\n.;]{1,200}`;
  // Multi-word passphrase / secret / seed phrase: value runs to the
  // end of the clause, not one word.
  text = text.replace(
    new RegExp(
      String.raw`\b(passphrase|pass phrase|seed phrase|recovery phrase|mnemonic|private key|my secret|the secret|secret)\b(\s*(?:[:=]|\bis\b|\bwas\b)\s*)(?!\[redacted:)(${clauseValue})`,
      'gi',
    ),
    (_m, label: string) => {
      bump('password');
      return `${label}=${PLACEHOLDER.password}`;
    },
  );
  // PIN / CVV / codes with a label, any separator.
  text = text.replace(
    /\b(pin|cvv|cvc|security code|recovery code|backup code|2fa code|two[- ]factor code|authenticator code|login code|sign[- ]in code|access code)\b(\s*(?:[:=]|\bis\b|\bwas\b)?\s*)(?!\[redacted:)(\d{3,8})\b/gi,
    (_m, label: string) => {
      bump('otp');
      return `${label}=${PLACEHOLDER.otp}`;
    },
  );
  // Token/secret assignments in every naming convention, incl. URL
  // query parameters (?session_id=…, &token=…).
  text = text.replace(
    /\b(token|refresh[_-]?token|auth[_-]?token|access[_-]?token|id[_-]?token|client[_-]?secret|session(?:[_-]?id)?|api[_-]?key|secret[_-]?key|private[_-]?key)\s*[:=]\s*(?!\[redacted:)("[^"]*"|'[^']*'|[^\s&;,]+)/gi,
    (_m, label: string) => {
      bump('api-key');
      return `${label}=${PLACEHOLDER['api-key']}`;
    },
  );
  // Authorization Basic / Cookie headers.
  text = text.replace(/\b(Authorization\s*:\s*Basic)\s+(?!\[redacted:)[A-Za-z0-9+/=]{4,}/gi, (_m, label: string) => {
    bump('api-key');
    return `${label} ${PLACEHOLDER['api-key']}`;
  });
  text = text.replace(/\b(Cookie\s*:)\s*(?!\[redacted:)[^\n;]+(?:;[^\n]+)?/gi, (_m, label: string) => {
    bump('api-key');
    return `${label} ${PLACEHOLDER['api-key']}`;
  });
  // Known key formats: GitHub tokens, JWTs.
  text = text.replace(/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}\b/g, () => {
    bump('api-key');
    return PLACEHOLDER['api-key'];
  });
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, () => {
    bump('api-key');
    return PLACEHOLDER['api-key'];
  });
  // Dotted card grouping (4111.1111.1111.1111), Luhn-checked below by
  // normalising dots to spaces first in the card pass.
  text = text.replace(/(?<!\d)\d{4}(?:\.\d{4}){3}(?!\d)/g, candidate => {
    const digits = candidate.replace(/\./g, '');
    if (!luhnValid(digits)) return candidate;
    bump('card');
    return PLACEHOLDER.card;
  });

  // ---- .30.9 credential classes (adversarial re-check) ----
  // PEM private-key blocks, terminated or truncated.
  text = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, () => {
    bump('password');
    return PLACEHOLDER.password;
  });
  // Quoted-label assignments: JSON / JS-object / single-quoted keys
  // ({"password": "…"}, 'api_key': '…', "aws_secret_access_key": …).
  // The label itself names a credential; the quoted value goes.
  text = text.replace(
    /(["'])([A-Za-z0-9_ -]*(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|auth)[A-Za-z0-9_ -]*)\1(\s*[:=]\s*)(["'])(?:(?!\4).)*\4/gi,
    (_m, q: string, label: string, sep: string, vq: string) => {
      bump('api-key');
      return `${q}${label}${q}${sep}${vq}${PLACEHOLDER['api-key']}${vq}`;
    },
  );
  text = text.replace(
    /(["'])([A-Za-z0-9_ -]*(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_ -]*)\1(\s*[:=]\s*)(?!\[redacted:)[^\s,}\]]+/gi,
    (_m, q: string, label: string, sep: string) => {
      bump('api-key');
      return `${q}${label}${q}${sep}${PLACEHOLDER['api-key']}`;
    },
  );
  // Env-style assignments whose NAME ends in a credential segment:
  // AWS_SECRET_ACCESS_KEY=…, DATABASE_PASSWORD=…, GITHUB_TOKEN=…,
  // my_api_key=…. A name merely containing "token" mid-way
  // (token_count=5) is not a credential assignment.
  text = text.replace(
    /\b([A-Za-z][A-Za-z0-9_]*(?:SECRET_ACCESS_KEY|SECRET_KEY|ACCESS_KEY|PRIVATE_KEY|API_KEY|PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|CREDENTIALS?|AUTH))\s*=\s*(?!\[redacted:)("[^"]*"|'[^']*'|\S+)/g,
    (_m, label: string) => {
      bump('api-key');
      return `${label}=${PLACEHOLDER['api-key']}`;
    },
  );
  // Modern provider key formats (bare, unlabelled).
  text = text.replace(
    /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b|\bglpat-[A-Za-z0-9_-]{15,}\b|\bhf_[A-Za-z0-9]{20,}\b|\bnpm_[A-Za-z0-9]{20,}\b|\bpypi-[A-Za-z0-9_-]{20,}\b|\bdop_v1_[a-f0-9]{32,}\b|\bshpat_[A-Za-z0-9]{20,}\b|\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b|\bya29\.[A-Za-z0-9_-]{20,}\b|\bgsk_[A-Za-z0-9]{20,}\b|\bxai-[A-Za-z0-9]{20,}\b|\btvly-[A-Za-z0-9_-]{16,}\b/g,
    () => {
      bump('api-key');
      return PLACEHOLDER['api-key'];
    },
  );
  // Two-part JWT (header.payload, signature stripped) is still a token.
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\b/g, () => {
    bump('api-key');
    return PLACEHOLDER['api-key'];
  });
  // Authorization with any scheme (Token, ApiKey, Digest, …) and
  // X-*-Auth / X-Api-Key / X-*-Token headers; Set-Cookie whole line.
  text = text.replace(
    /\bAuthorization\s*:\s*(?!\[redacted:)(?![A-Za-z][A-Za-z0-9_-]*\s+\[redacted:)(?:[A-Za-z][A-Za-z0-9_-]*\s+)?[^\s,;]+/gi,
    () => {
      bump('api-key');
      return `Authorization: ${PLACEHOLDER['api-key']}`;
    },
  );
  text = text.replace(
    /\b(X-[A-Za-z0-9-]*(?:Auth|Api[-_]?Key|Token|Secret)[A-Za-z0-9-]*\s*:)\s*(?!\[redacted:)\S+/gi,
    (_m, label: string) => {
      bump('api-key');
      return `${label} ${PLACEHOLDER['api-key']}`;
    },
  );
  text = text.replace(/\b(Set-Cookie\s*:)\s*[^\n]+/gi, (_m, label: string) => {
    bump('api-key');
    return `${label} ${PLACEHOLDER['api-key']}`;
  });
  // URL userinfo (https://user:pass@host, postgres://user:pass@host/db).
  text = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, (_m, scheme: string) => {
    bump('password');
    return `${scheme}${PLACEHOLDER.password}@`;
  });
  // URL query credential parameters, incl. ?auth= and ?code=.
  text = text.replace(
    /([?&](?:auth|token|access_token|refresh_token|id_token|api_key|apikey|key|secret|password|signature|sig|session|session_id|code)=)(?!\[redacted:)[^&\s#]+/gi,
    (_m, prefix: string) => {
      bump('api-key');
      return `${prefix}${PLACEHOLDER['api-key']}`;
    },
  );
  // URL path credential segments: /reset/<token>, /verify/<token>, …
  text = text.replace(
    /(\/(?:reset|verify|verification|token|auth|magic|invite|confirm|activate|password-reset)\/)[A-Za-z0-9._~%+-]{8,}/gi,
    (_m, prefix: string) => {
      bump('api-key');
      return `${prefix}${PLACEHOLDER['api-key']}`;
    },
  );
  // Seed / recovery / TOTP secrets, plural forms included, clause-wide.
  text = text.replace(
    new RegExp(
      String.raw`\b(seed|recovery codes?|backup codes?|totp(?: secret)?|2fa secret|authenticator secret|otp secret)\b(\s*(?:[:=]|\bis\b|\bwas\b|\bare\b)?\s*)(?!\[redacted:)(${clauseValue})`,
      'gi',
    ),
    (_m, label: string) => {
      bump('password');
      return `${label}=${PLACEHOLDER.password}`;
    },
  );
  // PIN / passcode with an alphanumeric value ("PIN is a1b2",
  // "passcode: X9K2") — a digit must be present so prose survives.
  text = text.replace(
    /\b(pin|passcode)\b(\s*(?:[:=]|\bis\b|\bwas\b)?\s*)(?!\[redacted:)(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{3,12}\b/gi,
    (_m, label: string) => {
      bump('otp');
      return `${label}=${PLACEHOLDER.otp}`;
    },
  );
  // Labelled card number, any grouping, Luhn or not: the label is
  // the proof. Unlabelled slash/underscore/Amex groupings below stay
  // Luhn-checked.
  text = text.replace(
    /(?<![-\w])(card\s*(?:number|no\.?|num)|cc\s*(?:number|no\.?)|card(?=\s*[:=]))\b(\s*(?:[:=]|\bis\b)?\s*)(?!\[redacted:)(\d[\d ./_-]{10,}\d)/gi,
    (m, label: string, sep: string, value: string) => {
      if (value.replace(/\D/g, '').length < 13) return m;
      bump('card');
      return `${label}${sep}${PLACEHOLDER.card}`;
    },
  );
  text = text.replace(/(?<!\d)\d{4}([ /_-])\d{4}\1\d{4}\1\d{4}(?!\d)/g, candidate => {
    if (!luhnValid(candidate.replace(/\D/g, ''))) return candidate;
    bump('card');
    return PLACEHOLDER.card;
  });
  text = text.replace(/(?<!\d)\d{4}([ .-])\d{6}\1\d{5}(?!\d)/g, candidate => {
    if (!luhnValid(candidate.replace(/\D/g, ''))) return candidate;
    bump('card');
    return PLACEHOLDER.card;
  });
  // IBAN: labelled always; bare only when mod-97 valid.
  text = text.replace(
    /\b(IBAN)\b(\s*(?:[:=]|\bis\b)?\s*)([A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,3})?)/gi,
    (_m, label: string, sep: string) => {
      bump('card');
      return `${label}${sep}${PLACEHOLDER.card}`;
    },
  );
  text = text.replace(/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,3})?\b/g, candidate => {
    if (!ibanValid(candidate)) return candidate;
    bump('card');
    return PLACEHOLDER.card;
  });
  // SSN (distinctive 3-2-4) and labelled spaced form.
  text = text.replace(
    /\b(ssn|social security(?: number)?)\b(\s*(?:[:=]|\bis\b)?\s*)(\d{3}[ -]\d{2}[ -]\d{4})\b/gi,
    (_m, label: string, sep: string) => {
      bump('card');
      return `${label}${sep}${PLACEHOLDER.card}`;
    },
  );
  text = text.replace(/(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/g, () => {
    bump('card');
    return PLACEHOLDER.card;
  });
  // Aadhaar: labelled 12 digits any grouping; bare grouped 4-4-4
  // starting 2-9 (Aadhaar never starts 0/1) is distinctive enough.
  text = text.replace(
    /\b(aadhaar|aadhar|uidai)\b(\s*(?:[:=]|\bis\b|number|no\.?)?\s*)(\d[\d -]{10,}\d)/gi,
    (m, label: string, sep: string, value: string) => {
      if (value.replace(/\D/g, '').length !== 12) return m;
      bump('card');
      return `${label}${sep}${PLACEHOLDER.card}`;
    },
  );
  text = text.replace(/(?<!\d)[2-9]\d{3} \d{4} \d{4}(?!\d)/g, candidate => {
    if (!verhoeffValid(candidate.replace(/\D/g, ''))) return candidate;
    bump('card');
    return PLACEHOLDER.card;
  });

  // Email addresses (contact data: only in the full redaction).
  if (includeContact)
    text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, () => {
      bump('email');
      return PLACEHOLDER.email;
    });

  // Payment cards: 13–19 digits, optionally space/dash grouped, Luhn-valid.
  text = text.replace(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, candidate => {
    const digits = candidate.replace(/[ -]/g, '');
    if (!luhnValid(digits)) return candidate;
    bump('card');
    return PLACEHOLDER.card;
  });

  // One-time codes, only when labelled: "OTP is 482910", "verification code: 123456",
  // "482910 is your OTP". Unlabelled numbers (prices, dates, quantities) stay.
  const otpLabel = String.raw`(?:otp|one[- ]time\s+(?:code|password|pin)|verification\s+code|security\s+code|passcode|recovery\s+code|backup\s+code|2fa\s+code|login\s+code|sign[- ]in\s+code|authenticator\s+code)`;
  text = text.replace(new RegExp(String.raw`\b(${otpLabel})\b([^0-9]{0,24})(\d{4,8})\b`, 'gi'), (_m, label, gap) => {
    bump('otp');
    return `${label}${gap}${PLACEHOLDER.otp}`;
  });
  // Spaced / dashed / grouped codes: "OTP 4 8 2 9 1 0", "OTP is
  // 482-910", "code 12 34 56" — 4-8 digits total once separators go.
  text = text.replace(
    new RegExp(String.raw`\b(${otpLabel})\b([^0-9]{0,24})(\d(?:[ -]\d){3,7}|\d{2,4}(?:[ -]\d{2,4}){1,3})\b`, 'gi'),
    (m, label, gap, value: string) => {
      const digits = value.replace(/\D/g, '');
      if (digits.length < 4 || digits.length > 8) return m;
      bump('otp');
      return `${label}${gap}${PLACEHOLDER.otp}`;
    },
  );
  text = text.replace(new RegExp(String.raw`\b(\d{4,8})\b(?=[^.\n]{0,40}\b${otpLabel}\b)`, 'gi'), () => {
    bump('otp');
    return PLACEHOLDER.otp;
  });
  text = text.replace(
    new RegExp(String.raw`\b(\d(?:[ -]\d){3,7}|\d{2,4}(?:[ -]\d{2,4}){1,3})\b(?=[^.\n]{0,40}\b${otpLabel}\b)`, 'gi'),
    (m, value: string) => {
      const digits = value.replace(/\D/g, '');
      if (digits.length < 4 || digits.length > 8) return m;
      bump('otp');
      return PLACEHOLDER.otp;
    },
  );

  // Phone numbers: international (+<cc> …) with a plausible digit count, and
  // Indian mobiles (optional +91/91/0 prefix, 10 digits starting 6–9,
  // optionally grouped 5+5). A bare 10-digit run not starting 6–9 is left.
  if (includeContact)
    text = text.replace(/\+\d[\d\s-]{6,}\d/g, candidate => {
      const digits = candidate.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 15) return candidate;
      bump('phone');
      return PLACEHOLDER.phone;
    });
  if (includeContact)
    text = text.replace(/(?<!\d)(?:0)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/g, () => {
      bump('phone');
      return PLACEHOLDER.phone;
    });

  return {
    text,
    redactions: [...counts.entries()].map(([kind, count]) => ({ kind, count })),
  };
}

export function redactText(input: string): RedactionResult {
  return redact(input, true);
}

export interface RedactableMessage {
  role: string;
  content: string | { type: string; text?: string; [key: string]: unknown }[];
  [key: string]: unknown;
}

export interface RedactMessagesResult<M extends RedactableMessage> {
  messages: M[];
  redactions: RedactionCount[];
}

/**
 * Redact a conversation history before resending it (e.g. after compaction or
 * a provider switch), so a secret pasted once is not re-released every turn.
 * Returns new message objects; the input is not mutated.
 */
export function redactMessages<M extends RedactableMessage>(messages: readonly M[]): RedactMessagesResult<M> {
  const totals = new Map<RedactionKind, number>();
  const add = (result: RedactionResult) => {
    for (const { kind, count } of result.redactions) totals.set(kind, (totals.get(kind) ?? 0) + count);
  };

  const redacted = messages.map(message => {
    if (typeof message.content === 'string') {
      const result = redactText(message.content);
      add(result);
      return { ...message, content: result.text };
    }
    const parts = message.content.map(part => {
      if (typeof part.text !== 'string') return part;
      const result = redactText(part.text);
      add(result);
      return { ...part, text: result.text };
    });
    return { ...message, content: parts };
  });

  return {
    messages: redacted,
    redactions: [...totals.entries()].map(([kind, count]) => ({ kind, count })),
  };
}

/** Credential-like kinds that must never reach a model or transcript
 *  (.30.3 P1-05). Email/phone are contact data a task may legitimately
 *  need; passwords, one-time codes, API keys and cards are not. */
export const CREDENTIAL_KINDS: readonly RedactionKind[] = ['password', 'otp', 'api-key', 'card'];

/** Redact only credential-like secrets, leaving contact data (email,
 *  phone) intact — a task may legitimately need those. The preview the
 *  panel shows is generated by this same function, so what the user
 *  approves is byte-for-byte what is sent and saved (.30.5 P2-02). */
export function redactCredentials(input: string): RedactionResult {
  return redact(input, false);
}

/**
 * The single redacted representation for a held message: preview and
 * outbound payload are this exact string. Applied to a fixed point so
 * the worker/agent re-redacting it on receipt cannot change it again —
 * an existing `[redacted:…]` marker is a marker, not a secret, and is
 * never stripped or re-wrapped in transit.
 */
export function outboundPreview(input: string): RedactionResult {
  let result = redactCredentials(input);
  for (let i = 0; i < 3; i++) {
    const again = redactCredentials(result.text);
    if (again.text === result.text) break;
    result = { text: again.text, redactions: result.redactions };
  }
  return result;
}

export function containsCredential(text: string): boolean {
  return redactCredentials(text).redactions.length > 0;
}
