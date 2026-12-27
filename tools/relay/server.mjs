// LumaTrail relay. Node >=20, zero deps.
// Phone <-> this relay <-> extension (outbound long-poll).
// Remote can send chat/stop only. Approvals/consent/sign-in/payment are
// panel-only: no endpoint accepts them, in LAN or cloud mode.
//
// Modes (build .18):
// - lan (default): plain HTTP on a trusted home network, labelled as such.
// - cloud: TLS is mandatory. Either terminate TLS here (RELAY_TLS_CERT +
//   RELAY_TLS_KEY files) or run behind a TLS reverse proxy / platform
//   router that terminates TLS (RELAY_BEHIND_TLS_PROXY=1, e.g. Render,
//   Railway, Fly.io, Azure). Insecure cloud mode is refused at startup.
//   Cloud pairing also needs a long pairing secret (RELAY_PAIR_CODE,
//   >=12 chars) instead of the LAN 6-digit code.
// Push notifications are an interface only: disabled until VAPID keys +
// subject are configured (RELAY_VAPID_PUBLIC_KEY / _PRIVATE_KEY /
// RELAY_VAPID_SUBJECT). Status endpoints report the honest state.
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MAX_BODY = 16384,
  MAX_TEXT = 4000,
  PAIR_TTL = 10 * 60e3,
  TOKEN_TTL = 30 * 24 * 3600e3;
const MAX_QUEUE = 20,
  MAX_EVENTS = 200,
  MAX_WAITERS = 16;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const eq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const redact = t =>
  String(t)
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[redacted:email]')
    .slice(0, 80);

/** Push is enabled only with a full VAPID config; otherwise honestly disabled. */
export function pushStatusFromConfig(push) {
  if (!push?.vapidPublicKey || !push?.vapidPrivateKey)
    return { enabled: false, reason: 'push disabled: no VAPID keys configured on the relay' };
  if (!push.subject || !/^(mailto:|https:)/.test(push.subject))
    return { enabled: false, reason: 'push disabled: VAPID subject (mailto:/https:) not configured' };
  return { enabled: true, reason: 'push configured (VAPID); delivery still needs a live subscription' };
}

/**
 * Parses relay config from env. Throws (refuses to start) on insecure or
 * incomplete cloud/TLS configuration — fail closed, never downgrade.
 * `readFile` is injectable for tests.
 */
export function relayConfigFromEnv(env = process.env, readFile = p => readFileSync(p, 'utf8')) {
  const mode = (env.RELAY_MODE || 'lan').toLowerCase();
  if (mode !== 'lan' && mode !== 'cloud') throw new Error(`RELAY_MODE must be lan or cloud, got "${mode}"`);
  const certPath = env.RELAY_TLS_CERT || '';
  const keyPath = env.RELAY_TLS_KEY || '';
  if (!!certPath !== !!keyPath) throw new Error('RELAY_TLS_CERT and RELAY_TLS_KEY must be set together');
  let tls = null;
  if (certPath) {
    try {
      tls = { cert: readFile(certPath), key: readFile(keyPath) };
    } catch (e) {
      throw new Error(`cannot read TLS cert/key files: ${e.message}`);
    }
    if (!tls.cert.includes('BEGIN CERTIFICATE') || !tls.key.includes('PRIVATE KEY'))
      throw new Error('TLS cert/key files do not look like PEM certificate + private key');
  }
  const behindTlsProxy = env.RELAY_BEHIND_TLS_PROXY === '1';
  if (mode === 'cloud' && !tls && !behindTlsProxy)
    throw new Error(
      'insecure cloud mode refused: set RELAY_TLS_CERT+RELAY_TLS_KEY, or RELAY_BEHIND_TLS_PROXY=1 ' +
        'when a platform/reverse proxy terminates TLS in front of this process',
    );
  const pairCode = env.RELAY_PAIR_CODE || '';
  if (mode === 'cloud' && pairCode.length < 12)
    throw new Error(
      'cloud mode requires RELAY_PAIR_CODE of at least 12 characters (the LAN 6-digit code is not enough on the internet)',
    );
  const push = {
    vapidPublicKey: env.RELAY_VAPID_PUBLIC_KEY || '',
    vapidPrivateKey: env.RELAY_VAPID_PRIVATE_KEY || '',
    subject: env.RELAY_VAPID_SUBJECT || '',
  };
  return {
    mode,
    tls,
    behindTlsProxy,
    pairCode: pairCode || undefined,
    port: Number(env.PORT || env.RELAY_PORT || 8799),
    host: env.RELAY_HOST || '0.0.0.0',
    push,
    pushStatus: pushStatusFromConfig(push),
  };
}

