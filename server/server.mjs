// LumaTrail E2E sync server — zero dependencies.
// Stores ciphertext envelopes only; never plaintext, never the sync
// passphrase. Account password (scrypt) is auth only and cannot decrypt
// blobs. Storage: Postgres when DATABASE_URL + `pg` package are present,
// else a local JSON file (DEV FALLBACK, labelled — not for production).
import { createServer } from 'node:http';
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const PORT = Number(process.env.PORT || 8793);
const CATEGORIES = new Set(['vault', 'memory', 'settings', 'history']);
const MAX_BODY = 2 * 1024 * 1024;

// ---- storage adapter -------------------------------------------------
let pg = null;
if (process.env.DATABASE_URL) {
  try {
    const { default: pkg } = await import('pg');
    pg = new pkg.Pool({ connectionString: process.env.DATABASE_URL });
    const sql = readFileSync(new URL('./migrations/001_init.sql', import.meta.url), 'utf8');
    await pg.query(sql);
    console.log('storage: Postgres (migrations applied)');
  } catch (e) {
    console.error('Postgres unavailable, refusing to fall back silently:', e.message);
    process.exit(1);
  }
} else {
  console.log('storage: LOCAL FILE DEV FALLBACK (set DATABASE_URL for Postgres)');
}
const FILE = process.env.SYNC_DATA_FILE || new URL('./sync-data.json', import.meta.url).pathname;
let fileDb = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : { accounts: {}, sessions: {}, blobs: {} };
const saveFile = () => writeFileSync(FILE, JSON.stringify(fileDb));

const store = pg
  ? {
      async account(email) { return (await pg.query('SELECT * FROM accounts WHERE email=$1', [email])).rows[0] ?? null; },
      async createAccount(email, hash) {
        const r = await pg.query('INSERT INTO accounts(email,password_hash) VALUES($1,$2) RETURNING id', [email, hash]);
        return r.rows[0].id;
      },
      async session(tokenHash) {
        const r = (await pg.query('SELECT account_id,expires_at FROM sessions WHERE token_hash=$1', [tokenHash])).rows[0];
        return r ? { accountId: r.account_id, expiresAt: +new Date(r.expires_at) } : null;
      },
      async createSession(tokenHash, accountId, expiresAt) {
        await pg.query('INSERT INTO sessions VALUES($1,$2,$3)', [tokenHash, accountId, new Date(expiresAt)]);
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
      async account(email) { const a = fileDb.accounts[email]; return a ? { id: a.id, password_hash: a.hash } : null; },
      async createAccount(email, hash) { const id = randomBytes(16).toString('hex'); fileDb.accounts[email] = { id, hash }; saveFile(); return id; },
      async session(h) { return fileDb.sessions[h] ?? null; },
      async createSession(h, accountId, expiresAt) { fileDb.sessions[h] = { accountId, expiresAt }; saveFile(); },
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
  const [salt, hash] = stored.split(':');
  const got = scryptSync(pw, Buffer.from(salt, 'hex'), 64);
  return timingSafeEqual(got, Buffer.from(hash, 'hex'));
};
const tokenHash = t => createHash('sha256').update(t).digest('hex');

async function auth(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const s = await store.session(tokenHash(m[1]));
  return s && s.expiresAt > Date.now() ? s.accountId : null;
}

function validEnvelope(env, category) {
  return env && env.kind === 'lumatrail-sync' && env.v === 1 && env.category === category &&
    Number.isInteger(env.version) && env.version > 0 && typeof env.deviceId === 'string' &&
    (env.tombstone === true || (typeof env.ciphertext === 'string' && env.ciphertext.length > 0 &&
      typeof env.salt === 'string' && typeof env.iv === 'string'));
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

    if (req.method === 'POST' && (url.pathname === '/v1/register' || url.pathname === '/v1/login')) {
      const { email, password } = body;
      if (typeof email !== 'string' || !email.includes('@') || typeof password !== 'string' || password.length < 10)
        return json(res, 400, { error: 'email + password (10+ chars) required' });
      let accountId;
      if (url.pathname === '/v1/register') {
        if (await store.account(email)) return json(res, 409, { error: 'account exists' });
        accountId = await store.createAccount(email, hashPassword(password));
      } else {
        const a = await store.account(email);
        if (!a || !checkPassword(password, a.password_hash)) return json(res, 401, { error: 'bad credentials' });
        accountId = a.id;
      }
      const token = randomBytes(32).toString('base64url');
      await store.createSession(tokenHash(token), accountId, Date.now() + 30 * 24 * 3600_000);
      return json(res, 200, { token, expiresInDays: 30 });
    }

    const accountId = await auth(req);
    if (!accountId) return json(res, 401, { error: 'unauthorized' });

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
