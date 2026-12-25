// Synthetic sync+auth server test: email/password, fake Google (local
// JWKS + token endpoint, test-only env), magic link via fake SMTP,
// sessions/revoke, recovery wrap, ciphertext blobs. No real account/data.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { generateKeyPairSync, createSign } from 'node:crypto';

let pass = 0, fail = 0;
const check = (name, ok) => { console.log(ok ? 'PASS' : 'FAIL', name); ok ? pass++ : fail++; };

// ---- fake Google -------------------------------------------------------
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' };
const CLIENT_ID = '123-test.apps.googleusercontent.com';
const b64url = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function idToken(claims) {
  const head = b64url({ alg: 'RS256', kid: 'test-key-1', typ: 'JWT' });
  const body = b64url({
    iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: 'google-sub-1',
    email: 'synthetic@example.com', email_verified: true,
    exp: Math.floor(Date.now() / 1000) + 3600, ...claims,
  });
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${signer.sign(privateKey).toString('base64url')}`;
}
let nextClaims = {};
const fakeGoogle = createServer((req, res) => {
  if (req.url === '/jwks') { res.end(JSON.stringify({ keys: [jwk] })); return; }
  if (req.url === '/token') {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const p = new URLSearchParams(raw);
      if (p.get('code') !== 'good-code' || !p.get('code_verifier')) {
        res.writeHead(400); res.end('{}'); return;
      }
      res.end(JSON.stringify({ id_token: idToken(nextClaims), access_token: 'x', expires_in: 3600 }));
    });
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise(r => fakeGoogle.listen(0, '127.0.0.1', r));
const googleBase = `http://127.0.0.1:${fakeGoogle.address().port}`;

// ---- fake SMTP ---------------------------------------------------------
let smtpData = '';
const fakeSmtp = netServer(socket => {
  socket.write('220 fake ESMTP\r\n');
  let inData = false;
  socket.on('data', chunk => {
    const text = chunk.toString();
    if (inData) {
      smtpData += text;
      if (text.includes('\r\n.\r\n')) { inData = false; socket.write('250 queued\r\n'); }
      return;
    }
    for (const line of text.split('\r\n').filter(Boolean)) {
      if (line.startsWith('DATA')) { inData = true; socket.write('354 go\r\n'); }
      else if (line === 'AUTH LOGIN') socket.write('334 VXNlcm5hbWU6\r\n');
      else if (/^[A-Za-z0-9+/=]+$/.test(line) && line.length > 3) socket.write('334 UGFzc3dvcmQ6\r\n');
      else socket.write('250 ok\r\n');
    }
  });
});
await new Promise(r => fakeSmtp.listen(0, '127.0.0.1', r));

process.env.SYNC_DATA_FILE = join(mkdtempSync(join(tmpdir(), 'lt-sync-')), 'data.json');
process.env.PORT = '0';
process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
process.env.ALLOW_TEST_ENDPOINTS = '1';
process.env.GOOGLE_TOKEN_URL = `${googleBase}/token`;
process.env.GOOGLE_JWKS_URL = `${googleBase}/jwks`;
process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = String(fakeSmtp.address().port);
process.env.SMTP_FROM = 'lumatrail@example.test';
process.env.MAGIC_LINK_DEBUG_RETURN_TOKEN = '1'; // synthetic test hook only

const { server } = await import('./server.mjs');
await new Promise(r => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, path, body, token, headers = {}) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

const health = await call('GET', '/health');
check('health ciphertextOnly', health.json.ciphertextOnly === true);
const methods = await call('GET', '/v1/auth/methods');
check('methods: google+magic configured', methods.json.google?.configured === true && methods.json.magicLink?.configured === true);

const reg = await call('POST', '/v1/register', { email: 'synthetic@example.com', password: 'synthetic-password', deviceLabel: 'Laptop' });
check('register', reg.status === 200 && !!reg.json.token && !!reg.json.sessionId);
const token = reg.json.token;
check('unauth refused', (await call('GET', '/v1/blobs')).status === 401);

// Google: links to the existing email account, verified ID token only.
const g = await call('POST', '/v1/auth/google', {
  code: 'good-code', codeVerifier: 'v'.repeat(48), redirectUri: 'https://ext.chromiumapp.org/',
  clientId: CLIENT_ID, deviceLabel: 'Phone Chrome',
});
check('google sign-in links account', g.status === 200 && !!g.json.token && g.json.email === 'synthetic@example.com');
nextClaims = { aud: 'other.apps.googleusercontent.com' };
check('google wrong audience 401', (await call('POST', '/v1/auth/google', {
  code: 'good-code', codeVerifier: 'v'.repeat(48), redirectUri: 'https://ext.chromiumapp.org/', clientId: CLIENT_ID,
})).status === 401);
nextClaims = { email_verified: false };
check('google unverified email 401', (await call('POST', '/v1/auth/google', {
  code: 'good-code', codeVerifier: 'v'.repeat(48), redirectUri: 'https://ext.chromiumapp.org/', clientId: CLIENT_ID,
})).status === 401);
nextClaims = {};
check('google client mismatch 400', (await call('POST', '/v1/auth/google', {
  code: 'good-code', codeVerifier: 'v'.repeat(48), redirectUri: 'x', clientId: 'nope.apps.googleusercontent.com',
})).status === 400);

// Sessions / devices.
const sessions = await call('GET', '/v1/sessions', null, token);
check('sessions list 2 devices, current marked',
  sessions.json.sessions?.length === 2 && sessions.json.sessions.some(s => s.current && s.deviceLabel === 'Laptop'));
const other = sessions.json.sessions.find(s => !s.current);
check('revoke other device', (await call('DELETE', `/v1/sessions/${other.id}`, null, token)).status === 200);
check('revoked token refused', (await call('GET', '/v1/blobs', null, g.json.token)).status === 401);

// Magic link via fake SMTP, single use.
const magic = await call('POST', '/v1/auth/magic-link', { email: 'synthetic@example.com' });
check('magic link sent', magic.status === 200 && magic.json.sent === true && smtpData.includes(magic.json.debugToken));
const consumed = await call('POST', '/v1/auth/magic-link/consume', { token: magic.json.debugToken, deviceLabel: 'Tablet' });
check('magic consume signs in', consumed.status === 200 && !!consumed.json.token);
check('magic reuse refused', (await call('POST', '/v1/auth/magic-link/consume', { token: magic.json.debugToken })).status === 401);
const revokeOthers = await call('POST', '/v1/sessions/revoke-others', {}, token);
check('revoke-others', revokeOthers.status === 200 && revokeOthers.json.revoked === 1);
check('magic session revoked', (await call('GET', '/v1/blobs', null, consumed.json.token)).status === 401);

// Recovery wrap: opaque envelope only.
const wrap = { v: 1, kind: 'lumatrail-recovery-wrap', salt: 'c2FsdA==', iv: 'aXY=', ciphertext: 'Y2lwaGVy', createdAt: Date.now() };
check('recovery wrap put', (await call('PUT', '/v1/recovery-wrap', wrap, token)).status === 200);
check('recovery wrap get', (await call('GET', '/v1/recovery-wrap', null, token)).json.ciphertext === 'Y2lwaGVy');
check('bad recovery wrap refused', (await call('PUT', '/v1/recovery-wrap', { kind: 'x' }, token)).status === 400);

// Ciphertext blobs (unchanged behaviour).
const env = { v: 1, kind: 'lumatrail-sync', category: 'memory', version: 1, updatedAt: Date.now(), deviceId: 'dev1', salt: 'c2FsdA==', iv: 'aXY=', ciphertext: 'Y2lwaGVy' };
check('push v1', (await call('PUT', '/v1/blobs/memory', env, token)).status === 200);
check('stale push 409', (await call('PUT', '/v1/blobs/memory', env, token)).status === 409);
check('plaintext envelope refused', (await call('PUT', '/v1/blobs/memory', { ...env, version: 2, ciphertext: '' }, token)).status === 400);
const got = await call('GET', '/v1/blobs/memory', null, token);
check('pull ciphertext', got.json.ciphertext === 'Y2lwaGVy');
const tomb = { ...env, version: 2, ciphertext: '', salt: '', iv: '', tombstone: true };
check('tombstone v2', (await call('PUT', '/v1/blobs/memory', tomb, token)).status === 200);
const list = await call('GET', '/v1/blobs', null, token);
check('list metadata', list.json.blobs?.[0]?.tombstone === true);
check('bad login 401', (await call('POST', '/v1/login', { email: 'synthetic@example.com', password: 'wrong-password' })).status === 401);
check('email normalized login', (await call('POST', '/v1/login',
  { email: '  Synthetic@Example.COM ', password: 'synthetic-password' })).status === 200);
let lastStatus = 0;
for (let i = 0; i < 11; i++)
  lastStatus = (await call('POST', '/v1/login', { email: 'ratelimit@example.com', password: 'wrong-password' })).status;
check('auth rate limit 429', lastStatus === 429);
const healthRes = await fetch(base + '/health');
check('ready endpoint', (await call('GET', '/ready')).json.ready === true);
check('error code additive', (await call('GET', '/v1/blobs')).json.code === 'unauthorized');
check('security headers', healthRes.headers.get('x-content-type-options') === 'nosniff'
  && healthRes.headers.get('cache-control') === 'no-store');
check('logout', (await call('POST', '/v1/logout', {}, token)).status === 200);
check('logged-out token refused', (await call('GET', '/v1/blobs', null, token)).status === 401);
const relogin = await call('POST', '/v1/login', { email: 'synthetic@example.com', password: 'synthetic-password' });
check('delete account needs confirm', (await call('DELETE', '/v1/account', {}, relogin.json.token)).status === 400);
check('delete account', (await call('DELETE', '/v1/account', { confirm: 'delete-my-account' }, relogin.json.token)).status === 200);
check('deleted account cannot login', (await call('POST', '/v1/login',
  { email: 'synthetic@example.com', password: 'synthetic-password' })).status === 401);

server.close();
fakeGoogle.close();
fakeSmtp.close();
console.log(`sync server: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
