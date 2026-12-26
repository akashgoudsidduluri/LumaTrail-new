import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildConsentProposal,
  ConsentGate,
  ConsentRequiredError,
  dispatchWithConsent,
  endpointFingerprint,
  rememberedGrantCovers,
  resolveDestination,
  validateRememberedGrant,
} from '../provider-consent';
import type { ProviderRequest } from '../provider-consent';

// Two controlled endpoints with independent request logs (§C2): approved
// content reaches A; B must receive none in every blocked scenario.
interface Endpoint {
  server: Server;
  baseUrl: string;
  log: Array<{ path: string; body: string }>;
}

async function startEndpoint(): Promise<Endpoint> {
  const log: Endpoint['log'] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      log.push({ path: req.url ?? '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1`, log };
}

let a: Endpoint;
let b: Endpoint;
beforeAll(async () => {
  a = await startEndpoint();
  b = await startEndpoint();
});
afterAll(async () => {
  await Promise.all([a, b].map(e => new Promise<void>(resolve => e.server.close(() => resolve()))));
});

const MARKER = 'consent-marker-content';

function proposalFor(baseUrl: string, extra: object = {}) {
  return buildConsentProposal({
    providerId: 'prov-a',
    providerName: 'Provider A',
    kind: 'openai-compatible',
    model: 'model-a',
    baseUrl,
    present: ['prior-history', 'attachments'],
    screenshotsOffered: true,
    durationMs: 60_000,
    ...extra,
  });
}

function requestFor(baseUrl: string, extra: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    providerId: 'prov-a',
    model: 'model-a',
    kind: 'openai-compatible',
    baseUrl,
    dataClasses: ['goal', 'messages', 'observations', 'tool-errors'],
    screenshots: false,
    ...extra,
  };
}

/** The real dispatch: check the gate, then POST with redirects refused. */
async function send(gate: ConsentGate, request: ProviderRequest, now?: number): Promise<void> {
  await dispatchWithConsent(
    gate,
    request,
    async () => {
      const response = await fetch(`${request.baseUrl}/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: request.model, content: MARKER }),
      });
      if (!response.ok) throw new Error(`endpoint answered ${response.status}`);
    },
    now,
  );
}

describe('destination resolution: label is not locality (§C2)', () => {
  it('custom Ollama/LM Studio addresses resolve from the address, not the kind', () => {
    expect(resolveDestination('http://localhost:11434/v1').locality).toBe('loopback');
    expect(resolveDestination('http://127.0.0.1:1234/v1').locality).toBe('loopback');
    expect(resolveDestination('http://[::1]:11434/v1').locality).toBe('loopback');
    expect(resolveDestination('http://192.168.1.50:11434/v1').locality).toBe('remote');
    expect(resolveDestination('https://ollama.example.com/v1').locality).toBe('remote');
    expect(resolveDestination('http://0.0.0.0:11434/v1').locality).toBe('remote');
    expect(resolveDestination('https://api.example.com/v1').origin).toBe('https://api.example.com');
  });

  it('endpoint fingerprint binds kind, origin and path, never credentials or query', () => {
    expect(endpointFingerprint('ollama', 'http://user:pw@localhost:11434/v1/?key=x')).toBe(
      'ollama http://localhost:11434/v1',
    );
    expect(endpointFingerprint('ollama', 'http://localhost:11434/other')).not.toBe(
      endpointFingerprint('ollama', 'http://localhost:11434/v1'),
    );
  });
});

describe('proposal: least privilege by default', () => {
  it('required categories only; attachments/prior history/screenshots are opt-ins', () => {
    const proposal = proposalFor('https://a.example.com/v1');
    expect(proposal.required).toEqual(['goal', 'messages', 'observations', 'tool-errors']);
    // .28 A2: disconnected connectors are not offered at all.
    expect(proposal.optional).toEqual(['prior-history', 'attachments', 'screenshots']);
    expect(proposal.present).toEqual(['prior-history', 'attachments']);
    expect(proposal.destination.locality).toBe('remote');
  });

  it('deciding with nothing checked grants the required scope and no screenshots', () => {
    const gate = new ConsentGate();
    const grant = gate.decide(proposalFor('https://a.example.com/v1'), {
      outcome: 'allow',
      categories: [],
      screenshots: false,
    });
    expect(grant?.dataClasses).toEqual(['goal', 'messages', 'observations', 'tool-errors']);
    expect(grant?.screenshotsAllowed).toBe(false);
    // Categories never offered cannot be smuggled in by the answer.
    const gate2 = new ConsentGate();
    const grant2 = gate2.decide(proposalFor('https://a.example.com/v1', { screenshotsOffered: false }), {
      outcome: 'allow',
      categories: ['memory'],
      screenshots: true,
    });
    expect(grant2?.dataClasses).not.toContain('memory');
    expect(grant2?.screenshotsAllowed).toBe(false);
  });
});

describe('two controlled endpoints: A approved, B receives none (§C2)', () => {
  it('approved content reaches A only', async () => {
    const gate = new ConsentGate();
    gate.decide(proposalFor(a.baseUrl), { outcome: 'allow', categories: [], screenshots: false });
    const before = { a: a.log.length, b: b.log.length };
    await send(gate, requestFor(a.baseUrl));
    expect(a.log.length - before.a).toBe(1);
    expect(b.log.length - before.b).toBe(0);
    expect(a.log.at(-1)?.body).toContain(MARKER);
  });

  it('endpoint change to B is blocked before release; B receives none', async () => {
    const gate = new ConsentGate();
    gate.decide(proposalFor(a.baseUrl), { outcome: 'allow', categories: [], screenshots: false });
    const before = { a: a.log.length, b: b.log.length };
    await expect(send(gate, requestFor(b.baseUrl))).rejects.toBeInstanceOf(ConsentRequiredError);
    expect(a.log.length - before.a).toBe(0);
    expect(b.log.length - before.b).toBe(0);
    expect(gate.check(requestFor(b.baseUrl))).toContain('origin-changed');
  });

  it('model change and endpoint-path change are blocked; neither endpoint receives', async () => {
    const gate = new ConsentGate();
    gate.decide(proposalFor(a.baseUrl), { outcome: 'allow', categories: [], screenshots: false });
    const before = { a: a.log.length, b: b.log.length };
    await expect(send(gate, requestFor(a.baseUrl, { model: 'model-z' }))).rejects.toBeInstanceOf(ConsentRequiredError);
    await expect(send(gate, requestFor(`${a.baseUrl.replace(/\/v1$/, '')}/other`))).rejects.toBeInstanceOf(
      ConsentRequiredError,
    );
    expect(gate.check(requestFor(a.baseUrl, { model: 'model-z' }))).toContain('model-changed');
    expect(a.log.length - before.a).toBe(0);
    expect(b.log.length - before.b).toBe(0);
  });

  it('scope widening (attachments, prior history, screenshots) is blocked until checked', async () => {
    const gate = new ConsentGate();
    gate.decide(proposalFor(a.baseUrl), { outcome: 'allow', categories: [], screenshots: false });
    const before = a.log.length;
    for (const widened of [
      requestFor(a.baseUrl, { dataClasses: ['goal', 'attachments'] }),
      requestFor(a.baseUrl, { dataClasses: ['goal', 'prior-history'] }),
      requestFor(a.baseUrl, { screenshots: true }),
    ]) {
      await expect(send(gate, widened)).rejects.toBeInstanceOf(ConsentRequiredError);
    }
    expect(a.log.length - before).toBe(0);
    // The same widening, explicitly checked on a fresh decision, goes through.
    gate.decide(proposalFor(a.baseUrl), {
      outcome: 'allow',
      categories: ['attachments', 'prior-history'],
      screenshots: true,
    });
    await send(
      gate,
      requestFor(a.baseUrl, { dataClasses: ['goal', 'attachments', 'prior-history'], screenshots: true }),
    );
    expect(a.log.length - before).toBe(1);
  });

  it('denial blocks everything and is recorded', async () => {
    const gate = new ConsentGate();
    expect(gate.decide(proposalFor(a.baseUrl), { outcome: 'deny' })).toBeNull();
    expect(gate.state).toBe('denied');
    const before = { a: a.log.length, b: b.log.length };
    await expect(send(gate, requestFor(a.baseUrl))).rejects.toBeInstanceOf(ConsentRequiredError);
    expect(gate.check(requestFor(a.baseUrl))).toEqual(['denied']);
    expect(a.log.length - before.a).toBe(0);
    expect(b.log.length - before.b).toBe(0);
  });

  it('revocation blocks the next request, retries included', async () => {
    const gate = new ConsentGate();
    gate.decide(proposalFor(a.baseUrl), { outcome: 'allow', categories: [], screenshots: false });
    await send(gate, requestFor(a.baseUrl));
    gate.revoke();
    const before = a.log.length;
    await expect(send(gate, requestFor(a.baseUrl))).rejects.toBeInstanceOf(ConsentRequiredError);
    expect(gate.check(requestFor(a.baseUrl))).toEqual(['revoked']);
    expect(a.log.length - before).toBe(0);
  });

  it('expiry blocks after the granted duration', async () => {
    const gate = new ConsentGate();
    const decidedAt = 1_000_000;
    gate.decide(proposalFor(a.baseUrl), { outcome: 'allow', categories: [], screenshots: false }, decidedAt);
    const before = a.log.length;
    await send(gate, requestFor(a.baseUrl), decidedAt + 59_999);
    await expect(send(gate, requestFor(a.baseUrl), decidedAt + 60_000)).rejects.toBeInstanceOf(ConsentRequiredError);
    expect(gate.check(requestFor(a.baseUrl), decidedAt + 60_000)).toContain('grant-expired');
    expect(a.log.length - before).toBe(1);
  });

  it('restart: a fresh gate has no grant, whatever the audit record says', async () => {
    const gate = new ConsentGate();
    gate.decide(proposalFor(a.baseUrl), { outcome: 'allow', categories: [], screenshots: false });
    const audit = gate.serialize();
    expect(audit.state).toBe('approved');
    // A worker restart constructs a new gate; the serialized record is not
    // a key, so the restored run must ask again before sending.
    const restarted = new ConsentGate();
    const before = { a: a.log.length, b: b.log.length };
    await expect(send(restarted, requestFor(a.baseUrl))).rejects.toBeInstanceOf(ConsentRequiredError);
    expect(restarted.check(requestFor(a.baseUrl))).toEqual(['no-grant']);
    expect(a.log.length - before.a).toBe(0);
    expect(b.log.length - before.b).toBe(0);
  });

  it('a redirect from A to B is refused before B receives content', async () => {
    // A redirecting endpoint: answers 307 toward B. The dispatch fetch
    // refuses redirects, so B's log stays empty.
    const redirector = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(307, { location: `${b.baseUrl}/chat/completions` });
        res.end();
      });
    });
    await new Promise<void>(resolve => redirector.listen(0, '127.0.0.1', resolve));
    try {
      const port = (redirector.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}/v1`;
      const gate = new ConsentGate();
      gate.decide(proposalFor(baseUrl), { outcome: 'allow', categories: [], screenshots: false });
      const beforeB = b.log.length;
      await expect(send(gate, requestFor(baseUrl))).rejects.toThrow();
      expect(b.log.length - beforeB).toBe(0);
    } finally {
      await new Promise<void>(resolve => redirector.close(() => resolve()));
    }
  });
});

