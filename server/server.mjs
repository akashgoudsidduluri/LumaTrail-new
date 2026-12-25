// LumaTrail E2E sync + auth server — zero dependencies.
// Stores ciphertext envelopes only; never plaintext, never the sync
// passphrase. Account auth (scrypt password / Google ID token / magic
// link) proves identity only and cannot decrypt blobs. The recovery
// wrap is an opaque envelope: sync passphrase wrapped client-side by a
// user-held recovery key.
// Storage: Postgres when DATABASE_URL + `pg` package are present, else a
// local JSON file (DEV FALLBACK, labelled — not for production).
import { createServer } from 'node:http';
import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import {
  randomBytes, scryptSync, timingSafeEqual, createHash, createPublicKey, createVerify,
} from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const PORT = Number(process.env.PORT || 8793);
const CATEGORIES = new Set(['vault', 'memory', 'settings', 'history']);
const MAX_BODY = 2 * 1024 * 1024;
const SESSION_DAYS = 30;

// Google sign-in is BYO: the operator configures their own OAuth client
// ID (free, Google Cloud console). Without it the endpoint is honestly
// disabled. Test endpoints are honoured only with ALLOW_TEST_ENDPOINTS=1
// (synthetic tests with a fake Google; never set in production).
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const testEndpoints = process.env.ALLOW_TEST_ENDPOINTS === '1';
const GOOGLE_TOKEN_URL = testEndpoints && process.env.GOOGLE_TOKEN_URL
  ? process.env.GOOGLE_TOKEN_URL : 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS_URL = testEndpoints && process.env.GOOGLE_JWKS_URL
  ? process.env.GOOGLE_JWKS_URL : 'https://www.googleapis.com/oauth2/v3/certs';

// Magic link is disabled until SMTP is configured (honest 501, no fake
// "sent"). MAGIC_LINK_DEBUG_RETURN_TOKEN=1 is a synthetic-test hook only.
const SMTP = {
  host: process.env.SMTP_HOST || '',
  port: Number(process.env.SMTP_PORT || 587),
  secure: process.env.SMTP_SECURE === '1',
  user: process.env.SMTP_USER || '',
  pass: process.env.SMTP_PASS || '',
  from: process.env.SMTP_FROM || 'lumatrail@localhost',
};
const magicConfigured = !!SMTP.host;

// ---- storage adapter -------------------------------------------------
let pg = null;
if (process.env.DATABASE_URL) {
  try {
    const { default: pkg } = await import('pg');
    pg = new pkg.Pool({ connectionString: process.env.DATABASE_URL });
    for (const f of ['001_init.sql', '002_auth.sql']) {
      const sql = readFileSync(new URL(`./migrations/${f}`, import.meta.url), 'utf8');
      await pg.query(sql);
    }
    console.log('storage: Postgres (migrations applied)');
  } catch (e) {
    console.error('Postgres unavailable, refusing to fall back silently:', e.message);
    process.exit(1);
  }
} else {
  console.log('storage: LOCAL FILE DEV FALLBACK (set DATABASE_URL for Postgres)');
}
const FILE = process.env.SYNC_DATA_FILE || new URL('./sync-data.json', import.meta.url).pathname;
let fileDb = existsSync(FILE)
  ? JSON.parse(readFileSync(FILE, 'utf8'))
  : { accounts: {}, sessions: {}, blobs: {}, recovery: {}, magic: {} };
fileDb.recovery ??= {};
fileDb.magic ??= {};
const saveFile = () => writeFileSync(FILE, JSON.stringify(fileDb));

const accountRow = r => r && {
  id: r.id, email: r.email, passwordHash: r.password_hash ?? r.hash ?? null,
  googleSub: r.google_sub ?? r.googleSub ?? null,
  emailVerified: !!(r.email_verified ?? r.emailVerified),
};
const sessionRow = (tokenHash, r) => r && {
  tokenHash, id: r.id, accountId: r.account_id ?? r.accountId,
  deviceLabel: r.device_label ?? r.deviceLabel ?? '',
  createdAt: r.created_at ? +new Date(r.created_at) : r.createdAt,
  lastSeenAt: r.last_seen_at ? +new Date(r.last_seen_at) : r.lastSeenAt,
  expiresAt: r.expires_at ? +new Date(r.expires_at) : r.expiresAt,
  revoked: !!(r.revoked_at ?? r.revoked),
};

