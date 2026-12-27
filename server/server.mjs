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
import { randomBytes, scryptSync, timingSafeEqual, createHash, createPublicKey, createVerify } from 'node:crypto';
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
// Registration gate (.25): open (default) | restricted (allowlist emails
// or invite code) | invite (invite code only) | closed (no new accounts;
// existing sign-in unaffected). Staging deploys use restricted/invite so
// a public URL is not an open account factory.
const REGISTRATION_MODE = ['open', 'restricted', 'invite', 'closed'].includes(process.env.REGISTRATION_MODE)
  ? process.env.REGISTRATION_MODE
  : 'open';
const REGISTRATION_ALLOWLIST = new Set(
  (process.env.REGISTRATION_ALLOWLIST || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean),
);
const INVITE_CODES = new Set(
  (process.env.INVITE_CODES || '')
    .split(',')
    .map(e => e.trim())
    .filter(Boolean),
);
function registrationAllowed(email, inviteCode) {
  if (REGISTRATION_MODE === 'open') return true;
  if (REGISTRATION_MODE === 'closed') return false;
  if (inviteCode && INVITE_CODES.has(String(inviteCode))) return true;
  if (REGISTRATION_MODE === 'restricted' && REGISTRATION_ALLOWLIST.has(email)) return true;
  return false;
}
const GOOGLE_TOKEN_URL =
  testEndpoints && process.env.GOOGLE_TOKEN_URL ? process.env.GOOGLE_TOKEN_URL : 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS_URL =
  testEndpoints && process.env.GOOGLE_JWKS_URL
    ? process.env.GOOGLE_JWKS_URL
    : 'https://www.googleapis.com/oauth2/v3/certs';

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
SMTP.from = SMTP.from.replace(/[\r\n<>]/g, '').slice(0, 254) || 'lumatrail@localhost';
const magicConfigured = !!SMTP.host;
// Mail transport security (.24): credentials and sign-in codes must not
// cross the network in plaintext. Implicit TLS (SMTP_SECURE=1) or a
// STARTTLS upgrade before AUTH is required for nonlocal hosts; a server
// that does not advertise STARTTLS is refused before AUTH. Plaintext is
// only for loopback dev servers, or explicit SMTP_ALLOW_PLAINTEXT=1.
const smtpIsLocal = ['localhost', '127.0.0.1', '::1'].includes(SMTP.host.toLowerCase());
const smtpPlaintextAllowed = smtpIsLocal || process.env.SMTP_ALLOW_PLAINTEXT === '1';
// Debug magic token: test endpoints AND the debug flag, never either
// alone (the flag alone in production would hand a sign-in token for
// any email to anyone who asks).
const debugMagicToken = testEndpoints && process.env['MAGIC_LINK_DEBUG_RETURN_TOKEN'] === '1';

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
      connectionTimeoutMillis: 10_000,
      query_timeout: 15_000,
    });
    await pg.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    for (const f of ['001_init.sql', '002_auth.sql', '003_hardening.sql', '004_production.sql', '005_quarantine.sql']) {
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
fileDb.quarantine ??= {};
const saveFile = () => writeFileSync(FILE, JSON.stringify(fileDb));

const accountRow = r =>
  r && {
    id: r.id,
    email: r.email,
    passwordHash: r.password_hash ?? r.hash ?? null,
    googleSub: r.google_sub ?? r.googleSub ?? null,
    emailVerified: !!(r.email_verified ?? r.emailVerified),
    status: r.status ?? 'active',
    createdAt: r.created_at ? +new Date(r.created_at) : (r.createdAt ?? null),
    lastLoginAt: r.last_login_at ? +new Date(r.last_login_at) : (r.lastLoginAt ?? null),
  };
const sessionRow = (tokenHash, r) =>
  r && {
    tokenHash,
    id: r.id,
    accountId: r.account_id ?? r.accountId,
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
           WHERE i.provider='google' AND i.subject=$1`,
          [sub],
        );
        return accountRow(r.rows[0]);
      },
      async createAccount({ email, passwordHash = null, googleSub = null, emailVerified = false }) {
        const r = await pg.query(
          'INSERT INTO accounts(email,password_hash,google_sub,email_verified) VALUES($1,$2,$3,$4) RETURNING id',
          [email, passwordHash, googleSub, emailVerified],
        );
        return r.rows[0].id;
      },
      async linkGoogle(id, sub, email) {
        await pg.query('UPDATE accounts SET google_sub=$2, email_verified=true WHERE id=$1', [id, sub]);
        await pg.query(
          `INSERT INTO identities(provider,subject,account_id,email,email_verified,last_login_at)
           VALUES('google',$1,$2,$3,true,now())
           ON CONFLICT (provider,subject) DO UPDATE SET last_login_at=now()`,
          [sub, id, email],
        );
      },
      async accountById(id) {
        return accountRow((await pg.query('SELECT * FROM accounts WHERE id=$1', [id])).rows[0]);
      },
      // Account-claim handling (.24): a verified identity meeting an
      // unverified password account cannot tell a malicious
      // pre-registration from the legitimate owner migrating, so nothing
      // is purged by default (409 link-required in the route). Password
      // proof links and keeps everything; an explicit confirmed claim
      // QUARANTINES blobs/recovery/password-hash for 30 days (restorable
      // with the old password) instead of deleting them.
      async accountDataSummary(id) {
        const blobs = await pg.query('SELECT count(*)::int AS n FROM blobs WHERE account_id=$1', [id]);
        const recovery = await pg.query('SELECT 1 FROM recovery_wraps WHERE account_id=$1', [id]);
        return { blobs: blobs.rows[0].n, recovery: recovery.rows.length > 0 };
      },
      async markVerifiedKeepData(id) {
        await pg.query('UPDATE sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL', [id]);
        await pg.query('UPDATE accounts SET email_verified=true, updated_at=now() WHERE id=$1', [id]);
      },
      async quarantineAccount(id) {
        const client = await pg.connect();
        try {
          await client.query('BEGIN');
          const account = (await client.query('SELECT password_hash FROM accounts WHERE id=$1 FOR UPDATE', [id]))
            .rows[0];
          const blobs = (await client.query('SELECT envelope FROM blobs WHERE account_id=$1', [id])).rows.map(
            r => r.envelope,
          );
          const recovery =
            (await client.query('SELECT wrap FROM recovery_wraps WHERE account_id=$1', [id])).rows[0]?.wrap ?? null;
          await client.query(
            `INSERT INTO account_quarantine(account_id,blobs,recovery,password_hash,quarantined_at,expires_at)
             VALUES($1,$2,$3,$4,now(),now() + interval '30 days')
             ON CONFLICT(account_id) DO UPDATE SET blobs=$2,recovery=$3,password_hash=$4,
               quarantined_at=now(),expires_at=now() + interval '30 days'`,
            [id, JSON.stringify(blobs), recovery ? JSON.stringify(recovery) : null, account?.password_hash ?? null],
          );
          await client.query('DELETE FROM blobs WHERE account_id=$1', [id]);
          await client.query('DELETE FROM recovery_wraps WHERE account_id=$1', [id]);
          await client.query('UPDATE sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL', [id]);
          await client.query(
            'UPDATE accounts SET password_hash=NULL, email_verified=true, updated_at=now() WHERE id=$1',
            [id],
          );
          await client.query('COMMIT');
          return { blobsQuarantined: blobs.length, recoveryQuarantined: recovery ? 1 : 0 };
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        } finally {
          client.release();
        }
      },
      async getQuarantine(id) {
        const r = (await pg.query('SELECT * FROM account_quarantine WHERE account_id=$1 AND expires_at>now()', [id]))
          .rows[0];
        return (
          r && {
            blobs: r.blobs ?? [],
            recovery: r.recovery ?? null,
            passwordHash: r.password_hash ?? null,
            quarantinedAt: +new Date(r.quarantined_at),
            expiresAt: +new Date(r.expires_at),
          }
        );
      },
      async restoreQuarantine(id) {
        // One transaction (.25 F): lock quarantine + account, recheck
        // conflicts inside it, require every write, delete quarantine
        // only on success — a failure leaves the original intact.
        const client = await pg.connect();
        try {
          await client.query('BEGIN');
          const q = (
            await client.query('SELECT * FROM account_quarantine WHERE account_id=$1 AND expires_at>now() FOR UPDATE', [
              id,
            ])
          ).rows[0];
          if (!q) {
            await client.query('ROLLBACK');
            return null;
          }
          const blobs = q.blobs ?? [];
          const conflicts = [];
          for (const env of blobs) {
            const existing = await client.query('SELECT 1 FROM blobs WHERE account_id=$1 AND category=$2', [
              id,
              env.category,
            ]);
            if (existing.rows.length) conflicts.push(env.category);
          }
          if (q.recovery && (await client.query('SELECT 1 FROM recovery_wraps WHERE account_id=$1', [id])).rows.length)
            conflicts.push('recovery');
          if (conflicts.length) {
            await client.query('ROLLBACK');
            return { restored: 0, conflicts };
          }
          for (const env of blobs) {
            const r = await client.query(
              `INSERT INTO blobs(account_id,category,version,device_id,envelope,tombstone,updated_at)
               VALUES($1,$2,$3,$4,$5,$6,now())`,
              [id, env.category, env.version, env.deviceId, env, !!env.tombstone],
            );
            if (!r.rowCount) throw new Error('quarantine restore blob write failed');
          }
          if (q.recovery)
            await client.query('INSERT INTO recovery_wraps(account_id,wrap,updated_at) VALUES($1,$2,now())', [
              id,
              q.recovery,
            ]);
          await client.query('DELETE FROM account_quarantine WHERE account_id=$1', [id]);
          await client.query('COMMIT');
          return { restored: blobs.length + (q.recovery ? 1 : 0), conflicts: [] };
        } catch (e) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw e;
        } finally {
          client.release();
        }
      },
      async audit(event, accountId, method, ipHash, detail = {}) {
        await pg
          .query('INSERT INTO audit_events(account_id,event,auth_method,ip_hash,detail) VALUES($1,$2,$3,$4,$5)', [
            accountId,
            event,
            method,
            ipHash,
            detail,
          ])
          .catch(() => undefined);
      },
      async session(tokenHash) {
        const r = (await pg.query('SELECT * FROM sessions WHERE token_hash=$1', [tokenHash])).rows[0];
        return sessionRow(tokenHash, r);
      },
      async createSession(s) {
        await pg.query(
          `INSERT INTO sessions(token_hash,account_id,expires_at,id,device_label,created_at,last_seen_at,auth_method,ip_hash,user_agent)
           VALUES($1,$2,$3,$4,$5,$6,$6,$7,$8,$9)`,
          [
            s.tokenHash,
            s.accountId,
            new Date(s.expiresAt),
            s.id,
            s.deviceLabel,
            new Date(s.createdAt),
            s.authMethod,
            s.ipHash,
            s.userAgent,
          ],
        );
        await pg.query('UPDATE accounts SET last_login_at=now(), updated_at=now() WHERE id=$1', [s.accountId]);
      },
      async touchSession(tokenHash, now) {
        await pg.query('UPDATE sessions SET last_seen_at=$2 WHERE token_hash=$1', [tokenHash, new Date(now)]);
      },
      async listSessions(accountId) {
        const r = await pg.query(
          'SELECT * FROM sessions WHERE account_id=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY created_at',
          [accountId],
        );
        return r.rows.map(x => sessionRow(x.token_hash, x));
      },
      async revokeSession(accountId, id) {
        const r = await pg.query(
          'UPDATE sessions SET revoked_at=now() WHERE account_id=$1 AND id=$2 AND revoked_at IS NULL',
          [accountId, id],
        );
        return r.rowCount > 0;
      },
      async revokeOtherSessions(accountId, keepTokenHash) {
        const r = await pg.query(
          'UPDATE sessions SET revoked_at=now() WHERE account_id=$1 AND token_hash<>$2 AND revoked_at IS NULL',
          [accountId, keepTokenHash],
        );
        return r.rowCount;
      },
      async getRecovery(accountId) {
        const r = (await pg.query('SELECT wrap FROM recovery_wraps WHERE account_id=$1', [accountId])).rows[0];
        return r?.wrap ?? null;
      },
      async putRecovery(accountId, wrap) {
        await pg.query(
          `INSERT INTO recovery_wraps(account_id,wrap,updated_at) VALUES($1,$2,now())
           ON CONFLICT(account_id) DO UPDATE SET wrap=$2, updated_at=now()`,
          [accountId, wrap],
        );
      },
      async putMagic(tokenHash, email, expiresAt) {
        await pg.query('INSERT INTO magic_links(token_hash,email,expires_at) VALUES($1,$2,$3)', [
          tokenHash,
          email,
          new Date(expiresAt),
        ]);
      },
      async peekMagic(tokenHash) {
        const r = await pg.query(
          'SELECT email FROM magic_links WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()',
          [tokenHash],
        );
        return r.rows[0]?.email ?? null;
      },
      async consumeMagic(tokenHash) {
        const r = await pg.query(
          'UPDATE magic_links SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now() RETURNING email',
          [tokenHash],
        );
        return r.rows[0]?.email ?? null;
      },
      async deleteAccount(accountId) {
        // FK cascades remove sessions/blobs/identities/recovery; audit
        // rows keep event with account_id SET NULL (no personal data).
        await pg.query('DELETE FROM accounts WHERE id=$1', [accountId]);
      },
      async setPassword(id, passwordHash) {
        await pg.query('UPDATE accounts SET password_hash=$2, updated_at=now() WHERE id=$1', [id, passwordHash]);
      },
      async setEmailVerified(id, verified) {
        await pg.query('UPDATE accounts SET email_verified=$2, updated_at=now() WHERE id=$1', [id, verified]);
      },
      async cleanup() {
        await pg.query("DELETE FROM sessions WHERE expires_at <= now() OR revoked_at < now() - interval '30 days'");
        await pg.query('DELETE FROM magic_links WHERE expires_at <= now()');
        // Expired quarantine is deleted, not just filtered on read (.25 F).
        const purged = await pg.query('DELETE FROM account_quarantine WHERE expires_at <= now()');
        return { quarantinePurged: purged.rowCount };
      },
      async blob(accountId, category) {
        const r = (
          await pg.query('SELECT envelope FROM blobs WHERE account_id=$1 AND category=$2', [accountId, category])
        ).rows[0];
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
          [accountId, env.category, env.version, env.deviceId, env, !!env.tombstone, sessionId],
        );
        return r.rows.length > 0;
      },
      async listBlobs(accountId) {
        const r = await pg.query(
          'SELECT category,version,device_id,tombstone,updated_at FROM blobs WHERE account_id=$1',
          [accountId],
        );
        return r.rows.map(x => ({
          category: x.category,
          version: Number(x.version),
          deviceId: x.device_id,
          tombstone: x.tombstone,
          updatedAt: +new Date(x.updated_at),
        }));
      },
    }
  : {
      async accountByEmail(email) {
        return accountRow(fileDb.accounts[email]);
      },
      async accountByGoogleSub(sub) {
        const ident = fileDb.identities[`google:${sub}`];
        if (ident) return accountRow(Object.values(fileDb.accounts).find(a => a.id === ident.accountId));
        return accountRow(Object.values(fileDb.accounts).find(a => a.googleSub === sub));
      },
      async createAccount({ email, passwordHash = null, googleSub = null, emailVerified = false }) {
        const id = randomBytes(16).toString('hex');
        fileDb.accounts[email] = {
          id,
          email,
          hash: passwordHash,
          googleSub,
          emailVerified,
          status: 'active',
          createdAt: Date.now(),
          lastLoginAt: null,
        };
        saveFile();
        return id;
      },
      async linkGoogle(id, sub, email) {
        const a = Object.values(fileDb.accounts).find(x => x.id === id);
        if (a) {
          a.googleSub = sub;
          a.emailVerified = true;
        }
        fileDb.identities[`google:${sub}`] = { accountId: id, email, emailVerified: true };
        saveFile();
      },
      async accountById(id) {
        return accountRow(Object.values(fileDb.accounts).find(a => a.id === id));
      },
      async accountDataSummary(id) {
        return {
          blobs: Object.keys(fileDb.blobs).filter(k => k.startsWith(id + ':')).length,
          recovery: !!fileDb.recovery[id],
        };
      },
      async markVerifiedKeepData(id) {
        for (const sess of Object.values(fileDb.sessions)) if (sess.accountId === id) sess.revoked = true;
        const a = Object.values(fileDb.accounts).find(x => x.id === id);
        if (a) a.emailVerified = true;
        saveFile();
      },
      async quarantineAccount(id) {
        const blobs = Object.entries(fileDb.blobs)
          .filter(([k]) => k.startsWith(id + ':'))
          .map(([, v]) => v);
        for (const k of Object.keys(fileDb.blobs)) if (k.startsWith(id + ':')) delete fileDb.blobs[k];
        const recovery = fileDb.recovery[id] ?? null;
        delete fileDb.recovery[id];
        for (const sess of Object.values(fileDb.sessions)) if (sess.accountId === id) sess.revoked = true;
        const a = Object.values(fileDb.accounts).find(x => x.id === id);
        fileDb.quarantine[id] = {
          blobs,
          recovery,
          passwordHash: a?.hash ?? null,
          quarantinedAt: Date.now(),
          expiresAt: Date.now() + 30 * 24 * 3600_000,
        };
        if (a) {
          a.hash = null;
          a.emailVerified = true;
        }
        saveFile();
        return { blobsQuarantined: blobs.length, recoveryQuarantined: recovery ? 1 : 0 };
      },
      async getQuarantine(id) {
        const q = fileDb.quarantine[id];
        return q && q.expiresAt > Date.now() ? q : null;
      },
      async restoreQuarantine(id) {
        const q = await this.getQuarantine(id);
        if (!q) return null;
        const conflicts = [];
        for (const env of q.blobs) if (fileDb.blobs[`${id}:${env.category}`]) conflicts.push(env.category);
        if (q.recovery && fileDb.recovery[id]) conflicts.push('recovery');
        if (conflicts.length) return { restored: 0, conflicts };
        for (const env of q.blobs) fileDb.blobs[`${id}:${env.category}`] = env;
        if (q.recovery) fileDb.recovery[id] = q.recovery;
        delete fileDb.quarantine[id];
        saveFile();
        return { restored: q.blobs.length + (q.recovery ? 1 : 0), conflicts: [] };
      },
      async audit(event, accountId, method, ipHash, detail = {}) {
        fileDb.audit.push({ event, accountId, method, ipHash, detail, at: Date.now() });
        if (fileDb.audit.length > 1000) fileDb.audit = fileDb.audit.slice(-1000);
        saveFile();
      },
      async session(h) {
        return sessionRow(h, fileDb.sessions[h]);
      },
      async createSession(s) {
        fileDb.sessions[s.tokenHash] = { ...s };
        saveFile();
      },
      async touchSession(h, now) {
        if (fileDb.sessions[h]) {
          fileDb.sessions[h].lastSeenAt = now;
          saveFile();
        }
      },
      async listSessions(accountId) {
        return Object.entries(fileDb.sessions)
          .map(([h, s]) => sessionRow(h, s))
          .filter(s => s.accountId === accountId && !s.revoked && s.expiresAt > Date.now());
      },
      async revokeSession(accountId, id) {
        const s = Object.values(fileDb.sessions).find(x => x.accountId === accountId && x.id === id && !x.revoked);
        if (!s) return false;
        s.revoked = true;
        saveFile();
        return true;
      },
      async revokeOtherSessions(accountId, keepTokenHash) {
        let n = 0;
        for (const [h, s] of Object.entries(fileDb.sessions))
          if (s.accountId === accountId && h !== keepTokenHash && !s.revoked) {
            s.revoked = true;
            n++;
          }
        saveFile();
        return n;
      },
      async getRecovery(accountId) {
        return fileDb.recovery[accountId] ?? null;
      },
      async putRecovery(accountId, wrap) {
        fileDb.recovery[accountId] = wrap;
        saveFile();
      },
      async putMagic(tokenHash, email, expiresAt) {
        fileDb.magic[tokenHash] = { email, expiresAt, used: false };
        saveFile();
      },
      async peekMagic(tokenHash) {
        const m = fileDb.magic[tokenHash];
        return m && !m.used && m.expiresAt > Date.now() ? m.email : null;
      },
      async consumeMagic(tokenHash) {
        const m = fileDb.magic[tokenHash];
        if (!m || m.used || m.expiresAt <= Date.now()) return null;
        m.used = true;
        saveFile();
        return m.email;
      },
      async deleteAccount(accountId) {
        for (const [email, a] of Object.entries(fileDb.accounts)) if (a.id === accountId) delete fileDb.accounts[email];
        for (const [h, sess] of Object.entries(fileDb.sessions))
          if (sess.accountId === accountId) delete fileDb.sessions[h];
        for (const k of Object.keys(fileDb.blobs)) if (k.startsWith(accountId + ':')) delete fileDb.blobs[k];
        for (const k of Object.keys(fileDb.identities))
          if (fileDb.identities[k].accountId === accountId) delete fileDb.identities[k];
        delete fileDb.recovery[accountId];
        delete fileDb.quarantine[accountId];
        saveFile();
      },
      async setPassword(id, passwordHash) {
        const a = Object.values(fileDb.accounts).find(x => x.id === id);
        if (a) {
          a.hash = passwordHash;
          saveFile();
        }
      },
      async setEmailVerified(id, verified) {
        const a = Object.values(fileDb.accounts).find(x => x.id === id);
        if (a) {
          a.emailVerified = verified;
          saveFile();
        }
      },
      async cleanup() {
        const now = Date.now();
        for (const [h, sess] of Object.entries(fileDb.sessions)) if (sess.expiresAt <= now) delete fileDb.sessions[h];
        for (const [h, m] of Object.entries(fileDb.magic)) if (m.expiresAt <= now) delete fileDb.magic[h];
        let quarantinePurged = 0;
        for (const [id, q] of Object.entries(fileDb.quarantine))
          if (q.expiresAt <= now) {
            delete fileDb.quarantine[id];
            quarantinePurged++;
          }
        saveFile();
        return { quarantinePurged };
      },
      async blob(accountId, category) {
        return fileDb.blobs[`${accountId}:${category}`] ?? null;
      },
      async putBlob(accountId, env) {
        const existing = fileDb.blobs[`${accountId}:${env.category}`];
        if (existing && env.version <= existing.version) return false;
        fileDb.blobs[`${accountId}:${env.category}`] = env;
        saveFile();
        return true;
      },
      async listBlobs(accountId) {
        return Object.entries(fileDb.blobs)
          .filter(([k]) => k.startsWith(accountId + ':'))
          .map(([, e]) => ({
            category: e.category,
            version: e.version,
            deviceId: e.deviceId,
            tombstone: !!e.tombstone,
            updatedAt: e.updatedAt,
          }));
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
  if (!stored || typeof stored !== 'string' || typeof pw !== 'string') return false;
  const parts = stored.split('$');
  // Legacy format salt:hash (default scrypt params) still verifies.
  const [saltHex, hashHex, params] =
    parts.length === 4 ? [parts[2], parts[3], SCRYPT] : [...stored.split(':'), undefined];
  if (!/^[0-9a-f]{32}$/.test(saltHex ?? '') || !/^[0-9a-f]{128}$/.test(hashHex ?? '')) return false;
  const got = scryptSync(pw, Buffer.from(saltHex, 'hex'), 64, params);
  const want = Buffer.from(hashHex, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
};
// Timing equalization: unknown accounts pay the same scrypt cost, so
// login latency does not enumerate registered emails.
const DUMMY_HASH = hashPassword(randomBytes(24).toString('hex'));
const tokenHash = t => createHash('sha256').update(t).digest('hex');
const deviceLabel = v => (typeof v === 'string' ? v.slice(0, 80) : '');
const normalizeEmail = v => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 254;
// Rate-limit identity: behind a TLS proxy (Render/Fly) remoteAddress is
// the proxy, so every user would share one auth bucket. TRUST_PROXY=1
// (set only when a trusted proxy that appends X-Forwarded-For fronts
// this server and direct access is blocked) keys buckets by the first
// forwarded address instead. Default off: XFF is spoofable direct.
const clientIpOf = req => {
  if (process.env.TRUST_PROXY === '1') {
    const xff = String(req.headers?.['x-forwarded-for'] ?? '')
      .split(',')[0]
      .trim();
    if (/^[0-9a-fA-F:.]{3,45}$/.test(xff)) return xff;
  }
  return String(req.socket?.remoteAddress ?? '');
};
const ipHashOf = req => createHash('sha256').update(clientIpOf(req)).digest('hex').slice(0, 32);

// Auth rate limiting: token bucket per IP+route+email. In-memory is
// correct for one instance; multi-instance deploys move this to Redis
// (documented in docs/SCHEMA.md). 429 + Retry-After, never silent.
const buckets = new Map();
function rateLimited(key, limit = 10, windowMs = 15 * 60_000) {
  const now = Date.now();
  const b = buckets.get(key) ?? { count: 0, resetAt: now + windowMs };
  if (now > b.resetAt) {
    b.count = 0;
    b.resetAt = now + windowMs;
  }
  b.count++;
  buckets.set(key, b);
  if (buckets.size > 10_000) {
    // Bound memory without resetting everyone's limit (clear-all would
    // let an attacker flush the limiter): evict expired, then oldest.
    for (const [k, v] of buckets) if (now > v.resetAt) buckets.delete(k);
    while (buckets.size > 10_000) buckets.delete(buckets.keys().next().value);
  }
  return b.count > limit ? Math.ceil((b.resetAt - now) / 1000) : 0;
}
const audit = (event, accountId, method, req, detail) =>
  store.audit(event, accountId, method, ipHashOf(req), detail).catch(() => undefined);

async function issueSession(accountId, label, method = 'password', req = null) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  const s = {
    tokenHash: tokenHash(token),
    id: randomBytes(12).toString('hex'),
    accountId,
    deviceLabel: deviceLabel(label),
    createdAt: now,
    lastSeenAt: now,
    expiresAt: now + SESSION_DAYS * 24 * 3600_000,
    revoked: false,
    authMethod: method,
    ipHash: req ? ipHashOf(req) : null,
    userAgent: String(req?.headers?.['user-agent'] ?? '').slice(0, 200),
  };
  await store.createSession(s);
  // principalId (.30.2): the immutable account-lifetime id. Clients
  // partition local data by it, never by email, so a deleted and
  // re-registered same-email account inherits nothing.
  return { token, sessionId: s.id, expiresInDays: SESSION_DAYS, principalId: accountId };
}

async function auth(req) {
  const m = /^Bearer ([A-Za-z0-9_-]{16,512})$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const h = tokenHash(m[1]);
  const s = await store.session(h);
  if (!s || s.revoked || s.expiresAt <= Date.now()) return null;
  // Disabled accounts (.24): existing sessions stop working too, not
  // just new sign-ins.
  const owner = await store.accountById(s.accountId);
  if (!owner || owner.status === 'disabled') return null;
  if (Date.now() - (s.lastSeenAt ?? 0) > 60_000) await store.touchSession(h, Date.now());
  return { accountId: s.accountId, tokenHash: h, sessionId: s.id };
}

// ---- Google ID-token verification (server-side, JWKS RS256) -----------
let jwksCache = { at: 0, keys: [] };
async function googleKeys() {
  if (Date.now() - jwksCache.at < 3600_000 && jwksCache.keys.length) return jwksCache.keys;
  const res = await fetch(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
  if (!res.ok) throw new Error(`Google JWKS fetch failed (${res.status})`);
  const text = await res.text();
  if (text.length > 262_144) throw new Error('Google JWKS response too large');
  const j = JSON.parse(text);
  if (!Array.isArray(j.keys) || j.keys.length > 32) throw new Error('Google JWKS response invalid');
  jwksCache = { at: Date.now(), keys: j.keys };
  return jwksCache.keys;
}
const b64urlJson = s => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

async function verifyGoogleIdToken(idToken, audience) {
  if (typeof idToken !== 'string' || idToken.length > 8192) throw new Error('ID token too large');
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('malformed ID token');
  const header = b64urlJson(parts[0]);
  const claims = b64urlJson(parts[1]);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length > 128)
    throw new Error('unexpected ID token alg');
  const jwk = (await googleKeys()).find(k => k.kid === header.kid);
  if (!jwk) throw new Error('unknown ID token signing key');
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  const ok = verifier.verify(createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('ID token signature invalid');
  if (!['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss))
    throw new Error('ID token issuer invalid');
  if (claims.aud !== audience) throw new Error('ID token audience invalid');
  if (!claims.exp || claims.exp * 1000 <= Date.now()) throw new Error('ID token expired');
  if (claims.nbf && claims.nbf * 1000 > Date.now() + 60_000) throw new Error('ID token not yet valid');
  if (claims.iat && claims.iat * 1000 > Date.now() + 300_000) throw new Error('ID token issued in the future');
  if (
    typeof claims.sub !== 'string' ||
    !claims.sub ||
    claims.sub.length > 255 ||
    typeof claims.email !== 'string' ||
    !validEmail(normalizeEmail(claims.email))
  )
    throw new Error('ID token missing sub/email');
  return claims;
}

// ---- magic-link email (minimal SMTP, only when configured) -------------
function sendMagicEmail(to, token) {
  return new Promise((resolve, reject) => {
    let socket = SMTP.secure
      ? tlsConnect(SMTP.port, SMTP.host, { servername: SMTP.host })
      : netConnect(SMTP.port, SMTP.host);
    const deadline = setTimeout(() => {
      socket.destroy();
      reject(new Error('SMTP timeout'));
    }, 30_000);
    deadline.unref?.();
    const done = fn => v => {
      clearTimeout(deadline);
      fn(v);
    };
    resolve = done(resolve);
    reject = done(reject);
    let encrypted = SMTP.secure;
    let buf = '';
    let lines = [];
    // Command queue; each entry runs when the previous reply completes.
    // STARTTLS is inserted dynamically after the first EHLO if needed.
    const queue = [
      {
        send: 'EHLO lumatrail',
        after: reply => {
          if (encrypted || smtpPlaintextAllowed) return;
          if (!/STARTTLS/i.test(reply))
            throw new Error(
              'SMTP server does not offer STARTTLS; refusing to send credentials/code in plaintext (set SMTP_SECURE=1, use a STARTTLS server, or SMTP_ALLOW_PLAINTEXT=1 for a trusted local relay)',
            );
          queue.unshift({ send: 'STARTTLS', expect: 220, upgrade: true }, { send: 'EHLO lumatrail' });
        },
      },
      ...(SMTP.user
        ? [
            { send: 'AUTH LOGIN' },
            { send: Buffer.from(SMTP.user).toString('base64') },
            { send: Buffer.from(SMTP.pass).toString('base64') },
          ]
        : []),
      { send: `MAIL FROM:<${SMTP.from}>` },
      { send: `RCPT TO:<${to}>` },
      { send: 'DATA', expect: 354 },
      {
        send:
          `From: ${SMTP.from}\r\nTo: ${to}\r\nSubject: Your LumaTrail sign-in code\r\n\r\n` +
          `Sign-in code (valid 15 minutes, single use):\r\n\r\n${token}\r\n.`,
      },
      { send: 'QUIT' },
    ];
    let current = null; // step awaiting a reply; null = greeting
    const attach = sock => {
      sock.setTimeout(15_000, () => {
        sock.destroy();
        reject(new Error('SMTP timeout'));
      });
      sock.on('data', onData);
      sock.on('error', reject);
    };
    const onData = chunk => {
      buf += chunk;
      if (buf.length > 65_536) {
        socket.destroy();
        return reject(new Error('SMTP response too large'));
      }
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        lines.push(line);
        // Final reply line is "NNN " (continuations are "NNN-").
        if (!/^\d{3} /.test(line) && !/^\d{3}$/.test(line)) continue;
        const reply = lines.join('\n');
        const code = Number(line.slice(0, 3));
        lines = [];
        try {
          if (current?.expect ? code !== current.expect : code >= 400) throw new Error(`SMTP refused (${code})`);
          current?.after?.(reply);
        } catch (e) {
          socket.destroy();
          return reject(e);
        }
        if (current?.upgrade) {
          // Wrap the plain socket in TLS, then continue the queue.
          const plain = socket;
          plain.removeListener('data', onData);
          socket = tlsConnect({ socket: plain, servername: SMTP.host }, () => {
            encrypted = true;
            current = queue.shift() ?? null;
            if (!current) {
              socket.end();
              return resolve();
            }
            socket.write(current.send + '\r\n');
          });
          socket.on('error', reject);
          socket.on('data', onData);
          socket.setTimeout(15_000, () => {
            socket.destroy();
            reject(new Error('SMTP timeout'));
          });
          current = { awaitingUpgrade: true };
          continue;
        }
        current = queue.shift() ?? null;
        if (!current) {
          socket.end();
          return resolve();
        }
        socket.write(current.send + '\r\n');
      }
    };
    attach(socket);
  });
}

const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const b64Bytes = (v, min, max) => {
  if (typeof v !== 'string' || !v || v.length % 4 !== 0 || !B64_RE.test(v)) return false;
  const n = Buffer.from(v, 'base64').length;
  return n >= min && n <= max;
};
const ENVELOPE_KEYS = new Set([
  'v',
  'kind',
  'category',
  'version',
  'updatedAt',
  'deviceId',
  'salt',
  'iv',
  'ciphertext',
  'tombstone',
]);
function validEnvelope(env, category) {
  // Category must match the route (cross-category replay), schema is
  // exact: allowlisted fields, bounded version/device, real base64
  // salt (16B) / iv (12B) / ciphertext, tombstones carry nothing.
  if (!env || typeof env !== 'object' || Array.isArray(env)) return false;
  if (Object.keys(env).some(k => !ENVELOPE_KEYS.has(k))) return false;
  if (env.kind !== 'lumatrail-sync' || env.v !== 1 || env.category !== category) return false;
  if (!Number.isInteger(env.version) || env.version < 1 || env.version > 2_147_483_647) return false;
  if (typeof env.updatedAt !== 'number' || !Number.isFinite(env.updatedAt) || env.updatedAt <= 0) return false;
  if (typeof env.deviceId !== 'string' || !env.deviceId || env.deviceId.length > 128) return false;
  if (env.tombstone !== undefined && typeof env.tombstone !== 'boolean') return false;
  if (env.tombstone === true) return env.salt === '' && env.iv === '' && env.ciphertext === '';
  return (
    b64Bytes(env.salt, 16, 16) &&
    b64Bytes(env.iv, 12, 12) &&
    typeof env.ciphertext === 'string' &&
    env.ciphertext.length <= 1_800_000 &&
    b64Bytes(env.ciphertext, 17, 1_200_064)
  );
}
const RECOVERY_KEYS = new Set(['v', 'kind', 'salt', 'iv', 'ciphertext', 'createdAt']);
function validRecoveryWrap(w) {
  if (!w || typeof w !== 'object' || Array.isArray(w)) return false;
  if (Object.keys(w).some(k => !RECOVERY_KEYS.has(k))) return false;
  return (
    w.kind === 'lumatrail-recovery-wrap' &&
    w.v === 1 &&
    b64Bytes(w.salt, 16, 16) &&
    b64Bytes(w.iv, 12, 12) &&
    b64Bytes(w.ciphertext, 17, 4096) &&
    typeof w.createdAt === 'number' &&
    Number.isFinite(w.createdAt) &&
    w.createdAt > 0
  );
}

const json = (res, status, body, headers = {}) => {
  // Additive machine-readable code alongside the human error string
  // (api-design: consistent errors without breaking existing clients).
  const out =
    body && typeof body.error === 'string' && !body.code
      ? {
          ...body,
          code: body.error
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 60),
        }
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

// ---- verified-claim resolution (.24 P0) --------------------------------
// A verified identity (Google / magic link) meeting an unverified
// password account is ambiguous: malicious pre-registration and the
// legitimate owner migrating look identical server-side. The old code
// purged blobs/recovery/password, destroying a legitimate user's synced
// data. Now: no proof + no explicit confirmation = 409 link-required and
// NOTHING changes. Correct password proof links and keeps all data. An
// explicit confirmed claim quarantines the old data for 30 days
// (restorable with the old password), revokes sessions and drops the
// password — an attacker's planted blobs/wrap never become trusted, and
// a legitimate owner's data is never silently deleted.
async function resolveVerifiedClaim(account, body, method, req) {
  if (account?.status === 'disabled')
    return {
      status: 403,
      payload: { error: 'account-disabled', reason: 'This account is disabled. Contact the server operator.' },
    };
  if (!account || account.emailVerified) return { ok: true };
  const summary = await store.accountDataSummary(account.id);
  const hasSyncData = summary.blobs > 0 || summary.recovery;
  if (account.passwordHash) {
    if (typeof body.password === 'string' && body.password) {
      if (!checkPassword(body.password, account.passwordHash)) {
        await audit('claim-password-proof-failed', account.id, method, req);
        return {
          status: 401,
          payload: {
            error: 'password-proof-failed',
            reason:
              'The account password you entered does not match the existing password account. Nothing was changed or deleted.',
          },
        };
      }
      await store.markVerifiedKeepData(account.id);
      await audit('account-linked-password-proof', account.id, method, req, summary);
      return { ok: true, linked: true };
    }
    if (body.confirmPurge === 'purge-unverified-account') {
      const quarantined = await store.quarantineAccount(account.id);
      await audit('account-claimed-quarantine', account.id, method, req, quarantined);
      return { ok: true, quarantined };
    }
    await audit('claim-link-required', account.id, method, req, summary);
    return {
      status: 409,
      payload: {
        error: 'link-required',
        reason:
          'An unverified email/password account already exists for this email' +
          (hasSyncData ? ' with synced data' : '') +
          '. Nothing was changed or deleted. To keep that account and its data, enter its account password and retry (password proof links this sign-in), ' +
          'or sign in with the password first and link from there. If you did not create that account, use the explicit claim option: its data is quarantined for 30 days, not deleted.',
        hasSyncData,
        accountCreatedAt: account.createdAt,
        accountLastLoginAt: account.lastLoginAt,
      },
    };
  }
  // No password on the unverified account: no owner credential to prove,
  // but any planted data still quarantines rather than becoming trusted.
  if (hasSyncData) {
    const quarantined = await store.quarantineAccount(account.id);
    await audit('account-claimed-quarantine', account.id, method, req, quarantined);
    return { ok: true, quarantined };
  }
  await store.markVerifiedKeepData(account.id);
  return { ok: true };
}

// Google code exchange + ID-token verification, shared by sign-in and
// authenticated linking. Returns { claims } or { status, payload }.
async function exchangeGoogleCode(body) {
  if (!GOOGLE_CLIENT_ID)
    return {
      status: 501,
      payload: { error: 'google-not-configured', reason: 'GOOGLE_CLIENT_ID not set on this server' },
    };
  const { code, codeVerifier, redirectUri, clientId } = body;
  if (
    typeof code !== 'string' ||
    !code ||
    code.length > 2048 ||
    typeof codeVerifier !== 'string' ||
    codeVerifier.length < 43 ||
    codeVerifier.length > 128 ||
    typeof redirectUri !== 'string' ||
    redirectUri.length > 512
  )
    return { status: 400, payload: { error: 'code, codeVerifier, redirectUri required' } };
  let redirectOk = false;
  try {
    const r = new URL(redirectUri);
    redirectOk = r.protocol === 'https:' && r.hostname.endsWith('.chromiumapp.org') && !r.username && !r.password;
  } catch {
    redirectOk = false;
  }
  if (!redirectOk && !testEndpoints)
    return { status: 400, payload: { error: 'redirectUri must be the extension chromiumapp.org redirect' } };
  if (clientId !== undefined && clientId !== GOOGLE_CLIENT_ID)
    return { status: 400, payload: { error: 'clientId does not match server GOOGLE_CLIENT_ID' } };
  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      code,
      code_verifier: codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    }),
  });
  const tokenText = await tokenRes.text().catch(() => '');
  if (tokenText.length > 65_536) return { status: 502, payload: { error: 'Google token response too large' } };
  let tokenJson = {};
  try {
    tokenJson = JSON.parse(tokenText);
  } catch {
    tokenJson = {};
  }
  if (!tokenRes.ok || !tokenJson.id_token)
    return { status: 401, payload: { error: `Google code exchange failed (${tokenRes.status})` } };
  let claims;
  try {
    claims = await verifyGoogleIdToken(tokenJson.id_token, GOOGLE_CLIENT_ID);
  } catch (e) {
    return { status: 401, payload: { error: `Google ID token rejected: ${e.message}` } };
  }
  if (claims.email_verified !== true && claims.email_verified !== 'true')
    return { status: 401, payload: { error: 'Google email is not verified' } };
  return { claims };
}

// Test-only store handle: null unless ALLOW_TEST_ENDPOINTS=1 (never in production).
export const __testStore = testEndpoints ? store : null;
export const server = createServer(async (req, res) => {
  res.requestId = randomBytes(8).toString('hex');
  const startedAt = Date.now();
  res.on('finish', () => {
    // Structured access log: no bodies, no tokens, no emails.
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        id: res.requestId,
        method: req.method,
        path: String(req.url).split('?')[0],
        status: res.statusCode,
        ms: Date.now() - startedAt,
      }),
    );
  });
  try {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return json(res, 400, { error: 'bad request target' });
    }
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) return json(res, 413, { error: 'too large' });
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY) return json(res, 413, { error: 'too large' });
    }
    if (raw && !String(req.headers['content-type'] ?? '').includes('application/json'))
      return json(res, 415, { error: 'application/json required' });
    let body = {};
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        return json(res, 400, { error: 'invalid JSON' });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return json(res, 400, { error: 'JSON object required' });
    }

    if (req.method === 'GET' && url.pathname === '/health')
      return json(res, 200, {
        ok: true,
        storage: pg ? 'postgres' : 'file-dev-fallback',
        registrationMode: REGISTRATION_MODE,
        blobs: 'ciphertext-envelopes',
        accountMetadata: 'email/session/audit stored server-side',
      });
    if (req.method === 'GET' && url.pathname === '/ready') {
      // Readiness != liveness: DB must answer before traffic is routed.
      if (pg) await pg.query('SELECT 1');
      return json(res, 200, { ready: true });
    }

    if (req.method === 'GET' && url.pathname === '/v1/auth/methods')
      return json(res, 200, {
        emailPassword: true,
        registrationMode: REGISTRATION_MODE,
        verifiedOwnershipRequiredForUploads: true,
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
        if (!registrationAllowed(email, body.inviteCode))
          return json(res, 403, {
            error: 'registration-restricted',
            reason: `Registration is ${REGISTRATION_MODE} on this server; an invite or allowlisted email is required.`,
          });
        if (await store.accountByEmail(email)) return json(res, 409, { error: 'account exists' });
        accountId = await store.createAccount({ email, passwordHash: hashPassword(password) });
        await audit('register', accountId, 'password', req);
      } else {
        const a = await store.accountByEmail(email);
        const ok = checkPassword(password, a?.passwordHash ?? DUMMY_HASH);
        if (a && ok && a.status === 'disabled') {
          await audit('login-disabled', a.id, 'password', req);
          return json(res, 403, {
            error: 'account-disabled',
            reason: 'This account is disabled. Contact the server operator.',
          });
        }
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
      const retryG = rateLimited(`/v1/auth/google:${ipHashOf(req)}`, 20);
      if (retryG) return tooMany(res, retryG);
      const exchanged = await exchangeGoogleCode(body);
      if (!exchanged.claims) return json(res, exchanged.status, exchanged.payload);
      const claims = exchanged.claims;
      const email = normalizeEmail(claims.email);
      let account = await store.accountByGoogleSub(claims.sub);
      let claim = { ok: true };
      if (!account) {
        const byEmail = await store.accountByEmail(email);
        if (byEmail) {
          if (byEmail.googleSub && byEmail.googleSub !== claims.sub)
            return json(res, 409, { error: 'this email is linked to a different Google account' });
          claim = await resolveVerifiedClaim(byEmail, body, 'google', req);
          if (!claim.ok) return json(res, claim.status, claim.payload);
          await store.linkGoogle(byEmail.id, claims.sub, email);
          account = byEmail;
        } else {
          if (!registrationAllowed(email, body.inviteCode))
            return json(res, 403, {
              error: 'registration-restricted',
              reason: `Registration is ${REGISTRATION_MODE} on this server.`,
            });
          const id = await store.createAccount({ email, googleSub: claims.sub, emailVerified: true });
          await store.linkGoogle(id, claims.sub, email);
          account = { id };
        }
      }
      const googleAccount = account.email ? account : await store.accountById(account.id);
      if (googleAccount?.status === 'disabled')
        return json(res, 403, {
          error: 'account-disabled',
          reason: 'This account is disabled. Contact the server operator.',
        });
      await audit('login', account.id, 'google', req);
      return json(res, 200, {
        ...(await issueSession(account.id, body.deviceLabel, 'google', req)),
        email,
        ...(claim.quarantined ? { quarantined: claim.quarantined } : {}),
        ...(claim.linked ? { linked: true } : {}),
      });
    }

    // Magic link: disabled honestly until SMTP is configured.
    if (
      req.method === 'POST' &&
      (url.pathname === '/v1/auth/magic-link' || url.pathname === '/v1/auth/forgot-password')
    ) {
      if (!magicConfigured)
        return json(res, 501, {
          error: 'magic-link-not-configured',
          reason: 'SMTP not configured on this server (SMTP_HOST unset); magic link disabled, nothing sent',
        });
      const email = normalizeEmail(body.email);
      const retryM = rateLimited(`/v1/auth/magic-link:${ipHashOf(req)}:${email}`, 5);
      if (retryM) return tooMany(res, retryM);
      if (!validEmail(email)) return json(res, 400, { error: 'email required' });
      const token = randomBytes(32).toString('base64url');
      await store.putMagic(tokenHash(token), email, Date.now() + 15 * 60_000);
      await sendMagicEmail(email, token);
      const out = { sent: true, expiresInMinutes: 15 };
      if (debugMagicToken) out.debugToken = token;
      return json(res, 200, out);
    }
    if (req.method === 'POST' && url.pathname === '/v1/auth/magic-link/consume') {
      const retryC = rateLimited(`/v1/auth/magic-link/consume:${ipHashOf(req)}`, 20);
      if (retryC) return tooMany(res, retryC);
      const magicToken = typeof body.token === 'string' ? body.token.trim() : '';
      if (magicToken.length < 16 || magicToken.length > 256)
        return json(res, 401, { error: 'magic link invalid, expired or already used' });
      // Peek first: a link-required 409 must not burn the single-use code,
      // so the user can retry the same code with password proof.
      const email = await store.peekMagic(tokenHash(magicToken));
      if (!email) return json(res, 401, { error: 'magic link invalid, expired or already used' });
      const normalized = normalizeEmail(email);
      const account = await store.accountByEmail(normalized);
      if (account?.status === 'disabled')
        return json(res, 403, {
          error: 'account-disabled',
          reason: 'This account is disabled. Contact the server operator.',
        });
      const claim = await resolveVerifiedClaim(account, body, 'magic-link', req);
      if (!claim.ok) return json(res, claim.status, claim.payload);
      const consumed = await store.consumeMagic(tokenHash(magicToken));
      if (!consumed) return json(res, 401, { error: 'magic link invalid, expired or already used' });
      if (!account && !registrationAllowed(normalized, body.inviteCode))
        return json(res, 403, {
          error: 'registration-restricted',
          reason: `Registration is ${REGISTRATION_MODE} on this server.`,
        });
      const accountId = account?.id ?? (await store.createAccount({ email: normalized, emailVerified: true }));
      await audit('login', accountId, 'magic-link', req);
      return json(res, 200, {
        ...(await issueSession(accountId, body.deviceLabel, 'magic-link', req)),
        email: normalized,
        ...(claim.quarantined ? { quarantined: claim.quarantined } : {}),
        ...(claim.linked ? { linked: true } : {}),
      });
    }

    const session = await auth(req);
    if (!session) return json(res, 401, { error: 'unauthorized' });
    const { accountId } = session;

    // Authenticated Google linking: signed in (e.g. with the account
    // password), link Google to THIS account. Data/password untouched.
    if (req.method === 'POST' && url.pathname === '/v1/auth/link-google') {
      const retryL = rateLimited(`/v1/auth/link-google:${ipHashOf(req)}:${accountId}`, 20);
      if (retryL) return tooMany(res, retryL);
      const exchanged = await exchangeGoogleCode(body);
      if (!exchanged.claims) return json(res, exchanged.status, exchanged.payload);
      const claims = exchanged.claims;
      const me = await store.accountById(accountId);
      if (!me) return json(res, 401, { error: 'unauthorized' });
      if (normalizeEmail(claims.email) !== normalizeEmail(me.email))
        return json(res, 409, { error: 'Google email does not match this account email; nothing linked' });
      const other = await store.accountByGoogleSub(claims.sub);
      if (other && other.id !== accountId)
        return json(res, 409, { error: 'this Google account is linked to a different account' });
      await store.linkGoogle(accountId, claims.sub, me.email);
      await audit('account-linked-authenticated', accountId, 'google', req);
      return json(res, 200, { ok: true, linked: true, email: me.email });
    }

    // Quarantined pre-claim data: status + restore with the OLD password.
    if (req.method === 'GET' && url.pathname === '/v1/account/quarantine') {
      const q = await store.getQuarantine(accountId);
      return json(
        res,
        200,
        q
          ? {
              quarantined: true,
              blobs: q.blobs.length,
              recovery: !!q.recovery,
              quarantinedAt: q.quarantinedAt,
              expiresAt: q.expiresAt,
            }
          : { quarantined: false },
      );
    }
    if (req.method === 'POST' && url.pathname === '/v1/account/quarantine/restore') {
      const retryQ = rateLimited(`/v1/account/quarantine/restore:${ipHashOf(req)}:${accountId}`, 10);
      if (retryQ) return tooMany(res, retryQ);
      const q = await store.getQuarantine(accountId);
      if (!q) return json(res, 404, { error: 'no quarantined data for this account' });
      if (!q.passwordHash || typeof body.password !== 'string' || !checkPassword(body.password, q.passwordHash))
        return json(res, 401, {
          error: 'the old account password is required to restore quarantined data; nothing restored',
        });
      const result = await store.restoreQuarantine(accountId);
      if (result.conflicts.length)
        return json(res, 409, {
          error: 'quarantine-restore-conflict',
          reason: `Current data already exists for: ${result.conflicts.join(', ')}. Delete those categories first, then restore. Nothing was overwritten.`,
          conflicts: result.conflicts,
        });
      await audit('quarantine-restored', accountId, null, req, result);
      return json(res, 200, { ok: true, restored: result.restored });
    }

    // Sessions / devices.
    if (req.method === 'GET' && url.pathname === '/v1/sessions') {
      const list = await store.listSessions(accountId);
      return json(res, 200, {
        sessions: list.slice(0, 100).map(s => ({
          id: s.id,
          deviceLabel: s.deviceLabel,
          createdAt: s.createdAt,
          lastSeenAt: s.lastSeenAt,
          expiresAt: s.expiresAt,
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

    // Verified-ownership gate (.25 F): a NEW durable upload requires a
    // verified email (Google / magic link / linked). Existing data is
    // grandfathered (proof/quarantine paths retained): an unverified
    // account that already has blobs may keep updating them, but cannot
    // start storing new categories. Local use is never gated.
    const uploadGate = async hasExisting => {
      if (hasExisting) return null;
      const me = await store.accountById(accountId);
      if (me?.emailVerified) return null;
      return {
        error: 'email-not-verified',
        reason:
          'Verify your email (Google sign-in or email code) before uploading synced data. Your local data is unaffected.',
      };
    };
    if (req.method === 'POST' && url.pathname === '/v1/account/password') {
      const retryP = rateLimited(`/v1/account/password:${ipHashOf(req)}:${accountId}`, 10);
      if (retryP) return tooMany(res, retryP);
      if (typeof body.newPassword !== 'string' || body.newPassword.length < 10 || body.newPassword.length > 256)
        return json(res, 400, { error: 'newPassword (10+ chars) required' });
      await store.setPassword(accountId, hashPassword(body.newPassword));
      const revoked = await store.revokeOtherSessions(accountId, session.tokenHash);
      await audit('password-changed', accountId, null, req, { revoked });
      return json(res, 200, { ok: true, revokedOtherSessions: revoked });
    }
    if (req.method === 'GET' && url.pathname === '/v1/account') {
      const me = await store.accountById(accountId);
      const q = await store.getQuarantine(accountId);
      return json(res, 200, {
        email: me?.email,
        principalId: accountId,
        emailVerified: !!me?.emailVerified,
        quarantine: q
          ? {
              quarantined: true,
              blobs: q.blobs.length,
              recovery: !!q.recovery,
              quarantinedAt: q.quarantinedAt,
              expiresAt: q.expiresAt,
            }
          : { quarantined: false },
      });
    }

    // Recovery wrap: opaque envelope only, server cannot unwrap it.
    if (url.pathname === '/v1/recovery-wrap') {
      if (req.method === 'PUT') {
        if (!validRecoveryWrap(body)) return json(res, 400, { error: 'invalid recovery wrap envelope' });
        const gate = await uploadGate(!!(await store.getRecovery(accountId)));
        if (gate) return json(res, 403, gate);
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
        // .28 C: grandfathering is same-category only — a legacy blob in
        // one category never authorizes a first upload in a new category.
        const gate = await uploadGate(!!existing);
        if (gate) return json(res, 403, gate);
        const ifMatch = Number(req.headers['if-match'] ?? NaN);
        if (existing && body.version <= existing.version)
          return json(res, 409, { error: 'version conflict', currentVersion: existing.version });
        // Version poisoning: one push advances one version; a jump of
        // more than 100k (e.g. a tombstone at 2^31-1 from a stolen
        // session) would pin every device's cursor forever.
        if (body.version > (existing?.version ?? 0) + 100_000)
          return json(res, 400, { error: 'version too far ahead', currentVersion: existing?.version ?? 0 });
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
    console.error(JSON.stringify({ t: new Date().toISOString(), id: res.requestId, error: String(e?.message || e) }));
    if (!res.headersSent) return json(res, 500, { error: 'internal error' });
    res.end();
  }
});

server.headersTimeout = 10_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.maxRequestsPerSocket = 100;

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, () => console.log(`lumatrail-sync on :${PORT}`));
  store.cleanup().catch(() => undefined);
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
