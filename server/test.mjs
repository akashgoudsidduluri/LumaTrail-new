// Synthetic sync+auth server test: email/password, fake Google (local
// JWKS + token endpoint, test-only env), magic link via fake SMTP,
// sessions/revoke, recovery wrap, ciphertext blobs. No real account/data.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { generateKeyPairSync, createSign } from 'node:crypto';

let pass = 0,
  fail = 0;
const check = (name, ok) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  ok ? pass++ : fail++;
};

// ---- fake Google -------------------------------------------------------
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' };
const CLIENT_ID = '123-test.apps.googleusercontent.com';
const b64url = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function idToken(claims) {
  const head = b64url({ alg: 'RS256', kid: 'test-key-1', typ: 'JWT' });
  const body = b64url({
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    sub: 'google-sub-1',
    email: 'synthetic@example.com',
    email_verified: true,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...claims,
  });
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${body}`);
  return `${head}.${body}.${signer.sign(privateKey).toString('base64url')}`;
}
let nextClaims = {};
const fakeGoogle = createServer((req, res) => {
  if (req.url === '/jwks') {
    res.end(JSON.stringify({ keys: [jwk] }));
    return;
  }
  if (req.url === '/token') {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const p = new URLSearchParams(raw);
      if (p.get('code') !== 'good-code' || !p.get('code_verifier')) {
        res.writeHead(400);
        res.end('{}');
        return;
      }
      res.end(JSON.stringify({ id_token: idToken(nextClaims), access_token: 'x', expires_in: 3600 }));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise(r => fakeGoogle.listen(0, '127.0.0.1', r));
const googleBase = `http://127.0.0.1:${fakeGoogle.address().port}`;

// ---- fake SMTP ---------------------------------------------------------
let smtpData = '';
let smtpCommands = '';
const fakeSmtp = netServer(socket => {
  socket.write('220 fake ESMTP\r\n');
  let inData = false;
  socket.on('data', chunk => {
    const text = chunk.toString();
    smtpCommands += text;
    if (inData) {
      smtpData += text;
      if (text.includes('\r\n.\r\n')) {
        inData = false;
        socket.write('250 queued\r\n');
      }
      return;
    }
    for (const line of text.split('\r\n').filter(Boolean)) {
      if (line.startsWith('DATA')) {
        inData = true;
        socket.write('354 go\r\n');
      } else if (line === 'AUTH LOGIN') socket.write('334 VXNlcm5hbWU6\r\n');
      else if (/^[A-Za-z0-9+/=]+$/.test(line) && line.length > 3) socket.write('334 UGFzc3dvcmQ6\r\n');
      else socket.write('250 ok\r\n');
    }
  });
});
await new Promise(r => fakeSmtp.listen(0, '0.0.0.0', r));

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

const { server, __testStore } = await import('./server.mjs');
await new Promise(r => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, path, body, token, headers = {}) => {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

// Legacy seed (.25 F): new unverified accounts can no longer plant data
// (verified-upload gate), so claim/quarantine scenarios seed a pre-gate
// legacy account by flipping verified on to plant, then back off.
const seedLegacy = async (email, plant) => {
  const account = await __testStore.accountByEmail(email);
  await __testStore.setEmailVerified(account.id, true);
  const result = await plant();
  await __testStore.setEmailVerified(account.id, false);
  return result;
};
const health = await call('GET', '/health');
check(
  'health reports storage + metadata honestly',
  health.json.ok === true && !!health.json.storage && !!health.json.accountMetadata,
);
const methods = await call('GET', '/v1/auth/methods');
check(
  'methods: google+magic configured',
  methods.json.google?.configured === true && methods.json.magicLink?.configured === true,
);

const reg = await call('POST', '/v1/register', {
  email: 'synthetic@example.com',
  password: 'synthetic-password',
  deviceLabel: 'Laptop',
});
check('register', reg.status === 200 && !!reg.json.token && !!reg.json.sessionId);
let token = reg.json.token;
check('unauth refused', (await call('GET', '/v1/blobs')).status === 401);

// Google meeting an unverified password account (.24): no silent purge.
// Without password proof it is 409 link-required and nothing changes;
// with the account password it links and keeps password + data.
const gNoProof = await call('POST', '/v1/auth/google', {
  code: 'good-code',
  codeVerifier: 'v'.repeat(48),
  redirectUri: 'https://ext.chromiumapp.org/',
  clientId: CLIENT_ID,
  deviceLabel: 'Phone Chrome',
});
check(
  'google claim without proof is 409 link-required',
  gNoProof.status === 409 && gNoProof.json.code === 'link-required' && !gNoProof.json.token,
);
check(
  'link-required changed nothing: password session still works',
  (await call('GET', '/v1/blobs', null, token)).status === 200,
);
const gWrongProof = await call('POST', '/v1/auth/google', {
  code: 'good-code',
  codeVerifier: 'v'.repeat(48),
  redirectUri: 'https://ext.chromiumapp.org/',
  clientId: CLIENT_ID,
  password: 'wrong-password-1',
});
check(
  'google claim with wrong password proof 401, nothing changed',
  gWrongProof.status === 401 && (await call('GET', '/v1/blobs', null, token)).status === 200,
);
const g = await call('POST', '/v1/auth/google', {
  code: 'good-code',
  codeVerifier: 'v'.repeat(48),
  redirectUri: 'https://ext.chromiumapp.org/',
  clientId: CLIENT_ID,
  deviceLabel: 'Phone Chrome',
  password: 'synthetic-password',
});
check(
  'google sign-in links account with password proof',
  g.status === 200 && !!g.json.token && g.json.email === 'synthetic@example.com' && g.json.linked === true,
);
// Linking revokes prior sessions (fresh start) but KEEPS the password.
check('link revokes pre-link session', (await call('GET', '/v1/blobs', null, token)).status === 401);
const keptLogin = await call('POST', '/v1/login', { email: 'synthetic@example.com', password: 'synthetic-password' });
check('link keeps account password working', keptLogin.status === 200);
await call('POST', '/v1/logout', {}, keptLogin.json.token);
token = g.json.token;
nextClaims = { aud: 'other.apps.googleusercontent.com' };
check(
  'google wrong audience 401',
  (
    await call('POST', '/v1/auth/google', {
      code: 'good-code',
      codeVerifier: 'v'.repeat(48),
      redirectUri: 'https://ext.chromiumapp.org/',
      clientId: CLIENT_ID,
    })
  ).status === 401,
);
nextClaims = { email_verified: false };
check(
  'google unverified email 401',
  (
    await call('POST', '/v1/auth/google', {
      code: 'good-code',
      codeVerifier: 'v'.repeat(48),
      redirectUri: 'https://ext.chromiumapp.org/',
      clientId: CLIENT_ID,
    })
  ).status === 401,
);
nextClaims = {};
check(
  'google client mismatch 400',
  (
    await call('POST', '/v1/auth/google', {
      code: 'good-code',
      codeVerifier: 'v'.repeat(48),
      redirectUri: 'x',
      clientId: 'nope.apps.googleusercontent.com',
    })
  ).status === 400,
);

// Sessions / devices: second Google sign-in = second device.
const g2 = await call('POST', '/v1/auth/google', {
  code: 'good-code',
  codeVerifier: 'v'.repeat(48),
  redirectUri: 'https://ext.chromiumapp.org/',
  clientId: CLIENT_ID,
  deviceLabel: 'Laptop',
});
const sessions = await call('GET', '/v1/sessions', null, token);
check(
  'sessions list 2 devices, current marked',
  sessions.json.sessions?.length === 2 &&
    sessions.json.sessions.some(s => s.current && s.deviceLabel === 'Phone Chrome'),
);
const other = sessions.json.sessions.find(s => !s.current);
check('revoke other device', (await call('DELETE', `/v1/sessions/${other.id}`, null, token)).status === 200);
check('revoked token refused', (await call('GET', '/v1/blobs', null, g2.json.token)).status === 401);

// Magic link via fake SMTP, single use.
const magic = await call('POST', '/v1/auth/magic-link', { email: 'synthetic@example.com' });
check('magic link sent', magic.status === 200 && magic.json.sent === true && smtpData.includes(magic.json.debugToken));
const consumed = await call('POST', '/v1/auth/magic-link/consume', {
  token: magic.json.debugToken,
  deviceLabel: 'Tablet',
});
check('magic consume signs in', consumed.status === 200 && !!consumed.json.token);
check(
  'magic reuse refused',
  (await call('POST', '/v1/auth/magic-link/consume', { token: magic.json.debugToken })).status === 401,
);
const revokeOthers = await call('POST', '/v1/sessions/revoke-others', {}, token);
check('revoke-others', revokeOthers.status === 200 && revokeOthers.json.revoked >= 1);
check('magic session revoked', (await call('GET', '/v1/blobs', null, consumed.json.token)).status === 401);

// Recovery wrap: opaque envelope only.
const wrap = {
  v: 1,
  kind: 'lumatrail-recovery-wrap',
  salt: 'MDEyMzQ1Njc4OWFiY2RlZg==',
  iv: 'MDEyMzQ1Njc4OWFi',
  ciphertext: 'Y2lwaGVydGV4dC1jaXBoZXJ0ZXh0LTAxMjM0NTY3ODk=',
  createdAt: Date.now(),
};
check('recovery wrap put', (await call('PUT', '/v1/recovery-wrap', wrap, token)).status === 200);
check(
  'recovery wrap get',
  (await call('GET', '/v1/recovery-wrap', null, token)).json.ciphertext ===
    'Y2lwaGVydGV4dC1jaXBoZXJ0ZXh0LTAxMjM0NTY3ODk=',
);
check('bad recovery wrap refused', (await call('PUT', '/v1/recovery-wrap', { kind: 'x' }, token)).status === 400);

// Ciphertext blobs (unchanged behaviour).
const env = {
  v: 1,
  kind: 'lumatrail-sync',
  category: 'memory',
  version: 1,
  updatedAt: Date.now(),
  deviceId: 'dev1',
  salt: 'MDEyMzQ1Njc4OWFiY2RlZg==',
  iv: 'MDEyMzQ1Njc4OWFi',
  ciphertext: 'Y2lwaGVydGV4dC1jaXBoZXJ0ZXh0LTAxMjM0NTY3ODk=',
};
check('push v1', (await call('PUT', '/v1/blobs/memory', env, token)).status === 200);
check('stale push 409', (await call('PUT', '/v1/blobs/memory', env, token)).status === 409);
check(
  'plaintext envelope refused',
  (await call('PUT', '/v1/blobs/memory', { ...env, version: 2, ciphertext: '' }, token)).status === 400,
);
const got = await call('GET', '/v1/blobs/memory', null, token);
check('pull ciphertext', got.json.ciphertext === 'Y2lwaGVydGV4dC1jaXBoZXJ0ZXh0LTAxMjM0NTY3ODk=');
const tomb = { ...env, version: 2, ciphertext: '', salt: '', iv: '', tombstone: true };
check('tombstone v2', (await call('PUT', '/v1/blobs/memory', tomb, token)).status === 200);
// Version poisoning (.30.2 eval): a tombstone at 2^31-1 must not pin cursors.
check(
  'version poison jump refused',
  (await call('PUT', '/v1/blobs/memory', { ...tomb, version: 2147483647 }, token)).status === 400,
);
check(
  'honest next version still accepted',
  (await call('PUT', '/v1/blobs/memory', { ...tomb, version: 3 }, token)).status === 200,
);
const list = await call('GET', '/v1/blobs', null, token);
check('list metadata', list.json.blobs?.[0]?.tombstone === true);
check(
  'bad login 401',
  (await call('POST', '/v1/login', { email: 'synthetic@example.com', password: 'wrong-password' })).status === 401,
);
check(
  'kept password works with normalized email',
  (await call('POST', '/v1/login', { email: '  Synthetic@Example.COM ', password: 'synthetic-password' })).status ===
    200,
);
let lastStatus = 0;
for (let i = 0; i < 11; i++)
  lastStatus = (await call('POST', '/v1/login', { email: 'ratelimit@example.com', password: 'wrong-password' })).status;
check('auth rate limit 429', lastStatus === 429);
const healthRes = await fetch(base + '/health');
check('ready endpoint', (await call('GET', '/ready')).json.ready === true);
check('error code additive', (await call('GET', '/v1/blobs')).json.code === 'unauthorized');
check(
  'security headers',
  healthRes.headers.get('x-content-type-options') === 'nosniff' &&
    healthRes.headers.get('cache-control') === 'no-store',
);
check('logout', (await call('POST', '/v1/logout', {}, token)).status === 200);
check('logged-out token refused', (await call('GET', '/v1/blobs', null, token)).status === 401);
const relogin = await call('POST', '/v1/auth/google', {
  code: 'good-code',
  codeVerifier: 'v'.repeat(48),
  redirectUri: 'https://ext.chromiumapp.org/',
  clientId: CLIENT_ID,
});
check('delete account needs confirm', (await call('DELETE', '/v1/account', {}, relogin.json.token)).status === 400);
check(
  'delete account',
  (await call('DELETE', '/v1/account', { confirm: 'delete-my-account' }, relogin.json.token)).status === 200,
);
check(
  'deleted account cannot login',
  (await call('POST', '/v1/login', { email: 'synthetic@example.com', password: 'synthetic-password' })).status === 401,
);

// Envelope schema: cross-category replay + junk refused server-side.
const relogin2 = await call('POST', '/v1/register', { email: 'schema@example.com', password: 'synthetic-password' });
check(
  'cross-category envelope refused',
  (await call('PUT', '/v1/blobs/settings', env, relogin2.json.token)).status === 400,
);
check(
  'envelope junk field refused',
  (await call('PUT', '/v1/blobs/memory', { ...env, version: 9, extra: 1 }, relogin2.json.token)).status === 400,
);
check(
  'envelope bad salt refused',
  (await call('PUT', '/v1/blobs/memory', { ...env, version: 9, salt: 'c2FsdA==' }, relogin2.json.token)).status === 400,
);
const badJson = await fetch(base + '/v1/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: '{nope',
});
check('invalid JSON 400 not 500', badJson.status === 400);
check('array body 400', (await call('POST', '/v1/login', [1, 2])).status === 400);

// Pre-registration takeover vs legitimate migration (.24): attacker
// password-registers the victim email and plants blob + recovery wrap.
// The victim's verified Google sign-in WITHOUT proof must 409 and change
// nothing (it cannot tell attacker from owner); the explicit confirmed
// claim quarantines the planted data (not trusted, not deleted),
// revokes the attacker's password/sessions, and the quarantined data
// can only come back with the OLD password.
const preReg = await call('POST', '/v1/register', {
  email: 'victim@example.com',
  password: 'attacker-password',
  deviceLabel: 'Attacker',
});
check('pre-register victim email', preReg.status === 200 && !!preReg.json.token);
check(
  'new unverified account cannot plant blob/wrap (verified gate)',
  (await call('PUT', '/v1/blobs/memory', env, preReg.json.token)).status === 403 &&
    (await call('PUT', '/v1/recovery-wrap', wrap, preReg.json.token)).status === 403,
);
check(
  'legacy attacker plants blob + recovery wrap (pre-gate seed)',
  await seedLegacy(
    'victim@example.com',
    async () =>
      (await call('PUT', '/v1/blobs/memory', env, preReg.json.token)).status === 200 &&
      (await call('PUT', '/v1/blobs/settings', { ...env, category: 'settings' }, preReg.json.token)).status === 200 &&
      (await call('PUT', '/v1/recovery-wrap', wrap, preReg.json.token)).status === 200,
  ),
);
nextClaims = { sub: 'google-sub-victim', email: 'victim@example.com' };
const victimNoProof = await call('POST', '/v1/auth/google', {
  code: 'good-code',
  codeVerifier: 'v'.repeat(48),
  redirectUri: 'https://ext.chromiumapp.org/',
  clientId: CLIENT_ID,
  deviceLabel: 'Victim',
});
check(
  'victim google without proof 409 link-required, hasSyncData named',
  victimNoProof.status === 409 &&
    victimNoProof.json.code === 'link-required' &&
    victimNoProof.json.hasSyncData === true,
);
check(
  '409 changed nothing: attacker session + data intact',
  (await call('GET', '/v1/blobs/memory', null, preReg.json.token)).status === 200,
);
const victimGoogle = await call('POST', '/v1/auth/google', {
  code: 'good-code',
  codeVerifier: 'v'.repeat(48),
  redirectUri: 'https://ext.chromiumapp.org/',
  clientId: CLIENT_ID,
  deviceLabel: 'Victim',
  confirmPurge: 'purge-unverified-account',
});
nextClaims = {};
check(
  'explicit claim quarantines planted data',
  victimGoogle.status === 200 &&
    !!victimGoogle.json.token &&
    victimGoogle.json.quarantined?.blobsQuarantined === 2 &&
    victimGoogle.json.quarantined?.recoveryQuarantined === 1,
);
check('claim revokes pre-reg session', (await call('GET', '/v1/blobs', null, preReg.json.token)).status === 401);
check(
  'claim revokes pre-reg password',
  (await call('POST', '/v1/login', { email: 'victim@example.com', password: 'attacker-password' })).status === 401,
);
check(
  'victim session works, planted data not trusted/live',
  (await call('GET', '/v1/blobs', null, victimGoogle.json.token)).json.blobs?.length === 0 &&
    (await call('GET', '/v1/blobs/memory', null, victimGoogle.json.token)).status === 404 &&
    (await call('GET', '/v1/recovery-wrap', null, victimGoogle.json.token)).status === 404,
);
const quarantineStatus = await call('GET', '/v1/account/quarantine', null, victimGoogle.json.token);
check(
  'quarantine status reports counts + expiry',
  quarantineStatus.json.quarantined === true &&
    quarantineStatus.json.blobs === 2 &&
    quarantineStatus.json.recovery === true &&
    quarantineStatus.json.expiresAt > Date.now(),
);
check(
  'quarantine restore needs old password',
  (await call('POST', '/v1/account/quarantine/restore', { password: 'not-the-password' }, victimGoogle.json.token))
    .status === 401,
);
// A verified account's own data is NOT quarantined on later sign-ins.
check(
  'victim plants own blob + wrap',
  (await call('PUT', '/v1/blobs/memory', env, victimGoogle.json.token)).status === 200 &&
    (await call('PUT', '/v1/recovery-wrap', wrap, victimGoogle.json.token)).status === 200,
);
nextClaims = { sub: 'google-sub-victim', email: 'victim@example.com' };
const victimAgain = await call('POST', '/v1/auth/google', {
  code: 'good-code',
  codeVerifier: 'v'.repeat(48),
  redirectUri: 'https://ext.chromiumapp.org/',
  clientId: CLIENT_ID,
  deviceLabel: 'Victim again',
});
nextClaims = {};
check(
  'verified re-login keeps own blob + wrap',
  victimAgain.status === 200 &&
    (await call('GET', '/v1/blobs/memory', null, victimAgain.json.token)).status === 200 &&
    (await call('GET', '/v1/recovery-wrap', null, victimAgain.json.token)).status === 200,
);
check(
  'quarantine restore conflicts with live data, overwrites nothing',
  (await call('POST', '/v1/account/quarantine/restore', { password: 'attacker-password' }, victimAgain.json.token))
    .status === 409,
);

// Legitimate migration: owner syncs with email/password, then Google
// same email with password proof — data, recovery and password survive.
const legit = await call('POST', '/v1/register', { email: 'legit@example.com', password: 'legit-password-1' });
check(
  'legit legacy register + sync (pre-gate seed)',
  legit.status === 200 &&
    (await seedLegacy(
      'legit@example.com',
      async () =>
        (await call('PUT', '/v1/blobs/memory', env, legit.json.token)).status === 200 &&
        (await call('PUT', '/v1/recovery-wrap', wrap, legit.json.token)).status === 200,
    )),
);
nextClaims = { sub: 'google-sub-legit', email: 'legit@example.com' };
const legitGoogle = await call('POST', '/v1/auth/google', {
  code: 'good-code',
  codeVerifier: 'v'.repeat(48),
  redirectUri: 'https://ext.chromiumapp.org/',
  clientId: CLIENT_ID,
  password: 'legit-password-1',
});
nextClaims = {};
check(
  'legit google migration keeps blob + recovery + password',
  legitGoogle.status === 200 &&
    (await call('GET', '/v1/blobs/memory', null, legitGoogle.json.token)).status === 200 &&
    (await call('GET', '/v1/recovery-wrap', null, legitGoogle.json.token)).status === 200 &&
    (await call('POST', '/v1/login', { email: 'legit@example.com', password: 'legit-password-1' })).status === 200,
);

// Authenticated linking: password session links Google, data untouched;
// a different Google email is refused.
const linkMe = await call('POST', '/v1/register', { email: 'linkme@example.com', password: 'linkme-password' });
await seedLegacy('linkme@example.com', () => call('PUT', '/v1/blobs/memory', env, linkMe.json.token));
nextClaims = { sub: 'google-sub-other', email: 'someone-else@example.com' };
check(
  'link-google refuses mismatched email',
  (
    await call(
      'POST',
      '/v1/auth/link-google',
      {
        code: 'good-code',
        codeVerifier: 'v'.repeat(48),
        redirectUri: 'https://ext.chromiumapp.org/',
        clientId: CLIENT_ID,
      },
      linkMe.json.token,
    )
  ).status === 409,
);
nextClaims = { sub: 'google-sub-linkme', email: 'linkme@example.com' };
const linked = await call(
  'POST',
  '/v1/auth/link-google',
  {
    code: 'good-code',
    codeVerifier: 'v'.repeat(48),
    redirectUri: 'https://ext.chromiumapp.org/',
    clientId: CLIENT_ID,
  },
  linkMe.json.token,
);
nextClaims = {};
check(
  'link-google links signed-in account, data kept',
  linked.status === 200 &&
    linked.json.linked === true &&
    (await call('GET', '/v1/blobs/memory', null, linkMe.json.token)).status === 200,
);

// Same claim rules via magic link; the 409 does not burn the code, so
// the same code + password proof then succeeds and keeps the data.
const preReg2 = await call('POST', '/v1/register', { email: 'victim2@example.com', password: 'owner2-password' });
check(
  'owner2 legacy plants blob + recovery wrap (pre-gate seed)',
  await seedLegacy(
    'victim2@example.com',
    async () =>
      (await call('PUT', '/v1/blobs/memory', env, preReg2.json.token)).status === 200 &&
      (await call('PUT', '/v1/recovery-wrap', wrap, preReg2.json.token)).status === 200,
  ),
);
const magic2 = await call('POST', '/v1/auth/magic-link', { email: 'victim2@example.com' });
const consumedNoProof = await call('POST', '/v1/auth/magic-link/consume', { token: magic2.json.debugToken });
check(
  'magic claim without proof 409, code not burned',
  consumedNoProof.status === 409 && consumedNoProof.json.code === 'link-required',
);
const consumed2 = await call('POST', '/v1/auth/magic-link/consume', {
  token: magic2.json.debugToken,
  deviceLabel: 'Tablet',
  password: 'owner2-password',
});
check(
  'magic claim with password proof links + keeps data',
  consumed2.status === 200 &&
    !!consumed2.json.token &&
    (await call('GET', '/v1/blobs/memory', null, consumed2.json.token)).status === 200 &&
    (await call('GET', '/v1/recovery-wrap', null, consumed2.json.token)).status === 200 &&
    (await call('POST', '/v1/login', { email: 'victim2@example.com', password: 'owner2-password' })).status === 200,
);

// Debug magic token gate: with the debug flag but WITHOUT test
// endpoints, the token must not be returned. Separate process because
// env is read at import.
{
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const childEnv = {
    ...process.env,
    PORT: '18794',
    SYNC_DATA_FILE: join(mkdtempSync(join(tmpdir(), 'lt-sync-gate-')), 'data.json'),
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(fakeSmtp.address().port),
    SMTP_FROM: 'lumatrail@example.test',
  };
  childEnv['MAGIC_LINK_DEBUG_RETURN_TOKEN'] = '1';
  delete childEnv.ALLOW_TEST_ENDPOINTS;
  delete childEnv.DATABASE_URL;
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { env: childEnv });
  try {
    let gate = null;
    for (let i = 0; i < 50 && !gate; i++) {
      try {
        const r = await fetch('http://127.0.0.1:18794/v1/auth/magic-link', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'gate@example.com' }),
        });
        if (r.ok) gate = await r.json();
      } catch {
        /* retry */
      }
      if (!gate) await new Promise(r => setTimeout(r, 100));
    }
    check('debug token not returned without test endpoints', !!gate && gate.sent === true && !('debugToken' in gate));
  } finally {
    child.kill();
  }
}