describe('remembered grant (30-day expiry): two endpoints rerun', () => {
  it('remembered A covers a later run; B and scope changes stay blocked, B receives none', async () => {
    const decidedAt = Date.now();
    const first = new ConsentGate();
    const grant = first.decide(
      proposalFor(a.baseUrl, { present: [] }),
      { outcome: 'allow', categories: [], screenshots: false, remember: true },
      decidedAt,
    )!;
    // Durable round-trip: only the validated record may seed a later gate.
    const restored = validateRememberedGrant(
      JSON.parse(JSON.stringify({ ...grant, dataClasses: [...grant.dataClasses] })),
      decidedAt + 1000,
    )!;
    expect(restored).not.toBeNull();
    expect(rememberedGrantCovers(restored, proposalFor(a.baseUrl, { present: [] }))).toBe(true);
    expect(rememberedGrantCovers(restored, proposalFor(b.baseUrl, { present: [] }))).toBe(false);

    const later = new ConsentGate();
    expect(later.adopt(restored, decidedAt + 1000)).toBe(true);
    const before = { a: a.log.length, b: b.log.length };
    await send(later, requestFor(a.baseUrl), decidedAt + 1000);
    expect(a.log.length - before.a).toBe(1);
    expect(b.log.length - before.b).toBe(0);
    // Changed destination and widened scope are blocked before release.
    await expect(send(later, requestFor(b.baseUrl), decidedAt + 1000)).rejects.toBeInstanceOf(ConsentRequiredError);
    await expect(
      send(later, requestFor(a.baseUrl, { dataClasses: ['goal', 'attachments'] }), decidedAt + 1000),
    ).rejects.toBeInstanceOf(ConsentRequiredError);
    await expect(send(later, requestFor(a.baseUrl, { screenshots: true }), decidedAt + 1000)).rejects.toBeInstanceOf(
      ConsentRequiredError,
    );
    expect(b.log.length - before.b).toBe(0);
    // Finite expiry (compromise): day 29 still sends to A only; day 31
    // the grant is expired, adopt refuses and nothing is sent anywhere.
    const day29 = decidedAt + 29 * 24 * 60 * 60_000;
    const old = new ConsentGate();
    expect(old.adopt(restored, day29)).toBe(true);
    await send(old, requestFor(a.baseUrl), day29);
    expect(a.log.length - before.a).toBe(2);
    expect(b.log.length - before.b).toBe(0);
    const day31 = decidedAt + 31 * 24 * 60 * 60_000;
    expect(new ConsentGate().adopt(restored, day31)).toBe(false);
    await expect(send(old, requestFor(a.baseUrl), day31)).rejects.toBeInstanceOf(ConsentRequiredError);
    expect(a.log.length - before.a).toBe(2);
    expect(b.log.length - before.b).toBe(0);
    // Revocation closes it again.
    later.revoke();
    await expect(send(later, requestFor(a.baseUrl), decidedAt + 1000)).rejects.toBeInstanceOf(ConsentRequiredError);
    expect(a.log.length - before.a).toBe(2);
  });
});

