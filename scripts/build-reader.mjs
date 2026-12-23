// Builds the standalone LumaTrail Reader into dist-reader/ from reader/ and validates it:
// exact minimal permissions, no host permissions, no network APIs, icons present.
import { cp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const src = join(root, 'reader');
const out = join(root, 'dist-reader');
await rm(out, { recursive: true, force: true });
await cp(src, out, { recursive: true });

const manifest = JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8'));
const want = ['activeTab', 'scripting', 'sidePanel', 'storage'];
const got = [...(manifest.permissions ?? [])].sort();
if (JSON.stringify(got) !== JSON.stringify([...want].sort()))
  throw new Error(`reader permissions must be exactly ${want}, got ${got}`);
if (manifest.host_permissions?.length) throw new Error('reader must have no host_permissions');
if (manifest.manifest_version !== 3) throw new Error('reader must be MV3');

async function walk(dir) {
  const files = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) files.push(...(await walk(p)));
    else files.push(p);
  }
  return files;
}
for (const file of await walk(out)) {
  if (!/\.(js|html)$/.test(file)) continue;
  const text = await readFile(file, 'utf8');
  if (/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon/.test(text))
    throw new Error(`network API found in reader file ${file}`);
  if (/https?:\/\//.test(text.replace(/https?:\/\/www\.w3\.org[^\s"']*/g, '')))
    throw new Error(`remote URL found in reader file ${file}`);
}
for (const icon of Object.values(manifest.icons ?? {})) await stat(join(out, icon));
console.log('reader build OK: dist-reader, permissions', got.join(','));
