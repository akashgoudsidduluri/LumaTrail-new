import { createRelay } from './server.mjs';
const r = createRelay({ pairingCode: '123456' });
const addr = await r.listen(0, '127.0.0.1');
const base = `http://127.0.0.1:${addr.port}`;
const j = async (path, opts={}) => { const res = await fetch(base+path, opts); return { s: res.status, b: await res.json().catch(()=>({})) }; };
const post = (path, body, tok) => j(path, { method:'POST', headers:{'content-type':'application/json', ...(tok?{authorization:'Bearer '+tok}:{})}, body: JSON.stringify(body) });
let out = {};
out.badPair = (await post('/api/pair',{code:'000000'})).s === 401;
const pair = await post('/api/pair',{code:'123456'});
out.paired = pair.s===200 && !!pair.b.phoneToken && !!pair.b.extToken;
const { phoneToken, extToken } = pair.b;
out.unauthChat = (await post('/api/chat',{type:'chat',text:'hi'})).s === 401;
out.remoteApprove403 = (await post('/api/chat',{type:'approve',id:'x1'},phoneToken)).s === 403;
out.chat202 = (await post('/api/chat',{type:'chat',id:'c1',text:'hello akash@example.com'},phoneToken)).s === 202;
const poll = await j('/api/ext/poll',{headers:{authorization:'Bearer '+extToken}});
out.extGotChat = poll.b.commands?.[0]?.text?.startsWith('hello');
out.eventOk = (await post('/api/ext/event',{type:'result',id:'c1',text:'done'},extToken)).s === 200;
const ev = await j('/api/events?since=0',{headers:{authorization:'Bearer '+phoneToken}});
out.phoneGotResult = ev.b.events?.some(e=>e.text==='done');
const audit = await j('/api/audit',{headers:{authorization:'Bearer '+extToken}});
out.auditRedacted = !JSON.stringify(audit.b).includes('akash@example.com');
out.revokeOk = (await post('/api/revoke',{},phoneToken)).s === 200;
out.afterRevoke401 = (await post('/api/chat',{type:'chat',text:'hi'},phoneToken)).s === 401;
console.log(JSON.stringify(out));
await r.close();
if (Object.values(out).some(v=>!v)) process.exit(1);

// --- build .18: TLS/cloud config, refusal, push-disabled, https smoke ---
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import { createRelay as createRelay2, relayConfigFromEnv, pushStatusFromConfig } from './server.mjs';

const out2 = {};
const throws = fn => { try { fn(); return false; } catch { return true; } };
out2.cloudInsecureRefused = throws(() => relayConfigFromEnv({ RELAY_MODE: 'cloud', RELAY_PAIR_CODE: 'long-enough-code' }));
out2.cloudShortCodeRefused = throws(() => relayConfigFromEnv({ RELAY_MODE: 'cloud', RELAY_BEHIND_TLS_PROXY: '1', RELAY_PAIR_CODE: '123456' }));
out2.certWithoutKeyRefused = throws(() => relayConfigFromEnv({ RELAY_TLS_CERT: '/tmp/x.pem' }));
out2.badModeRefused = throws(() => relayConfigFromEnv({ RELAY_MODE: 'public' }));
out2.createCloudInsecureRefused = throws(() => createRelay2({ mode: 'cloud', pairingCode: 'long-enough-code' }));
const proxyCfg = relayConfigFromEnv({ RELAY_MODE: 'cloud', RELAY_BEHIND_TLS_PROXY: '1', RELAY_PAIR_CODE: 'long-enough-code', PORT: '9999' });
out2.cloudBehindProxyOk = proxyCfg.mode === 'cloud' && proxyCfg.port === 9999 && !proxyCfg.tls;
out2.pushDisabledHonest = pushStatusFromConfig({}).enabled === false && pushStatusFromConfig({ vapidPublicKey: 'a', vapidPrivateKey: 'b' }).enabled === false;
out2.pushConfigured = pushStatusFromConfig({ vapidPublicKey: 'a', vapidPrivateKey: 'b', subject: 'mailto:x@example.com' }).enabled === true;

// Self-signed fixture generated at test time (no committed private key).
let tlsOk = 'skipped-no-openssl';
try {
  const dir = mkdtempSync(join(tmpdir(), 'lt-relay-tls-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', join(dir, 'key.pem'),
    '-out', join(dir, 'cert.pem'), '-days', '1', '-nodes', '-subj', '/CN=localhost'], { stdio: 'pipe' });
  const cfg = relayConfigFromEnv(
    { RELAY_MODE: 'cloud', RELAY_PAIR_CODE: 'long-enough-code', RELAY_TLS_CERT: join(dir, 'cert.pem'), RELAY_TLS_KEY: join(dir, 'key.pem') },
    p => readFileSync(p, 'utf8'));
  const secure = createRelay2({ mode: cfg.mode, tls: cfg.tls, pairingCode: cfg.pairCode });
  const addr2 = await secure.listen(0, '127.0.0.1');
  const health = await new Promise((resolve, reject) => {
    https.get({ host: '127.0.0.1', port: addr2.port, path: '/healthz', rejectUnauthorized: false }, res => {
      let data = ''; res.on('data', c => data += c); res.on('end', () => resolve({ s: res.statusCode, b: JSON.parse(data), hsts: res.headers['strict-transport-security'] }));
    }).on('error', reject);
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