describe('profile name category: opt-in, scope change re-asks', () => {
  const url = 'https://a.example.com/v1';
  it('profile is offered only when a name is present, and checking it alone bundles nothing', () => {
    expect(proposalFor(url, { present: [] }).optional).not.toContain('profile');
    const proposal = proposalFor(url, { present: ['profile'] });
    expect(proposal.optional).toContain('profile');
    expect(proposal.present).toEqual(['profile']);
    const gate = new ConsentGate();
    const grant = gate.decide(proposal, { outcome: 'allow', categories: ['profile'], screenshots: false });
    expect(grant?.dataClasses).toContain('profile');
    expect(grant?.dataClasses).not.toContain('prior-history');
    expect(grant?.dataClasses).not.toContain('attachments');
    expect(grant?.screenshotsAllowed).toBe(false);
    // History alone likewise bundles neither attachments nor screenshots.
    const gate2 = new ConsentGate();
    const grant2 = gate2.decide(proposalFor(url), {
      outcome: 'allow',
      categories: ['prior-history'],
      screenshots: false,
    });
    expect(grant2?.dataClasses).toContain('prior-history');
    expect(grant2?.dataClasses).not.toContain('attachments');
    expect(grant2?.screenshotsAllowed).toBe(false);
  });

  it('a profile name newly present is not covered by a remembered grant without it', () => {
    const decidedAt = Date.now() - 1000;
    const gate = new ConsentGate();
    const grant = gate.decide(
      proposalFor(url, { present: [] }),
      { outcome: 'allow', categories: ['prior-history'], screenshots: false, remember: true },
      decidedAt,
    )!;
    const restored = validateRememberedGrant(JSON.parse(JSON.stringify(grant)), decidedAt + 1000)!;
    expect(restored).not.toBeNull();
    // Same scope: covered. Profile newly present: re-ask (scope change).
    expect(rememberedGrantCovers(restored, proposalFor(url, { present: ['prior-history'] }))).toBe(true);
    expect(rememberedGrantCovers(restored, proposalFor(url, { present: ['prior-history', 'profile'] }))).toBe(false);
  });

  it('remembered grants naming profile validate; dispatch without it is blocked', async () => {
    const decidedAt = Date.now() - 1000;
    const gate = new ConsentGate();
    const grant = gate.decide(
      proposalFor(url, { present: ['profile'] }),
      { outcome: 'allow', categories: ['profile'], screenshots: false, remember: true },
      decidedAt,
    )!;
    const restored = validateRememberedGrant(JSON.parse(JSON.stringify(grant)), decidedAt + 1000);
    expect(restored?.dataClasses).toContain('profile');
    const noProfile = new ConsentGate();
    noProfile.decide(proposalFor(url, { present: ['profile'] }), {
      outcome: 'allow',
      categories: [],
      screenshots: false,
    });
    await expect(
      send(noProfile, requestFor(url, { dataClasses: ['goal', 'messages', 'profile'] })),
    ).rejects.toBeInstanceOf(ConsentRequiredError);
  });

  it('adoptScoped takes an unexpired conversation grant and refuses an expired one', () => {
    const gate = new ConsentGate();
    const grant = gate.decide(proposalFor(url), {
      outcome: 'allow',
      categories: ['prior-history'],
      screenshots: false,
    })!;
    expect(new ConsentGate().adoptScoped(grant)).toBe(true);
    expect(new ConsentGate().adoptScoped(grant, grant.expiresAt + 1)).toBe(false);
  });
});
