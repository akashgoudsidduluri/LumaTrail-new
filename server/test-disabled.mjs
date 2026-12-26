// Synthetic: with no GOOGLE_CLIENT_ID and no SMTP, Google + magic link
// are honestly disabled (501 with reason), never fake-sent.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const port = 18793;
const env = {
  ...process.env,
  PORT: String(port),
  SYNC_DATA_FILE: join(mkdtempSync(join(tmpdir(), 'lt-sync-')), 'data.json'),
};
delete env.GOOGLE_CLIENT_ID;
delete env.SMTP_HOST;
delete env.DATABASE_URL;
const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { env });
let pass = 0,
  fail = 0;
const check = (name, ok) => {
  console.log(ok ? 'PASS' : 'FAIL', name);
  ok ? pass++ : fail++;
};
try {
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + '/health')).ok) break;
    } catch {
      /* retry */
    }
    await new Promise(r => setTimeout(r, 100));
  }
  const methods = await (await fetch(base + '/v1/auth/methods')).json();
  check('methods google disabled', methods.google?.configured === false);
  check(
    'methods magic disabled with reason',
    methods.magicLink?.configured === false && /SMTP/.test(methods.magicLink?.reason ?? ''),
  );
  const g = await fetch(base + '/v1/auth/google', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  check('google endpoint 501', g.status === 501);
  const m = await fetch(base + '/v1/auth/magic-link', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'synthetic@example.com' }),
  });
  const mj = await m.json();
  check('magic endpoint 501 nothing sent', m.status === 501 && /nothing sent/.test(mj.reason ?? ''));
} finally {
  child.kill();
}
console.log(`auth disabled: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
