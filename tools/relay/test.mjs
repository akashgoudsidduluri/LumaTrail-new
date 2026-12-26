import { createRelay } from './server.mjs';
const r = createRelay({ pairingCode: '123456' });
const addr = await r.listen(0, '127.0.0.1');
const base = `http://127.0.0.1:${addr.port}`;
const j = async (path, opts = {}) => {
  const res = await fetch(base + path, opts);
  return { s: res.status, b: await res.json().catch(() => ({})) };
};
const post = (path, body, tok) =>
  j(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) },
    body: JSON.stringify(body),
  });
let out = {};
out.badPair = (await post('/api/pair', { code: '000000' })).s === 401;
const pair = await post('/api/pair', { code: '123456' });
out.paired = pair.s === 200 && !!pair.b.phoneToken && !!pair.b.extToken;
const { phoneToken, extToken } = pair.b;
out.unauthChat = (await post('/api/chat', { type: 'chat', text: 'hi' })).s === 401;
out.remoteApprove403 = (await post('/api/chat', { type: 'approve', id: 'x1' }, phoneToken)).s === 403;
out.chat202 =
  (await post('/api/chat', { type: 'chat', id: 'c1', text: 'hello akash@example.com' }, phoneToken)).s === 202;
const poll = await j('/api/ext/poll', { headers: { authorization: 'Bearer ' + extToken } });
out.extGotChat = poll.b.commands?.[0]?.text?.startsWith('hello');
// Ack delivery (.25 J): unacked command redelivers; ack drains it.
const repoll = await j('/api/ext/poll', { headers: { authorization: 'Bearer ' + extToken } });
out.unackedRedelivers = repoll.b.commands?.some(c => c.id === 'c1');
out.ackDrains = (await post('/api/ext/ack', { ids: ['c1'] }, extToken)).b.acked === 1 && r.queue.length === 0;
out.eventOk = (await post('/api/ext/event', { type: 'result', id: 'c1', text: 'done' }, extToken)).s === 200;
const ev = await j('/api/events?since=0', { headers: { authorization: 'Bearer ' + phoneToken } });
out.phoneGotResult = ev.b.events?.some(e => e.text === 'done');
const audit = await j('/api/audit', { headers: { authorization: 'Bearer ' + extToken } });
out.auditRedacted = !JSON.stringify(audit.b).includes('akash@example.com');
out.revokeOk = (await post('/api/revoke', {}, phoneToken)).s === 200;
out.afterRevoke401 = (await post('/api/chat', { type: 'chat', text: 'hi' }, phoneToken)).s === 401;
console.log(JSON.stringify(out));
await r.close();
if (Object.values(out).some(v => !v)) process.exit(1);

// --- High fixes: one-time pairing, queue cap, events cleared on revoke ---
{
  const r3 = createRelay({ pairingCode: '654321' });
  const a3 = await r3.listen(0, '127.0.0.1');
  const b3 = `http://127.0.0.1:${a3.port}`;
  const j3 = async (path, opts = {}) => {
    const res = await fetch(b3 + path, opts);
    return { s: res.status, b: await res.json().catch(() => ({})) };
  };
  const post3 = (path, body, tok) =>
    j3(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) },
      body: JSON.stringify(body),
    });
  const out3 = {};
  const pair3 = await post3('/api/pair', { code: '654321' });
  out3.paired = pair3.s === 200;
  // Pairing code is one-time: a second pair with the same code is refused
  // and does not rotate/replace the live tokens.
  out3.secondPairRefused = (await post3('/api/pair', { code: '654321' })).s === 410;
  const { phoneToken: p3, extToken: e3 } = pair3.b;
  out3.tokensStillLive = (await post3('/api/chat', { type: 'chat', id: 'q0', text: 'hi' }, p3)).s === 202;
  // Queue cap: 20 queued commands max, then 429; a stop still gets through.
  let last = 0;
  for (let i = 1; i < 25; i++) last = (await post3('/api/chat', { type: 'chat', id: 'q' + i, text: 'x' }, p3)).s;
  out3.queueCapped429 = last === 429 && r3.queue.length === 20;
  out3.stopEvictsChat =
    (await post3('/api/chat', { type: 'stop', id: 'stop1' }, p3)).s === 202 &&
    r3.queue.length === 20 &&
    r3.queue.some(c => c.type === 'stop');
  await post3('/api/ext/event', { type: 'result', id: 'q0', text: 'private result' }, e3);
  out3.eventStored = r3.events.length === 1;
  out3.revokeOk = (await post3('/api/revoke', {}, p3)).s === 200;
  out3.eventsClearedOnRevoke = r3.events.length === 0 && r3.queue.length === 0;
  out3.pairAfterRevokeRefused = (await post3('/api/pair', { code: '654321' })).s === 410;
  console.log(JSON.stringify(out3));
  await r3.close();
  if (Object.values(out3).some(v => !v)) process.exit(1);
}