export function createRelay(opts = {}) {
  const mode = opts.mode || 'lan';
  const tls = opts.tls || null;
  const behindTlsProxy = !!opts.behindTlsProxy;
  if (mode === 'cloud' && !tls && !behindTlsProxy)
    throw new Error('insecure cloud mode refused: TLS cert/key or a TLS-terminating proxy is required');
  if (mode === 'cloud' && (!opts.pairingCode || String(opts.pairingCode).length < 12))
    throw new Error('cloud mode requires a pairing code of at least 12 characters');
  const pairingCode = opts.pairingCode || String(crypto.randomInt(100000, 1000000));
  const pushStatus = pushStatusFromConfig(opts.push);
  const subscriptions = []; // push subscriptions, only when push is configured
  const pairCreated = Date.now();
  // Restart epoch (.30.2 eval): state is in-memory, so a restart
  // invalidates tokens and resets seq. Clients compare epoch and
  // re-pair/reset instead of polling forever with a dead token or a
  // `since` ahead of the new seq and silently missing every event.
  const epoch = crypto.randomBytes(8).toString('hex');
  let phoneHash = null,
    extHash = null,
    tokenExp = 0,
    seq = 0,
    pairAttempts = 0,
    pairConsumed = false;
  const pairAttemptsByIp = new Map();
  const queue = []; // commands for extension
  const events = []; // events for phone
  const audit = [];
  const waiters = { ext: [], phone: [] };
  const log = (kind, id, text = '') => {
    const line = `${new Date().toISOString()} ${kind} id=${id || '-'}${text ? ` text="${redact(text)}"` : ''}`;
    audit.push(line);
    if (audit.length > 500) audit.shift();
    if (opts.onAudit) opts.onAudit(line);
  };
  const wake = k => {
    waiters[k].splice(0).forEach(r => r());
  };
  const authed = (req, hash) => {
    const t = (req.headers.authorization || '').replace(/^Bearer\s+/, '');
    return hash && t && Date.now() < tokenExp && eq(sha(t), hash);
  };
  async function body(req) {
    let n = 0;
    const chunks = [];
    for await (const c of req) {
      n += c.length;
      if (n > MAX_BODY) throw new Error('too large');
      chunks.push(c);
    }
    return JSON.parse(Buffer.concat(chunks).toString() || '{}');
  }
  const send = (res, code, obj) => {
    res.writeHead(code, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(tls || behindTlsProxy ? { 'strict-transport-security': 'max-age=31536000' } : {}),
    });
    res.end(JSON.stringify(obj));
  };
  const wait = (k, ms) =>
    waiters[k].length >= MAX_WAITERS
      ? Promise.resolve()
      : new Promise(r => {
          const t = setTimeout(r, ms);
          waiters[k].push(() => {
            clearTimeout(t);
            r();
          });
        });

  // Push hook: interface only. Disabled until VAPID is configured; when
  // configured, an empty-payload Web Push (RFC 8292 VAPID) is attempted
  // and the real result reported. Never fakes delivery.
  async function notifyPush(event) {
    if (!pushStatus.enabled) return { delivered: false, reason: pushStatus.reason };
    if (!subscriptions.length) return { delivered: false, reason: 'push configured but no subscription registered' };
    if (opts.pushSend) {
      try {
        return { delivered: !!(await opts.pushSend(event, subscriptions)), reason: 'push provider contacted' };
      } catch {
        return { delivered: false, reason: 'push send failed' };
      }
    }
    return { delivered: false, reason: 'push configured; no sender wired in this build' };
  }

  const handler = async (req, res) => {
    const u = new URL(req.url, 'http://x');
    try {
      if (req.method === 'GET' && u.pathname === '/healthz')
        return send(res, 200, {
          ok: true,
          mode,
          tls: !!tls,
          behindTlsProxy,
          push: pushStatus,
          paired: !!phoneHash,
          epoch,
        });
      if (req.method === 'GET' && u.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html', 'x-content-type-options': 'nosniff' });
        return res.end(PAGE);
      }
      if (req.method === 'POST' && u.pathname === '/api/pair') {
        if (pairConsumed) return send(res, 410, { error: 'pairing code already used; restart relay to pair again' });
        if (Date.now() - pairCreated > PAIR_TTL)
          return send(res, 410, { error: 'pairing code expired; restart relay' });
        const ip = req.socket.remoteAddress || '?';
        const ipAttempts = (pairAttemptsByIp.get(ip) || 0) + 1;
        pairAttemptsByIp.set(ip, ipAttempts);
        if (++pairAttempts > 10 || ipAttempts > 10) return send(res, 429, { error: 'too many attempts' });
        const b = await body(req);
        if (!eq(sha(String(b.code || '')), sha(pairingCode))) {
          log('pair-fail');
          return send(res, 401, { error: 'bad code' });
        }
        const phoneToken = crypto.randomBytes(32).toString('hex');
        const extToken = crypto.randomBytes(32).toString('hex');
        pairConsumed = true; // one-time: the code never pairs a second phone, even after revoke
        queue.length = 0;
        events.length = 0;
        subscriptions.length = 0;
        seq = 0;
        phoneHash = sha(phoneToken);
        extHash = sha(extToken);
        tokenExp = Date.now() + TOKEN_TTL;
        log('paired');
        return send(res, 200, { phoneToken, extToken, expiresAt: tokenExp, epoch });
      }
      if (req.method === 'POST' && u.pathname === '/api/revoke') {
        if (!authed(req, phoneHash) && !authed(req, extHash)) return send(res, 401, { error: 'unauthorized' });
        phoneHash = extHash = null;
        tokenExp = 0;
        queue.length = 0;
        events.length = 0;
        subscriptions.length = 0;
        log('revoked');
        wake('ext');
        wake('phone');
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && u.pathname === '/api/push/subscribe') {
        if (!authed(req, phoneHash)) return send(res, 401, { error: 'unauthorized' });
        if (!pushStatus.enabled) return send(res, 501, { error: pushStatus.reason, push: pushStatus });
        const b = await body(req);
        if (typeof b.endpoint !== 'string' || !b.endpoint.startsWith('https://'))
          return send(res, 400, { error: 'bad subscription endpoint' });
        if (subscriptions.length < 5) subscriptions.push({ endpoint: b.endpoint.slice(0, 512), keys: b.keys || {} });
        log('push-subscribed');
        return send(res, 202, { ok: true, push: pushStatus });
      }
      if (req.method === 'POST' && u.pathname === '/api/chat') {
        if (!authed(req, phoneHash)) return send(res, 401, { error: 'unauthorized' });
        const b = await body(req);
        if (b.type && b.type !== 'chat' && b.type !== 'stop') {
          log('remote-approval-refused', b.id);
          return send(res, 403, { error: 'remote approvals are panel-only' });
        }
        const text = String(b.text || '').trim();
        if (b.type !== 'stop' && (!text || text.length > MAX_TEXT)) return send(res, 400, { error: 'bad text' });
        const cmd = {
          type: b.type === 'stop' ? 'stop' : 'chat',
          id: String(b.id || crypto.randomUUID()).slice(0, 64),
          text,
          at: Date.now(),
        };
        if (queue.length >= MAX_QUEUE) {
          // A stop must still get through: it evicts the oldest queued chat.
          const oldestChat = cmd.type === 'stop' ? queue.findIndex(c => c.type === 'chat') : -1;
          if (oldestChat < 0)
            return send(res, 429, { error: 'command queue full; wait for the extension to drain it' });
          queue.splice(oldestChat, 1);
        }
        queue.push(cmd);
        log(cmd.type, cmd.id, text);
        wake('ext');
        return send(res, 202, { ok: true, id: cmd.id });
      }
      if (req.method === 'GET' && u.pathname === '/api/ext/poll') {
        if (!authed(req, extHash)) return send(res, 401, { error: 'unauthorized' });
        if (!queue.length) await wait('ext', 20000);
        // Ack-based delivery (.25 J): poll does NOT drain. Commands stay
        // queued until the extension acks them, so a worker restart or
        // dropped response redelivers instead of losing the command.
        return send(res, 200, { commands: queue.slice(0, 20), epoch });
      }
      if (req.method === 'POST' && u.pathname === '/api/ext/ack') {
        if (!authed(req, extHash)) return send(res, 401, { error: 'unauthorized' });
        const b = await body(req);
        const ids = new Set((Array.isArray(b.ids) ? b.ids : []).slice(0, 50).map(x => String(x).slice(0, 64)));
        const before = queue.length;
        for (let i = queue.length - 1; i >= 0; i--) if (ids.has(queue[i].id)) queue.splice(i, 1);
        return send(res, 200, { ok: true, acked: before - queue.length });
      }
      if (req.method === 'POST' && u.pathname === '/api/ext/event') {
        if (!authed(req, extHash)) return send(res, 401, { error: 'unauthorized' });
        const b = await body(req);
        const ev = {
          seq: ++seq,
          type: String(b.type || 'status').slice(0, 32),
          id: String(b.id || '').slice(0, 64),
          status: b.status ? String(b.status).slice(0, 64) : undefined,
          text: b.text ? String(b.text).slice(0, 8000) : undefined,
          detail: b.detail ? String(b.detail).slice(0, 300) : undefined,
          at: Date.now(),
        };
        events.push(ev);
        if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
        log('event:' + ev.type, ev.id, ev.text || ev.detail || '');
        wake('phone');
        if (ev.type === 'result' || ev.type === 'needs-panel') void notifyPush(ev);
        return send(res, 200, { ok: true, seq });
      }
      if (req.method === 'GET' && u.pathname === '/api/events') {
        if (!authed(req, phoneHash)) return send(res, 401, { error: 'unauthorized' });
        const since = Number(u.searchParams.get('since') || 0);
        let out = events.filter(e => e.seq > since);
        if (!out.length) {
          await wait('phone', 20000);
          out = events.filter(e => e.seq > since);
        }
        return send(res, 200, { events: out, seq, epoch });
      }
      if (req.method === 'GET' && u.pathname === '/api/audit') {
        if (!authed(req, extHash)) return send(res, 401, { error: 'unauthorized' });
        return send(res, 200, { audit });
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      return send(res, 400, { error: String(e.message || e) });
    }
  };
  const server = tls ? https.createServer({ cert: tls.cert, key: tls.key }, handler) : http.createServer(handler);
  return {
    server,
    pairingCode,
    audit,
    queue,
    events,
    mode,
    epoch,
    tls: !!tls,
    pushStatus,
    notifyPush,
    listen: (port = 8799, host = '0.0.0.0') => new Promise(r => server.listen(port, host, () => r(server.address()))),
    close: () => new Promise(r => server.close(r)),
  };
}

