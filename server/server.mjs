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
    pg = new pkg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.PG_POOL_MAX || 10),
      statement_timeout: 10_000,
      idleTimeoutMillis: 30_000,
    });
    await pg.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    for (const f of ['001_init.sql', '002_auth.sql', '003_hardening.sql', '004_production.sql']) {
      const done = await pg.query('SELECT 1 FROM schema_migrations WHERE name=$1', [f]);
      if (done.rows.length) continue;
      const sql = readFileSync(new URL(`./migrations/${f}`, import.meta.url), 'utf8');
      const client = await pg.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [f]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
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
fileDb.audit ??= [];
fileDb.identities ??= {};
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
        const r = await pg.query(
          `SELECT a.* FROM identities i JOIN accounts a ON a.id=i.account_id
           WHERE i.provider='google' AND i.subject=$1`, [sub]);
        return accountRow(r.rows[0]);
      },
      async createAccount({ email, passwordHash = null, googleSub = null, emailVerified = false }) {
        const r = await pg.query(
          'INSERT INTO accounts(email,password_hash,google_sub,email_verified) VALUES($1,$2,$3,$4) RETURNING id',
          [email, passwordHash, googleSub, emailVerified]);
        return r.rows[0].id;
      },
      async linkGoogle(id, sub, email) {
        await pg.query('UPDATE accounts SET google_sub=$2, email_verified=true WHERE id=$1', [id, sub]);
        await pg.query(
          `INSERT INTO identities(provider,subject,account_id,email,email_verified,last_login_at)
           VALUES('google',$1,$2,$3,true,now())
           ON CONFLICT (provider,subject) DO UPDATE SET last_login_at=now()`, [sub, id, email]);
      },
      async audit(event, accountId, method, ipHash, detail = {}) {
        await pg.query(
          'INSERT INTO audit_events(account_id,event,auth_method,ip_hash,detail) VALUES($1,$2,$3,$4,$5)',
          [accountId, event, method, ipHash, detail]).catch(() => undefined);
      },
      async session(tokenHash) {
        const r = (await pg.query('SELECT * FROM sessions WHERE token_hash=$1', [tokenHash])).rows[0];
        return sessionRow(tokenHash, r);
      },
      async createSession(s) {
        await pg.query(
          `INSERT INTO sessions(token_hash,account_id,expires_at,id,device_label,created_at,last_seen_at,auth_method,ip_hash,user_agent)
           VALUES($1,$2,$3,$4,$5,$6,$6,$7,$8,$9)`,
          [s.tokenHash, s.accountId, new Date(s.expiresAt), s.id, s.deviceLabel,
           new Date(s.createdAt), s.authMethod, s.ipHash, s.userAgent]);
        await pg.query('UPDATE accounts SET last_login_at=now(), updated_at=now() WHERE id=$1', [s.accountId]);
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
      async deleteAccount(accountId) {
        // FK cascades remove sessions/blobs/identities/recovery; audit
        // rows keep event with account_id SET NULL (no personal data).
        await pg.query('DELETE FROM accounts WHERE id=$1', [accountId]);
      },
      async cleanup() {
        await pg.query("DELETE FROM sessions WHERE expires_at <= now() OR revoked_at < now() - interval '30 days'");
        await pg.query('DELETE FROM magic_links WHERE expires_at <= now()');
      },
      async blob(accountId, category) {
        const r = (await pg.query('SELECT envelope FROM blobs WHERE account_id=$1 AND category=$2', [accountId, category])).rows[0];
        return r?.envelope ?? null;
      },
      async putBlob(accountId, env, sessionId = null) {
        // Atomic monotonic version: concurrent stale writers lose in SQL,
        // not in a racy read-then-write in app code.
        const r = await pg.query(
          `INSERT INTO blobs(account_id,category,version,device_id,envelope,tombstone,updated_at,updated_by_session)
           VALUES($1,$2,$3,$4,$5,$6,now(),$7) ON CONFLICT(account_id,category)
           DO UPDATE SET version=$3,device_id=$4,envelope=$5,tombstone=$6,updated_at=now(),updated_by_session=$7
           WHERE blobs.version < $3 RETURNING version`,
          [accountId, env.category, env.version, env.deviceId, env, !!env.tombstone, sessionId]);
        return r.rows.length > 0;
      },
      async listBlobs(accountId) {
        const r = await pg.query('SELECT category,version,device_id,tombstone,updated_at FROM blobs WHERE account_id=$1', [accountId]);
        return r.rows.map(x => ({ category: x.category, version: Number(x.version), deviceId: x.device_id, tombstone: x.tombstone, updatedAt: +new Date(x.updated_at) }));
      },
    }
  : {
      async accountByEmail(email) { return accountRow(fileDb.accounts[email]); },
      async accountByGoogleSub(sub) {
        const ident = fileDb.identities[`google:${sub}`];
        if (ident) return accountRow(Object.values(fileDb.accounts).find(a => a.id === ident.accountId));
        return accountRow(Object.values(fileDb.accounts).find(a => a.googleSub === sub));
      },
      async createAccount({ email, passwordHash = null, googleSub = null, emailVerified = false }) {
        const id = randomBytes(16).toString('hex');
        fileDb.accounts[email] = { id, email, hash: passwordHash, googleSub, emailVerified };
        saveFile();
        return id;
      },
      async linkGoogle(id, sub, email) {
        const a = Object.values(fileDb.accounts).find(x => x.id === id);
        if (a) { a.googleSub = sub; a.emailVerified = true; }
        fileDb.identities[`google:${sub}`] = { accountId: id, email, emailVerified: true };
        saveFile();
      },
      async audit(event, accountId, method, ipHash, detail = {}) {
        fileDb.audit.push({ event, accountId, method, ipHash, detail, at: Date.now() });
        if (fileDb.audit.length > 1000) fileDb.audit = fileDb.audit.slice(-1000);
        saveFile();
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
      async deleteAccount(accountId) {
        for (const [email, a] of Object.entries(fileDb.accounts))
          if (a.id === accountId) delete fileDb.accounts[email];
        for (const [h, sess] of Object.entries(fileDb.sessions))
          if (sess.accountId === accountId) delete fileDb.sessions[h];
        for (const k of Object.keys(fileDb.blobs))
          if (k.startsWith(accountId + ':')) delete fileDb.blobs[k];
        for (const k of Object.keys(fileDb.identities))
          if (fileDb.identities[k].accountId === accountId) delete fileDb.identities[k];
        delete fileDb.recovery[accountId];
        saveFile();
      },
      async cleanup() {
        const now = Date.now();
        for (const [h, sess] of Object.entries(fileDb.sessions))
          if (sess.expiresAt <= now) delete fileDb.sessions[h];
        for (const [h, m] of Object.entries(fileDb.magic))
          if (m.expiresAt <= now) delete fileDb.magic[h];
        saveFile();
      },
      async blob(accountId, category) { return fileDb.blobs[`${accountId}:${category}`] ?? null; },
      async putBlob(accountId, env) {
        const existing = fileDb.blobs[`${accountId}:${env.category}`];
        if (existing && env.version <= existing.version) return false;
        fileDb.blobs[`${accountId}:${env.category}`] = env; saveFile(); return true;
      },
      async listBlobs(accountId) {
        return Object.entries(fileDb.blobs).filter(([k]) => k.startsWith(accountId + ':'))
          .map(([, e]) => ({ category: e.category, version: e.version, deviceId: e.deviceId, tombstone: !!e.tombstone, updatedAt: e.updatedAt }));
      },
    };

// ---- auth helpers ------------------------------------------------------
// Versioned scrypt params so cost can rise without breaking old hashes.
// OWASP-class: N=32768, r=8, p=1 (interactive login, ~100ms).
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const hashPassword = pw => {
  const salt = randomBytes(16);
  return `scrypt$v1$${salt.toString('hex')}$` + scryptSync(pw, salt, 64, SCRYPT).toString('hex');
};
const checkPassword = (pw, stored) => {
  if (!stored) return false;
  const parts = stored.split('$');
  // Legacy format salt:hash (default scrypt params) still verifies.
  const [saltHex, hashHex, params] = parts.length === 4
    ? [parts[2], parts[3], SCRYPT] : [...stored.split(':'), undefined];
  const got = scryptSync(pw, Buffer.from(saltHex, 'hex'), 64, params);
  return timingSafeEqual(got, Buffer.from(hashHex, 'hex'));
};
// Timing equalization: unknown accounts pay the same scrypt cost, so
// login latency does not enumerate registered emails.
const DUMMY_HASH = hashPassword(randomBytes(24).toString('hex'));
const tokenHash = t => createHash('sha256').update(t).digest('hex');
const deviceLabel = v => (typeof v === 'string' ? v.slice(0, 80) : '');
const normalizeEmail = v => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
const ipHashOf = req => createHash('sha256')
  .update(String(req.socket?.remoteAddress ?? '')).digest('hex').slice(0, 32);

// Auth rate limiting: token bucket per IP+route+email. In-memory is
// correct for one instance; multi-instance deploys move this to Redis
// (documented in docs/SCHEMA.md). 429 + Retry-After, never silent.
const buckets = new Map();
function rateLimited(key, limit = 10, windowMs = 15 * 60_000) {
  const now = Date.now();
  const b = buckets.get(key) ?? { count: 0, resetAt: now + windowMs };
  if (now > b.resetAt) { b.count = 0; b.resetAt = now + windowMs; }
  b.count++;
  buckets.set(key, b);
  if (buckets.size > 10_000) buckets.clear(); // bound memory under attack
  return b.count > limit ? Math.ceil((b.resetAt - now) / 1000) : 0;
}
const audit = (event, accountId, method, req, detail) =>
  store.audit(event, accountId, method, ipHashOf(req), detail).catch(() => undefined);

async function issueSession(accountId, label, method = 'password', req = null) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  const s = {
    tokenHash: tokenHash(token), id: randomBytes(12).toString('hex'), accountId,
    deviceLabel: deviceLabel(label), createdAt: now, lastSeenAt: now,
    expiresAt: now + SESSION_DAYS * 24 * 3600_000, revoked: false,
    authMethod: method, ipHash: req ? ipHashOf(req) : null,
    userAgent: String(req?.headers?.['user-agent'] ?? '').slice(0, 200),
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

const json = (res, status, body, headers = {}) => {
  // Additive machine-readable code alongside the human error string
  // (api-design: consistent errors without breaking existing clients).
  const out = body && typeof body.error === 'string' && !body.code
    ? { ...body, code: body.error.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) }
    : body;
  res.writeHead(status, {
    'content-type': 'application/json',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    ...(res.requestId ? { 'x-request-id': res.requestId } : {}),
    ...headers,
  });
  res.end(JSON.stringify(out));
};
const tooMany = (res, retryAfter) =>
  json(res, 429, { error: 'too many attempts, try again later' }, { 'retry-after': String(retryAfter) });

export const server = createServer(async (req, res) => {
  res.requestId = randomBytes(8).toString('hex');
  const startedAt = Date.now();
  res.on('finish', () => {
    // Structured access log: no bodies, no tokens, no emails.
    console.log(JSON.stringify({
      t: new Date().toISOString(), id: res.requestId, method: req.method,
      path: String(req.url).split('?')[0], status: res.statusCode,
      ms: Date.now() - startedAt,
    }));
  });
  try {
    const url = new URL(req.url, 'http://localhost');
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > MAX_BODY) return json(res, 413, { error: 'too large' }); }
    if (raw && !String(req.headers['content-type'] ?? '').includes('application/json'))
      return json(res, 415, { error: 'application/json required' });
    const body = raw ? JSON.parse(raw) : {};

    if (req.method === 'GET' && url.pathname === '/health')
      return json(res, 200, { ok: true, storage: pg ? 'postgres' : 'file-dev-fallback', ciphertextOnly: true });
    if (req.method === 'GET' && url.pathname === '/ready') {
      // Readiness != liveness: DB must answer before traffic is routed.
      if (pg) await pg.query('SELECT 1');
      return json(res, 200, { ready: true });
    }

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
      const email = normalizeEmail(body.email);
      const { password } = body;
      const retry = rateLimited(`${url.pathname}:${ipHashOf(req)}:${email}`);
      if (retry) return tooMany(res, retry);
      if (!validEmail(email) || typeof password !== 'string' || password.length < 10 || password.length > 256)
        return json(res, 400, { error: 'email + password (10+ chars) required' });
      let accountId;
      if (url.pathname === '/v1/register') {
        if (await store.accountByEmail(email)) return json(res, 409, { error: 'account exists' });
        accountId = await store.createAccount({ email, passwordHash: hashPassword(password) });
        await audit('register', accountId, 'password', req);
      } else {
        const a = await store.accountByEmail(email);
        const ok = checkPassword(password, a?.passwordHash ?? DUMMY_HASH);
        if (!a || !ok) {
          await audit('login-failed', a?.id ?? null, 'password', req);
          return json(res, 401, { error: 'bad credentials' });
        }
        accountId = a.id;
        await audit('login', accountId, 'password', req);
      }
      return json(res, 200, await issueSession(accountId, body.deviceLabel, 'password', req));
    }

    // Google sign-in: extension does PKCE, server exchanges the code and
    // verifies the ID token (signature/iss/aud/exp) before any session.
    if (req.method === 'POST' && url.pathname === '/v1/auth/google') {
      if (!GOOGLE_CLIENT_ID)
        return json(res, 501, { error: 'google-not-configured', reason: 'GOOGLE_CLIENT_ID not set on this server' });
      const retryG = rateLimited(`/v1/auth/google:${ipHashOf(req)}`, 20);
      if (retryG) return tooMany(res, retryG);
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
      const email = normalizeEmail(claims.email);
      let account = await store.accountByGoogleSub(claims.sub);
      if (!account) {
        const byEmail = await store.accountByEmail(email);
        if (byEmail) {
          await store.linkGoogle(byEmail.id, claims.sub, email);
          account = byEmail;
        } else {
          const id = await store.createAccount({ email, googleSub: claims.sub, emailVerified: true });
          await store.linkGoogle(id, claims.sub, email);
          account = { id };
        }
      }
      await audit('login', account.id, 'google', req);
      return json(res, 200, { ...(await issueSession(account.id, body.deviceLabel, 'google', req)), email });
    }

    // Magic link: disabled honestly until SMTP is configured.
    if (req.method === 'POST' && url.pathname === '/v1/auth/magic-link') {
      if (!magicConfigured)
        return json(res, 501, {
          error: 'magic-link-not-configured',
          reason: 'SMTP not configured on this server (SMTP_HOST unset); magic link disabled, nothing sent',
        });
      const email = normalizeEmail(body.email);
      const retryM = rateLimited(`/v1/auth/magic-link:${ipHashOf(req)}:${email}`, 5);
      if (retryM) return tooMany(res, retryM);
      if (!validEmail(email))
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
      const normalized = normalizeEmail(email);
      let account = await store.accountByEmail(normalized);
      const accountId = account?.id ?? await store.createAccount({ email: normalized, emailVerified: true });
      await audit('login', accountId, 'magic-link', req);
      return json(res, 200, { ...(await issueSession(accountId, body.deviceLabel, 'magic-link', req)), email: normalized });
    }

    const session = await auth(req);
    if (!session) return json(res, 401, { error: 'unauthorized' });
    const { accountId } = session;

    // Sessions / devices.
    if (req.method === 'GET' && url.pathname === '/v1/sessions') {
      const list = await store.listSessions(accountId);
      return json(res, 200, {
        sessions: list.slice(0, 100).map(s => ({
          id: s.id, deviceLabel: s.deviceLabel, createdAt: s.createdAt,
          lastSeenAt: s.lastSeenAt, expiresAt: s.expiresAt,
          current: s.tokenHash === session.tokenHash,
        })),
      });
    }
    const revokeMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (req.method === 'DELETE' && revokeMatch) {
      const ok = await store.revokeSession(accountId, revokeMatch[1]);
      if (ok) await audit('session-revoked', accountId, null, req);
      return ok ? json(res, 200, { ok: true }) : json(res, 404, { error: 'session not found' });
    }
    if (req.method === 'POST' && url.pathname === '/v1/sessions/revoke-others') {
      return json(res, 200, { ok: true, revoked: await store.revokeOtherSessions(accountId, session.tokenHash) });
    }
    if (req.method === 'DELETE' && url.pathname === '/v1/account') {
      // Full erase: account, sessions, blobs, identities, recovery wrap.
      // Requires typed confirmation so a stray call cannot wipe sync.
      if (body.confirm !== 'delete-my-account')
        return json(res, 400, { error: 'confirm: "delete-my-account" required' });
      await audit('account-deleted', accountId, null, req);
      await store.deleteAccount(accountId);
      return json(res, 200, { ok: true, deleted: true });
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
        await audit('recovery-wrap-updated', accountId, null, req);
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
        const written = await store.putBlob(accountId, body, session.sessionId);
        if (!written) {
          const current = await store.blob(accountId, category);
          return json(res, 409, { error: 'version conflict', currentVersion: current?.version });
        }
        return json(res, 200, { ok: true, category, version: body.version, tombstone: !!body.tombstone });
      }
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    return json(res, 500, { error: String(e.message || e) });
  }
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, () => console.log(`lumatrail-sync on :${PORT}`));
  const timer = setInterval(() => store.cleanup().catch(() => undefined), 3600_000);
  timer.unref();
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      server.close(async () => {
        if (pg) await pg.end().catch(() => undefined);
        process.exit(0);
      });
      setTimeout(() => process.exit(1), 10_000).unref();
    });
  }
}