// --- build .18: TLS/cloud config, refusal, push-disabled, https smoke ---
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { createRelay as createRelay2, relayConfigFromEnv, pushStatusFromConfig } from './server.mjs';

const out2 = {};
const throws = fn => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};
out2.cloudInsecureRefused = throws(() =>
  relayConfigFromEnv({ RELAY_MODE: 'cloud', RELAY_PAIR_CODE: 'long-enough-code' }),
);
out2.cloudShortCodeRefused = throws(() =>
  relayConfigFromEnv({ RELAY_MODE: 'cloud', RELAY_BEHIND_TLS_PROXY: '1', RELAY_PAIR_CODE: '123456' }),
);
out2.certWithoutKeyRefused = throws(() => relayConfigFromEnv({ RELAY_TLS_CERT: '/tmp/x.pem' }));
out2.badModeRefused = throws(() => relayConfigFromEnv({ RELAY_MODE: 'public' }));
out2.createCloudInsecureRefused = throws(() => createRelay2({ mode: 'cloud', pairingCode: 'long-enough-code' }));
const proxyCfg = relayConfigFromEnv({
  RELAY_MODE: 'cloud',
  RELAY_BEHIND_TLS_PROXY: '1',
  RELAY_PAIR_CODE: 'long-enough-code',
  PORT: '9999',
});
out2.cloudBehindProxyOk = proxyCfg.mode === 'cloud' && proxyCfg.port === 9999 && !proxyCfg.tls;
out2.pushDisabledHonest =
  pushStatusFromConfig({}).enabled === false &&
  pushStatusFromConfig({ vapidPublicKey: 'a', vapidPrivateKey: 'b' }).enabled === false;
out2.pushConfigured =
  pushStatusFromConfig({ vapidPublicKey: 'a', vapidPrivateKey: 'b', subject: 'mailto:x@example.com' }).enabled === true;

// Self-signed fixture generated at test time (no committed private key).
let tlsOk = 'skipped-no-openssl';
try {
  const dir = mkdtempSync(join(tmpdir(), 'lt-relay-tls-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      join(dir, 'key.pem'),
      '-out',
      join(dir, 'cert.pem'),
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=localhost',
    ],
    { stdio: 'pipe' },
  );
  const cfg = relayConfigFromEnv(
    {
      RELAY_MODE: 'cloud',
      RELAY_PAIR_CODE: 'long-enough-code',
      RELAY_TLS_CERT: join(dir, 'cert.pem'),
      RELAY_TLS_KEY: join(dir, 'key.pem'),
    },
    p => readFileSync(p, 'utf8'),
  );
  const secure = createRelay2({ mode: cfg.mode, tls: cfg.tls, pairingCode: cfg.pairCode });
  const addr2 = await secure.listen(0, '127.0.0.1');
  const health = await new Promise((resolve, reject) => {
    https
      .get({ host: '127.0.0.1', port: addr2.port, path: '/healthz', rejectUnauthorized: false }, res => {
        let data = '';
        res.on('data', c => (data += c));
        res.on('end', () =>
          resolve({ s: res.statusCode, b: JSON.parse(data), hsts: res.headers['strict-transport-security'] }),
        );
      })
      .on('error', reject);
  });
  out2.httpsHealth = health.s === 200 && health.b.mode === 'cloud' && health.b.tls === true && !!health.hsts;
  out2.httpsPushDisabled = health.b.push.enabled === false;
  const notify = await secure.notifyPush({ type: 'result', id: 'x', text: 'done', at: Date.now() });
  out2.pushNotifyNotFaked = notify.delivered === false;
  await secure.close();
  tlsOk = 'ran';
} catch (e) {
  if (tlsOk === 'ran') throw e;
  console.log(JSON.stringify({ tlsSmoke: tlsOk, note: String(e.message || e).slice(0, 120) }));
}
console.log(JSON.stringify(out2));
if (Object.values(out2).some(v => !v)) process.exit(1);