const PAGE = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<title>LumaTrail relay</title><style>body{font-family:system-ui;margin:16px;background:#0b1220;color:#e8eefc}input,button{font-size:16px;padding:10px;border-radius:10px} #log{white-space:pre-wrap;margin:12px 0}</style>
<h2>LumaTrail</h2><div id=pair><input id=code placeholder="Pairing code"> <button onclick=pair()>Pair</button></div>
<div id=chat hidden><div id=log></div><input id=text style="width:70%" placeholder="Message your browser agent"> <button onclick=send()>Send</button> <button onclick=stop()>Stop</button> <button onclick=revoke()>Revoke</button>
<p>Approvals, sign-in and payment stay in the extension panel.</p></div>
<script>
let tok=localStorage.getItem('lt-relay-token'),since=0;
const $=id=>document.getElementById(id), log=t=>{$('log').textContent+=t+'\\n'};
if(tok){$('pair').hidden=true;$('chat').hidden=false;poll()}
async function pair(){const r=await fetch('/api/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:$('code').value})});const j=await r.json();if(!r.ok)return alert(j.error);tok=j.phoneToken;localStorage.setItem('lt-relay-token',tok);log('Paired. Extension token (paste in Settings > Data > Relay): '+j.extToken);$('pair').hidden=true;$('chat').hidden=false;poll()}
async function send(){const text=$('text').value;$('text').value='';log('You: '+text);await fetch('/api/chat',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+tok},body:JSON.stringify({type:'chat',id:crypto.randomUUID(),text})})}
async function stop(){await fetch('/api/chat',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+tok},body:JSON.stringify({type:'stop',id:crypto.randomUUID()})});log('Stop sent')}
async function revoke(){await fetch('/api/revoke',{method:'POST',headers:{authorization:'Bearer '+tok}});localStorage.removeItem('lt-relay-token');location.reload()}
let ep=null;async function poll(){while(tok){try{const r=await fetch('/api/events?since='+since,{headers:{authorization:'Bearer '+tok}});if(r.status===401){localStorage.removeItem('lt-relay-token');tok=null;log('Relay restarted or token revoked — pair again.');document.getElementById('pair').hidden=false;document.getElementById('chat').hidden=true;return}const j=await r.json();if(ep&&j.epoch&&j.epoch!==ep){since=0;log('Relay restarted — events reset.')}ep=j.epoch||ep;for(const e of j.events||[]){since=e.seq;log(e.type+': '+(e.text||e.detail||e.status||''))}}catch(e){await new Promise(r=>setTimeout(r,2000))}}}
</script>`;

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let config;
  try {
    config = relayConfigFromEnv();
  } catch (e) {
    console.error(`LumaTrail relay refused to start: ${e.message}`);
    process.exit(1);
  }
  const relay = createRelay({
    mode: config.mode,
    tls: config.tls,
    behindTlsProxy: config.behindTlsProxy,
    pairingCode: config.pairCode,
    push: config.push,
    onAudit: l => console.log(l),
  });
  const addr = await relay.listen(config.port, config.host);
  const scheme = config.tls ? 'https' : 'http';
  console.log(
    `LumaTrail relay (${config.mode}${config.tls ? ', TLS' : config.behindTlsProxy ? ', behind TLS proxy' : ', plain HTTP LAN only'}) on ${scheme}://<host>:${addr.port}  pairing code: ${relay.pairingCode} (10 min)`,
  );
  console.log(`Push: ${config.pushStatus.reason}`);
  console.log(
    'Phone: open that URL, enter code. Extension: Settings > Data > Relay, paste relay URL + extension token shown on phone.',
  );
  const shutdown = () => {
    relay.close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