const store = pg
  ? {
      async accountByEmail(email) {
        return accountRow((await pg.query('SELECT * FROM accounts WHERE email=$1', [email])).rows[0]);
      },
      async accountByGoogleSub(sub) {
        return accountRow((await pg.query('SELECT * FROM accounts WHERE google_sub=$1', [sub])).rows[0]);
      },
      async createAccount({ email, passwordHash = null, googleSub = null, emailVerified = false }) {
        const r = await pg.query(
          'INSERT INTO accounts(email,password_hash,google_sub,email_verified) VALUES($1,$2,$3,$4) RETURNING id',
          [email, passwordHash, googleSub, emailVerified]);
        return r.rows[0].id;
      },
      async linkGoogle(id, sub) {
        await pg.query('UPDATE accounts SET google_sub=$2, email_verified=true WHERE id=$1', [id, sub]);
      },
      async session(tokenHash) {
        const r = (await pg.query('SELECT * FROM sessions WHERE token_hash=$1', [tokenHash])).rows[0];
        return sessionRow(tokenHash, r);
      },
      async createSession(s) {
        await pg.query(
          'INSERT INTO sessions(token_hash,account_id,expires_at,id,device_label,created_at,last_seen_at) VALUES($1,$2,$3,$4,$5,$6,$6)',
          [s.tokenHash, s.accountId, new Date(s.expiresAt), s.id, s.deviceLabel, new Date(s.createdAt)]);
      },
      async touchSession(tokenHash, now) {
        await pg.query('UPDATE sessions SET last_seen_at=$2 WHERE token_hash=$1', [tokenHash, new Date(now)]);
      },
      async listSessions(accountId) {
        const r = await pg.query(
          'SELECT * FROM sessions WHERE account_id=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY created_at', [accountId]);
        return r.rows.map(x => sessionRow(x.token_hash, x));
      },
      async revokeSession(accountId, id) {
        const r = await pg.query(
          'UPDATE sessions SET revoked_at=now() WHERE account_id=$1 AND id=$2 AND revoked_at IS NULL', [accountId, id]);
        return r.rowCount > 0;
      },
      async revokeOtherSessions(accountId, keepTokenHash) {
        const r = await pg.query(
          'UPDATE sessions SET revoked_at=now() WHERE account_id=$1 AND token_hash<>$2 AND revoked_at IS NULL',
          [accountId, keepTokenHash]);
        return r.rowCount;
      },
      async getRecovery(accountId) {
        const r = (await pg.query('SELECT wrap FROM recovery_wraps WHERE account_id=$1', [accountId])).rows[0];
        return r?.wrap ?? null;
      },
      async putRecovery(accountId, wrap) {
        await pg.query(
          `INSERT INTO recovery_wraps(account_id,wrap,updated_at) VALUES($1,$2,now())
           ON CONFLICT(account_id) DO UPDATE SET wrap=$2, updated_at=now()`, [accountId, wrap]);
      },
      async putMagic(tokenHash, email, expiresAt) {
        await pg.query('INSERT INTO magic_links(token_hash,email,expires_at) VALUES($1,$2,$3)',
          [tokenHash, email, new Date(expiresAt)]);
      },
      async consumeMagic(tokenHash) {
        const r = await pg.query(
          'UPDATE magic_links SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now() RETURNING email',
          [tokenHash]);
        return r.rows[0]?.email ?? null;
      },
      async blob(accountId, category) {
        const r = (await pg.query('SELECT envelope FROM blobs WHERE account_id=$1 AND category=$2', [accountId, category])).rows[0];
        return r?.envelope ?? null;
      },
      async putBlob(accountId, env) {
        await pg.query(
          `INSERT INTO blobs(account_id,category,version,device_id,envelope,tombstone,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,now()) ON CONFLICT(account_id,category)
           DO UPDATE SET version=$3,device_id=$4,envelope=$5,tombstone=$6,updated_at=now()`,
          [accountId, env.category, env.version, env.deviceId, env, !!env.tombstone]);
      },
      async listBlobs(accountId) {
        const r = await pg.query('SELECT category,version,device_id,tombstone,updated_at FROM blobs WHERE account_id=$1', [accountId]);
        return r.rows.map(x => ({ category: x.category, version: Number(x.version), deviceId: x.device_id, tombstone: x.tombstone, updatedAt: +new Date(x.updated_at) }));
      },
    }
  : {
      async accountByEmail(email) { return accountRow(fileDb.accounts[email]); },
      async accountByGoogleSub(sub) {
        return accountRow(Object.values(fileDb.accounts).find(a => a.googleSub === sub));
      },
      async createAccount({ email, passwordHash = null, googleSub = null, emailVerified = false }) {
        const id = randomBytes(16).toString('hex');
        fileDb.accounts[email] = { id, email, hash: passwordHash, googleSub, emailVerified };
        saveFile();
        return id;
      },
      async linkGoogle(id, sub) {
        const a = Object.values(fileDb.accounts).find(x => x.id === id);
        if (a) { a.googleSub = sub; a.emailVerified = true; saveFile(); }
      },
      async session(h) { return sessionRow(h, fileDb.sessions[h]); },
      async createSession(s) { fileDb.sessions[s.tokenHash] = { ...s }; saveFile(); },
      async touchSession(h, now) { if (fileDb.sessions[h]) { fileDb.sessions[h].lastSeenAt = now; saveFile(); } },
      async listSessions(accountId) {
        return Object.entries(fileDb.sessions)
          .map(([h, s]) => sessionRow(h, s))
          .filter(s => s.accountId === accountId && !s.revoked && s.expiresAt > Date.now());
      },
      async revokeSession(accountId, id) {
        const s = Object.values(fileDb.sessions).find(x => x.accountId === accountId && x.id === id && !x.revoked);
        if (!s) return false;
        s.revoked = true; saveFile(); return true;
      },
      async revokeOtherSessions(accountId, keepTokenHash) {
        let n = 0;
        for (const [h, s] of Object.entries(fileDb.sessions))
          if (s.accountId === accountId && h !== keepTokenHash && !s.revoked) { s.revoked = true; n++; }
        saveFile(); return n;
      },
      async getRecovery(accountId) { return fileDb.recovery[accountId] ?? null; },
      async putRecovery(accountId, wrap) { fileDb.recovery[accountId] = wrap; saveFile(); },
      async putMagic(tokenHash, email, expiresAt) { fileDb.magic[tokenHash] = { email, expiresAt, used: false }; saveFile(); },
      async consumeMagic(tokenHash) {
        const m = fileDb.magic[tokenHash];
        if (!m || m.used || m.expiresAt <= Date.now()) return null;
        m.used = true; saveFile(); return m.email;
      },
      async blob(accountId, category) { return fileDb.blobs[`${accountId}:${category}`] ?? null; },
      async putBlob(accountId, env) { fileDb.blobs[`${accountId}:${env.category}`] = env; saveFile(); },
      async listBlobs(accountId) {
        return Object.entries(fileDb.blobs).filter(([k]) => k.startsWith(accountId + ':'))
          .map(([, e]) => ({ category: e.category, version: e.version, deviceId: e.deviceId, tombstone: !!e.tombstone, updatedAt: e.updatedAt }));
      },
    };

