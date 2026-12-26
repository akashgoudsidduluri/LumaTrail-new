// Postgres deploy test for the sync server. Requires a real Postgres:
//   DATABASE_URL=postgres://user:pass@host:5432/db node server/test-postgres.mjs
// with the `pg` package installed next to the server (operator dependency,
// not bundled). Without DATABASE_URL/pg it prints a labelled SKIP and
// exits 0 — it never fakes a pass. Use a throwaway database: it creates
// two synthetic accounts and deletes them again.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

let pass = 0,
  fail = 0;
const check = (name, ok) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  ok ? pass++ : fail++;
};

// Required-job mode (.25 G): REQUIRE_POSTGRES=1 makes missing
// prerequisites a failure, never a silent skip.
const required = process.env.REQUIRE_POSTGRES === '1';
if (!process.env.DATABASE_URL) {
  console.log(`${required ? 'FAIL' : 'SKIP'} test-postgres: DATABASE_URL not set (no Postgres to test against)`);
  process.exit(required ? 1 : 0);
}
let Pool;
try {
  ({ Pool } = (await import('pg')).default);
} catch {
  console.log(`${required ? 'FAIL' : 'SKIP'} test-postgres: \`pg\` package not installed`);
  process.exit(required ? 1 : 0);
}
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
const version = (await pool.query('SHOW server_version')).rows[0].server_version;
console.log(`postgres server_version: ${version}`);