// File-only fixtures (.25 G): the disabled-account seed edits the JSON
// data file, so it only runs in file mode. In DATABASE_URL mode these
// are reported as skipped-by-design, not silently omitted or crashed.
const fileOnly = !process.env.DATABASE_URL;
if (!fileOnly) console.log('SKIP file-only fixtures (disabled seed, SMTP child): DATABASE_URL mode');
if (fileOnly) {
  // Disabled account (.24): login 403, existing session 401.
  {
    const reg = await call('POST', '/v1/register', { email: 'disabled@example.com', password: 'disabled-password' });
    const { readFileSync, writeFileSync } = await import('node:fs');
    const data = JSON.parse(readFileSync(process.env.SYNC_DATA_FILE, 'utf8'));
    data.accounts['disabled@example.com'].status = 'disabled';
    writeFileSync(process.env.SYNC_DATA_FILE, JSON.stringify(data));
    // File store caches in memory; disabled enforcement for the file store
    // is proven via a fresh child process below. Here just record setup.
    check('disabled fixture registered', reg.status === 200 && !!reg.json.token);
    globalThis.__disabledToken = reg.json.token;
  }
  {
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const env = {
      ...process.env,
      PORT: '18795',
      SMTP_HOST: '127.0.0.2',
      SMTP_PORT: String(fakeSmtp.address().port),
      SMTP_USER: 'smtp-user',
      SMTP_PASS: 'smtp-pass',
      SMTP_FROM: 'lumatrail@example.test',
    };
    delete env.SMTP_ALLOW_PLAINTEXT;
    delete env.SMTP_SECURE;
    delete env.DATABASE_URL;
    const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { env });
    try {
      let login = null,
        session = null,
        magic = null;
      for (let i = 0; i < 50 && !login; i++) {
        try {
          const r = await fetch('http://127.0.0.1:18795/v1/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: 'disabled@example.com', password: 'disabled-password' }),
          });
          login = { status: r.status, json: await r.json().catch(() => ({})) };
        } catch {
          await new Promise(r => setTimeout(r, 100));
        }
      }
      check('disabled account login 403 (file store)', login?.status === 403);
      const sr = await fetch('http://127.0.0.1:18795/v1/blobs', {
        headers: { authorization: `Bearer ${globalThis.__disabledToken}` },
      });
      session = sr.status;
      check('disabled account existing session 401 (file store)', session === 401);
      const before = smtpData.length;
      const commandsBefore = smtpCommands.length;
      const mr = await fetch('http://127.0.0.1:18795/v1/auth/magic-link', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'someone@example.com' }),
      });
      magic = mr.status;
      check(
        'SMTP plaintext to nonlocal refused before AUTH/code',
        magic >= 400 && smtpData.length === before && !smtpCommands.slice(commandsBefore).includes('AUTH'),
      );
    } finally {
      child.kill();
    }
  }
}
server.close();
fakeGoogle.close();
fakeSmtp.close();
console.log(`sync server: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