// ---- auth helpers ------------------------------------------------------
const hashPassword = pw => { const salt = randomBytes(16); return salt.toString('hex') + ':' + scryptSync(pw, salt, 64).toString('hex'); };
const checkPassword = (pw, stored) => {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const got = scryptSync(pw, Buffer.from(salt, 'hex'), 64);
  return timingSafeEqual(got, Buffer.from(hash, 'hex'));
};
const tokenHash = t => createHash('sha256').update(t).digest('hex');
const deviceLabel = v => (typeof v === 'string' ? v.slice(0, 80) : '');

async function issueSession(accountId, label) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  const s = {
    tokenHash: tokenHash(token), id: randomBytes(12).toString('hex'), accountId,
    deviceLabel: deviceLabel(label), createdAt: now, lastSeenAt: now,
    expiresAt: now + SESSION_DAYS * 24 * 3600_000, revoked: false,
  };
  await store.createSession(s);
  return { token, sessionId: s.id, expiresInDays: SESSION_DAYS };
}

async function auth(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const h = tokenHash(m[1]);
  const s = await store.session(h);
  if (!s || s.revoked || s.expiresAt <= Date.now()) return null;
  if (Date.now() - (s.lastSeenAt ?? 0) > 60_000) await store.touchSession(h, Date.now());
  return { accountId: s.accountId, tokenHash: h, sessionId: s.id };
}

