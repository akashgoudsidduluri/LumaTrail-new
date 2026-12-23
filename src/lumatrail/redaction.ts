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

export function redactText(input: string): RedactionResult {
  const counts = new Map<RedactionKind, number>();
  const bump = (kind: RedactionKind) => counts.set(kind, (counts.get(kind) ?? 0) + 1);
  let text = input;

  // API keys / bearer tokens first: they can contain digit runs other rules
  // would otherwise mangle.
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, () => {
    bump('api-key');
    return `Bearer ${PLACEHOLDER['api-key']}`;
  });
  text = text.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, () => {
    bump('api-key');
    return PLACEHOLDER['api-key'];
  });
  text = text.replace(/\b(?:api[_-]?key|access[_-]?token|secret[_-]?key)\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi, m => {
    bump('api-key');
    return `${m.slice(0, m.search(/[:=]/) + 1)} ${PLACEHOLDER['api-key']}`;
  });

  // Password assignments: password=..., passwd: "...", pwd = ...
  text = text.replace(/\b(password|passwd|pwd)\s*[:=]\s*("[^"]*"|'[^']*'|\S+)/gi, (_m, label: string) => {
    bump('password');
    return `${label}=${PLACEHOLDER.password}`;
  });

  // Email addresses.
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
  const otpLabel = String.raw`(?:otp|one[- ]time\s+(?:code|password|pin)|verification\s+code|security\s+code|passcode)`;
  text = text.replace(new RegExp(String.raw`\b(${otpLabel})\b([^0-9]{0,24})(\d{4,8})\b`, 'gi'), (_m, label, gap) => {
    bump('otp');
    return `${label}${gap}${PLACEHOLDER.otp}`;
  });
  text = text.replace(new RegExp(String.raw`\b(\d{4,8})\b(?=[^.\n]{0,40}\b${otpLabel}\b)`, 'gi'), () => {
    bump('otp');
    return PLACEHOLDER.otp;
  });

  // Phone numbers: international (+<cc> …) with a plausible digit count, and
  // Indian mobiles (optional +91/91/0 prefix, 10 digits starting 6–9,
  // optionally grouped 5+5). A bare 10-digit run not starting 6–9 is left.
  text = text.replace(/\+\d[\d\s-]{6,}\d/g, candidate => {
    const digits = candidate.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) return candidate;
    bump('phone');
    return PLACEHOLDER.phone;
  });
  text = text.replace(/(?<!\d)(?:0)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/g, () => {
    bump('phone');
    return PLACEHOLDER.phone;
  });

  return {
    text,
    redactions: [...counts.entries()].map(([kind, count]) => ({ kind, count })),
  };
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