// Boot the real server against this database; it applies migrations.
const PORT = 18793;
const server = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', d => (serverLog += d));
server.stderr.on('data', d => (serverLog += d));
const base = `http://127.0.0.1:${PORT}`;
async function req(method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
try {
  let health;
  for (let i = 0; i < 50; i++) {
    try {
      health = await req('GET', '/health');
      if (health.status === 200) break;
    } catch {
      /* not up yet */
    }
    await new Promise(r => setTimeout(r, 200));
  }
  check(
    'server boots on Postgres, health storage=postgres',
    health?.status === 200 && health.body.storage === 'postgres',
  );
  const ready = await req('GET', '/ready');
  check('ready endpoint ok against Postgres', ready.status === 200);

  const mig = await pool.query('SELECT name FROM schema_migrations ORDER BY name');
  check(
    'migrations 001-005 recorded',
    JSON.stringify(mig.rows.map(r => r.name)) ===
      JSON.stringify(['001_init.sql', '002_auth.sql', '003_hardening.sql', '004_production.sql', '005_quarantine.sql']),
  );

  // Idempotency: re-running every migration file must be a no-op success.
  let idempotent = true;
  for (const f of ['001_init.sql', '002_auth.sql', '003_hardening.sql', '004_production.sql', '005_quarantine.sql']) {
    try {
      await pool.query(readFileSync(new URL(`./migrations/${f}`, import.meta.url), 'utf8'));
    } catch (e) {
      idempotent = false;
      console.log(`  re-run ${f} failed: ${e.message}`);
    }
  }
  check('migrations 001-005 idempotent on re-run', idempotent);

  const tables = (
    await pool.query(`SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname='public' ORDER BY tablename`)
  ).rows;
  const names = tables.map(t => t.tablename);
  check(
    'all 9 tables present (incl. account_quarantine)',
    [
      'account_quarantine',
      'accounts',
      'audit_events',
      'blobs',
      'identities',
      'magic_links',
      'recovery_wraps',
      'schema_migrations',
      'sessions',
    ].every(t => names.includes(t)),
  );
  check(
    'RLS enabled on every user-data table',
    tables.filter(t => t.tablename !== 'schema_migrations').every(t => t.rowsecurity),
  );

  // Constraint enforcement at the database level.
  const suffix = Date.now().toString(36);
  const emailA = `pgtest-a-${suffix}@example.com`;
  const emailB = `pgtest-b-${suffix}@example.com`;
  const regA = await req('POST', '/v1/register', {
    body: { email: emailA, password: 'synthetic-pass-a1', deviceLabel: 'pg-test' },
  });
  const regB = await req('POST', '/v1/register', {
    body: { email: emailB, password: 'synthetic-pass-b1', deviceLabel: 'pg-test' },
  });
  check(
    'register A+B on Postgres',
    regA.status === 200 && regB.status === 200 && !!regA.body.token && !!regB.body.token,
  );
  const idA = (await pool.query('SELECT id FROM accounts WHERE email=$1', [emailA])).rows[0].id;

  // Valid envelopes (.24): salt 16B, iv 12B, ciphertext >=17B, updatedAt.
  const b64 = n => Buffer.alloc(n, 7).toString('base64');
  const env = (version, ct = b64(32)) => ({
    kind: 'lumatrail-sync',
    v: 1,
    category: 'memory',
    version,
    updatedAt: Date.now(),
    deviceId: 'pg-test-device',
    ciphertext: ct,
    salt: b64(16),
    iv: b64(12),
  });
  const denied = await req('PUT', '/v1/blobs/memory', { token: regA.body.token, body: env(1) });
  check('unverified user denied', denied.status === 403 && denied.body.error === 'email-not-verified');
  // Disposable local SQL fixture only, before exercising post-verification blob contracts.
  await pool.query('UPDATE accounts SET email_verified=true WHERE email=$1 OR email=$2', [emailA, emailB]);
  const put1 = await req('PUT', '/v1/blobs/memory', { token: regA.body.token, body: env(1) });
  check('A put blob v1', put1.status === 200);
  const getB = await req('GET', '/v1/blobs/memory', { token: regB.body.token });
  check('tenancy: B cannot read A blob (404, own namespace empty)', getB.status === 404);
  const listB = await req('GET', '/v1/blobs', { token: regB.body.token });
  check('tenancy: B blob list empty', listB.status === 200 && listB.body.blobs.length === 0);
  const stale = await req('PUT', '/v1/blobs/memory', { token: regA.body.token, body: env(1, b64(24)) });
  check('conflict: stale v1 rewrite 409 with currentVersion', stale.status === 409 && stale.body.currentVersion === 1);
  const put2 = await req('PUT', '/v1/blobs/memory', { token: regA.body.token, body: env(2, b64(40)) });
  const getA = await req('GET', '/v1/blobs/memory', { token: regA.body.token });
  check(
    'A put v2 and reads back v2 ciphertext',
    put2.status === 200 && getA.body.version === 2 && getA.body.ciphertext === b64(40),
  );
  const putB = await req('PUT', '/v1/blobs/memory', { token: regB.body.token, body: env(1, b64(20)) });
  check('tenancy: B own v1 in same category independent', putB.status === 200);
  const rows = await pool.query('SELECT account_id, version FROM blobs WHERE category=$1 ORDER BY version', ['memory']);
  check(
    'SQL: two tenant rows, versions 1(B)+2(A)',
    rows.rows.length === 2 && Number(rows.rows[0].version) === 1 && Number(rows.rows[1].version) === 2,
  );

  // Direct-SQL constraint probes (bypass app validation on purpose).
  const rejects = async (sql, params) => {
    try {
      await pool.query(sql, params);
      return false;
    } catch {
      return true;
    }
  };
  check(
    'DB rejects blob version 0',
    await rejects(
      `INSERT INTO blobs(account_id,category,version,device_id,envelope) VALUES($1,'settings',0,'d','{}')`,
      [idA],
    ),
  );
  check(
    'DB rejects unknown category',
    await rejects(`INSERT INTO blobs(account_id,category,version,device_id,envelope) VALUES($1,'secrets',1,'d','{}')`, [
      idA,
    ]),
  );
  check(
    'DB rejects oversized envelope >2MiB',
    await rejects(`INSERT INTO blobs(account_id,category,version,device_id,envelope) VALUES($1,'history',1,'d',$2)`, [
      idA,
      JSON.stringify({ pad: 'x'.repeat(2_200_000) }),
    ]),
  );
  check(
    'DB rejects duplicate lower(email)',
    await rejects('INSERT INTO accounts(email) VALUES($1)', [emailA.toUpperCase()]),
  );
  check(
    'DB rejects orphan session FK',
    await rejects(`INSERT INTO sessions(token_hash,account_id,expires_at) VALUES('x', gen_random_uuid(), now())`, []),
  );

  const sessions = await req('GET', '/v1/sessions', { token: regA.body.token });
  check(
    'sessions list shows current device',
    sessions.status === 200 && sessions.body.sessions.length === 1 && sessions.body.sessions[0].current === true,
  );
  const audit = await pool.query('SELECT count(*)::int AS n FROM audit_events WHERE account_id=$1', [idA]);
  check('audit events recorded for A', audit.rows[0].n >= 1);

  // Disabled account (.24): sign-in and existing sessions refused.
  await pool.query("UPDATE accounts SET status='disabled' WHERE id=$1", [idA]);
  const disabledLogin = await req('POST', '/v1/login', { body: { email: emailA, password: 'synthetic-pass-a1' } });
  check('disabled account login 403', disabledLogin.status === 403);
  const disabledSession = await req('GET', '/v1/blobs', { token: regA.body.token });
  check('disabled account existing session 401', disabledSession.status === 401);
  await pool.query("UPDATE accounts SET status='active' WHERE id=$1", [idA]);

  // Account deletion cascades in SQL.
  const del = await req('DELETE', '/v1/account', { token: regA.body.token, body: { confirm: 'delete-my-account' } });
  const left = await pool.query(
    `SELECT (SELECT count(*) FROM accounts WHERE id=$1) AS a,
            (SELECT count(*) FROM blobs WHERE account_id=$1) AS b,
            (SELECT count(*) FROM sessions WHERE account_id=$1) AS s`,
    [idA],
  );
  check(
    'delete A cascades account+blobs+sessions',
    del.status === 200 && Number(left.rows[0].a) === 0 && Number(left.rows[0].b) === 0 && Number(left.rows[0].s) === 0,
  );
  const delB = await req('DELETE', '/v1/account', { token: regB.body.token, body: { confirm: 'delete-my-account' } });
  check('delete B cleanup', delB.status === 200);
} finally {
  server.kill('SIGTERM');
  await pool.end().catch(() => undefined);
}
console.log(`test-postgres: ${pass} passed, ${fail} failed`);
if (fail) console.log(serverLog.slice(-2000));
process.exit(fail ? 1 : 0);