// ---- Google ID-token verification (server-side, JWKS RS256) -----------
let jwksCache = { at: 0, keys: [] };
async function googleKeys() {
  if (Date.now() - jwksCache.at < 3600_000 && jwksCache.keys.length) return jwksCache.keys;
  const res = await fetch(GOOGLE_JWKS_URL);
  if (!res.ok) throw new Error(`Google JWKS fetch failed (${res.status})`);
  const j = await res.json();
  jwksCache = { at: Date.now(), keys: j.keys ?? [] };
  return jwksCache.keys;
}
const b64urlJson = s => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

async function verifyGoogleIdToken(idToken, audience) {
  const parts = String(idToken).split('.');
  if (parts.length !== 3) throw new Error('malformed ID token');
  const header = b64urlJson(parts[0]);
  const claims = b64urlJson(parts[1]);
  if (header.alg !== 'RS256') throw new Error('unexpected ID token alg');
  const jwk = (await googleKeys()).find(k => k.kid === header.kid);
  if (!jwk) throw new Error('unknown ID token signing key');
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  const ok = verifier.verify(
    createPublicKey({ key: jwk, format: 'jwk' }),
    Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('ID token signature invalid');
  if (!['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss))
    throw new Error('ID token issuer invalid');
  if (claims.aud !== audience) throw new Error('ID token audience invalid');
  if (!claims.exp || claims.exp * 1000 <= Date.now()) throw new Error('ID token expired');
  if (!claims.sub || !claims.email) throw new Error('ID token missing sub/email');
  return claims;
}

// ---- magic-link email (minimal SMTP, only when configured) -------------
function sendMagicEmail(to, token) {
  return new Promise((resolve, reject) => {
    const socket = SMTP.secure
      ? tlsConnect(SMTP.port, SMTP.host, { servername: SMTP.host })
      : netConnect(SMTP.port, SMTP.host);
    socket.setTimeout(15_000, () => { socket.destroy(); reject(new Error('SMTP timeout')); });
    let buf = '';
    const steps = [
      `EHLO lumatrail`,
      ...(SMTP.user ? ['AUTH LOGIN', Buffer.from(SMTP.user).toString('base64'),
        Buffer.from(SMTP.pass).toString('base64')] : []),
      `MAIL FROM:<${SMTP.from}>`,
      `RCPT TO:<${to}>`,
      'DATA',
      `From: ${SMTP.from}\r\nTo: ${to}\r\nSubject: Your LumaTrail sign-in link\r\n\r\n` +
        `Sign-in code (valid 15 minutes, single use):\r\n\r\n${token}\r\n.`,
      'QUIT',
    ];
    let i = -1;
    socket.on('data', chunk => {
      buf += chunk;
      if (!/\r\n$/.test(buf)) return;
      const code = Number(buf.slice(0, 3));
      buf = '';
      if (code >= 400) { socket.destroy(); return reject(new Error(`SMTP refused (${code})`)); }
      i++;
      if (i >= steps.length) { socket.end(); return resolve(); }
      socket.write(steps[i] + '\r\n');
    });
    socket.on('error', reject);
  });
}

function validEnvelope(env, category) {
  return env && env.kind === 'lumatrail-sync' && env.v === 1 && env.category === category &&
    Number.isInteger(env.version) && env.version > 0 && typeof env.deviceId === 'string' &&
    (env.tombstone === true || (typeof env.ciphertext === 'string' && env.ciphertext.length > 0 &&
      typeof env.salt === 'string' && typeof env.iv === 'string'));
}
function validRecoveryWrap(w) {
  return w && w.kind === 'lumatrail-recovery-wrap' && w.v === 1 &&
    typeof w.salt === 'string' && w.salt.length > 0 &&
    typeof w.iv === 'string' && w.iv.length > 0 &&
    typeof w.ciphertext === 'string' && w.ciphertext.length > 0 &&
    w.ciphertext.length < 8192;
}

const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

export const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > MAX_BODY) return json(res, 413, { error: 'too large' }); }
    const body = raw ? JSON.parse(raw) : {};

    if (req.method === 'GET' && url.pathname === '/health')
      return json(res, 200, { ok: true, storage: pg ? 'postgres' : 'file-dev-fallback', ciphertextOnly: true });

    if (req.method === 'GET' && url.pathname === '/v1/auth/methods')
      return json(res, 200, {
        emailPassword: true,
        google: { configured: !!GOOGLE_CLIENT_ID },
        magicLink: magicConfigured
          ? { configured: true }
          : { configured: false, reason: 'SMTP not configured on this server (SMTP_HOST unset); magic link disabled' },
      });

    // Email + password (scrypt). Auth only; cannot decrypt sync blobs.
    if (req.method === 'POST' && (url.pathname === '/v1/register' || url.pathname === '/v1/login')) {
      const { email, password } = body;
      if (typeof email !== 'string' || !email.includes('@') || typeof password !== 'string' || password.length < 10)
        return json(res, 400, { error: 'email + password (10+ chars) required' });
      let accountId;
      if (url.pathname === '/v1/register') {
        if (await store.accountByEmail(email)) return json(res, 409, { error: 'account exists' });
        accountId = await store.createAccount({ email, passwordHash: hashPassword(password) });
      } else {
        const a = await store.accountByEmail(email);
        if (!a || !checkPassword(password, a.passwordHash)) return json(res, 401, { error: 'bad credentials' });
        accountId = a.id;
      }
      return json(res, 200, await issueSession(accountId, body.deviceLabel));
    }

    // Google sign-in: extension does PKCE, server exchanges the code and
    // verifies the ID token (signature/iss/aud/exp) before any session.
    if (req.method === 'POST' && url.pathname === '/v1/auth/google') {
      if (!GOOGLE_CLIENT_ID)
        return json(res, 501, { error: 'google-not-configured', reason: 'GOOGLE_CLIENT_ID not set on this server' });
      const { code, codeVerifier, redirectUri, clientId } = body;
      if (!code || !codeVerifier || !redirectUri)
        return json(res, 400, { error: 'code, codeVerifier, redirectUri required' });
      if (clientId && clientId !== GOOGLE_CLIENT_ID)
        return json(res, 400, { error: 'clientId does not match server GOOGLE_CLIENT_ID' });
      const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: GOOGLE_CLIENT_ID, code, code_verifier: codeVerifier,
          grant_type: 'authorization_code', redirect_uri: redirectUri,
        }),
      });
      const tokenJson = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenJson.id_token)
        return json(res, 401, { error: `Google code exchange failed (${tokenRes.status})` });
      let claims;
      try {
        claims = await verifyGoogleIdToken(tokenJson.id_token, GOOGLE_CLIENT_ID);
      } catch (e) {
        return json(res, 401, { error: `Google ID token rejected: ${e.message}` });
      }
      if (claims.email_verified !== true && claims.email_verified !== 'true')
        return json(res, 401, { error: 'Google email is not verified' });
      let account = await store.accountByGoogleSub(claims.sub);
      if (!account) {
        const byEmail = await store.accountByEmail(claims.email);
        if (byEmail) {
          await store.linkGoogle(byEmail.id, claims.sub);
          account = byEmail;
        } else {
          const id = await store.createAccount({
            email: claims.email, googleSub: claims.sub, emailVerified: true,
          });
          account = { id };
        }
      }
      return json(res, 200, { ...(await issueSession(account.id, body.deviceLabel)), email: claims.email });
    }

    // Magic link: disabled honestly until SMTP is configured.
    if (req.method === 'POST' && url.pathname === '/v1/auth/magic-link') {
      if (!magicConfigured)
        return json(res, 501, {
          error: 'magic-link-not-configured',
          reason: 'SMTP not configured on this server (SMTP_HOST unset); magic link disabled, nothing sent',
        });
      const { email } = body;
      if (typeof email !== 'string' || !email.includes('@'))
        return json(res, 400, { error: 'email required' });
      const token = randomBytes(32).toString('base64url');
      await store.putMagic(tokenHash(token), email, Date.now() + 15 * 60_000);
      await sendMagicEmail(email, token);
      const out = { sent: true, expiresInMinutes: 15 };
      if (process.env.MAGIC_LINK_DEBUG_RETURN_TOKEN === '1') out.debugToken = token; // synthetic tests only
      return json(res, 200, out);
    }
    if (req.method === 'POST' && url.pathname === '/v1/auth/magic-link/consume') {
      const email = body.token ? await store.consumeMagic(tokenHash(String(body.token))) : null;
      if (!email) return json(res, 401, { error: 'magic link invalid, expired or already used' });
      let account = await store.accountByEmail(email);
      const accountId = account?.id ?? await store.createAccount({ email, emailVerified: true });
      return json(res, 200, { ...(await issueSession(accountId, body.deviceLabel)), email });
    }

    const session = await auth(req);
    if (!session) return json(res, 401, { error: 'unauthorized' });
    const { accountId } = session;

    // Sessions / devices.
    if (req.method === 'GET' && url.pathname === '/v1/sessions') {
      const list = await store.listSessions(accountId);
      return json(res, 200, {
        sessions: list.map(s => ({
          id: s.id, deviceLabel: s.deviceLabel, createdAt: s.createdAt,
          lastSeenAt: s.lastSeenAt, expiresAt: s.expiresAt,
          current: s.tokenHash === session.tokenHash,
        })),
      });
    }
    const revokeMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (req.method === 'DELETE' && revokeMatch) {
      const ok = await store.revokeSession(accountId, revokeMatch[1]);
      return ok ? json(res, 200, { ok: true }) : json(res, 404, { error: 'session not found' });
    }
    if (req.method === 'POST' && url.pathname === '/v1/sessions/revoke-others') {
      return json(res, 200, { ok: true, revoked: await store.revokeOtherSessions(accountId, session.tokenHash) });
    }
    if (req.method === 'POST' && url.pathname === '/v1/logout') {
      await store.revokeSession(accountId, session.sessionId);
      return json(res, 200, { ok: true });
    }

    // Recovery wrap: opaque envelope only, server cannot unwrap it.
    if (url.pathname === '/v1/recovery-wrap') {
      if (req.method === 'PUT') {
        if (!validRecoveryWrap(body)) return json(res, 400, { error: 'invalid recovery wrap envelope' });
        await store.putRecovery(accountId, body);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'GET') {
        const wrap = await store.getRecovery(accountId);
        return wrap ? json(res, 200, wrap) : json(res, 404, { error: 'no recovery wrap' });
      }
    }

    if (req.method === 'GET' && url.pathname === '/v1/blobs')
      return json(res, 200, { blobs: await store.listBlobs(accountId) });

    const m = /^\/v1\/blobs\/([a-z]+)$/.exec(url.pathname);
    if (m && CATEGORIES.has(m[1])) {
      const category = m[1];
      if (req.method === 'GET') {
        const env = await store.blob(accountId, category);
        return env ? json(res, 200, env) : json(res, 404, { error: 'no blob' });
      }
      if (req.method === 'PUT') {
        if (!validEnvelope(body, category)) return json(res, 400, { error: 'invalid ciphertext envelope' });
        const existing = await store.blob(accountId, category);
        const ifMatch = Number(req.headers['if-match'] ?? NaN);
        if (existing && body.version <= existing.version)
          return json(res, 409, { error: 'version conflict', currentVersion: existing.version });
        if (existing && Number.isFinite(ifMatch) && ifMatch !== existing.version)
          return json(res, 409, { error: 'version conflict', currentVersion: existing.version });
        await store.putBlob(accountId, body);
        return json(res, 200, { ok: true, category, version: body.version, tombstone: !!body.tombstone });
      }
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    return json(res, 500, { error: String(e.message || e) });
  }
});

if (import.meta.url === `file://${process.argv[1]}`) server.listen(PORT, () => console.log(`lumatrail-sync on :${PORT}`));
