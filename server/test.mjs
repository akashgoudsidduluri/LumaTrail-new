// Synthetic sync-server test: register, push ciphertext, conflict,
// tombstone, auth. No real account/data.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.SYNC_DATA_FILE = join(mkdtempSync(join(tmpdir(), 'lt-sync-')), 'data.json');
process.env.PORT = '0';
const { server } = await import('./server.mjs');
await new Promise(r => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
let pass = 0, fail = 0;
const check = (name, ok) => { console.log(ok ? 'PASS' : 'FAIL', name); ok ? pass++ : fail++; };
const call = async (method, path, body, token, headers = {}) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};
const health = await call('GET', '/health');
check('health ciphertextOnly', health.json.ciphertextOnly === true);
const reg = await call('POST', '/v1/register', { email: 'synthetic@example.com', password: 'synthetic-password' });
check('register', reg.status === 200 && !!reg.json.token);
const token = reg.json.token;
check('unauth refused', (await call('GET', '/v1/blobs')).status === 401);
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
server.close();
console.log(`sync server: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
