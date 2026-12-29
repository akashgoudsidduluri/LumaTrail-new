// Packages release artifacts into release/ (.31 P1-04: this is the
// ONLY way to make a shippable/packet zip — a raw `wxt zip` of dist/
// keeps the developer test panel and drops the licence/notices, and
// must never be renamed into a packet):
//   lumatrail-agent.zip  (production dist/, test panel stripped, manifest at root)
//   lumatrail-reader.zip (dist-reader/, manifest at root)
//   lumatrail-source.zip (tracked+unignored source incl. lockfile and generated
//                         icons; no node_modules/.git/dist)
//   SHA256SUMS           (hashes of the three zips above, same names)
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const release = join(root, 'release');
const stage = join(release, '.stage');
const NOTICES = ['LICENSE', 'NOTICE', 'CHANGES.md', 'THIRD-PARTY-NOTICES.md', 'sbom.json'];
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
// Fail closed before staging: both builds must exist at this version.
for (const dir of ['dist', 'dist-reader']) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(root, dir, 'manifest.json'), 'utf8'));
  } catch {
    throw new Error(`${dir}/manifest.json missing — build first (pnpm build && pnpm build:reader, or pnpm zip)`);
  }
  if (manifest.version !== pkg.version)
    throw new Error(`${dir} manifest version ${manifest.version} != package ${pkg.version} — rebuild before packaging`);
}
for (const f of NOTICES) await stat(join(root, f)); // throws if a notice is missing
// Remove stale raw-dist zips so they cannot be mistaken for the packet.
try {
  for (const f of await readdir(join(root, 'dist-zip'))) {
    if (f.endsWith('.zip')) {
      await rm(join(root, 'dist-zip', f), { force: true });
      console.log(`removed stale raw dist zip dist-zip/${f} (not shippable; packet zips live in release/)`);
    }
  }
} catch {
  /* no dist-zip: fine */
}
await mkdir(release, { recursive: true });
await rm(stage, { recursive: true, force: true });
await mkdir(stage, { recursive: true });

async function walk(dir, base = dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p, base)));
    else out.push(p.slice(base.length + 1));
  }
  return out;
}

function zipDir(dir, zipPath) {
  execFileSync('python3', [
    '-c',
    [
      'import zipfile, os, sys',
      'src, dst = sys.argv[1], sys.argv[2]',
      "with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as z:",
      '    for base, dirs, files in os.walk(src):',
      '        dirs.sort()',
      '        for f in sorted(files):',
      '            p = os.path.join(base, f)',
      '            info = zipfile.ZipInfo(os.path.relpath(p, src), date_time=(2026,12,26,0,0,0)); info.external_attr = 0o644 << 16; info.compress_type = zipfile.ZIP_DEFLATED; z.writestr(info, open(p,\"rb\").read())',
    ].join('\n'),
    dir,
    zipPath,
  ]);
}

async function assertStaged(dir, label) {
  const files = await walk(dir);
  if (files.some(f => /testpanel/i.test(f))) throw new Error(`${label}: test panel still staged — refusing to zip`);
  if (files.some(f => f.endsWith('.map'))) throw new Error(`${label}: source map staged — refusing to zip`);
  for (const f of NOTICES) if (!files.includes(f)) throw new Error(`${label}: ${f} missing — refusing to zip`);
  if (!files.includes('manifest.json')) throw new Error(`${label}: manifest.json not at root — refusing to zip`);
}

// Agent: production dist minus developer test panel, plus licence/notices.
const agentStage = join(stage, 'agent');
await cp(join(root, 'dist'), agentStage, { recursive: true });
await rm(join(agentStage, 'testpanel.html'), { force: true });
for (const f of await walk(agentStage)) {
  if (/^(chunks|assets)\/testpanel-/.test(f) || f.endsWith('.map')) await rm(join(agentStage, f), { force: true });
}
for (const f of NOTICES) await cp(join(root, f), join(agentStage, f));
await assertStaged(agentStage, 'agent');
zipDir(agentStage, join(release, 'lumatrail-agent.zip'));

// Reader.
const readerStage = join(stage, 'reader');
await cp(join(root, 'dist-reader'), readerStage, { recursive: true });
for (const f of NOTICES) await cp(join(root, f), join(readerStage, f));
await assertStaged(readerStage, 'reader');
zipDir(readerStage, join(release, 'lumatrail-reader.zip'));

// Source: git selection (tracked + unignored untracked) + generated icons.
const listed = execFileSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  encoding: 'utf8',
})
  .split('\0')
  .filter(Boolean);
const icons = [
  'public/icon-16.png',
  'public/icon-32.png',
  'public/icon-48.png',
  'public/icon-128.png',
  'public/brand/wave.png',
  'public/brand/panel-wave.png',
  'reader/icons/icon16.png',
  'reader/icons/icon32.png',
  'reader/icons/icon48.png',
  'reader/icons/icon128.png',
];
const sourceStage = join(stage, 'source');
for (const rel of [...new Set([...listed, ...icons])]) {
  const from = join(root, rel);
  try {
    if (!(await stat(from)).isFile()) continue;
  } catch {
    continue;
  }
  const to = join(sourceStage, rel);
  await mkdir(dirname(to), { recursive: true });
  await cp(from, to);
}
zipDir(sourceStage, join(release, 'lumatrail-source.zip'));

await rm(stage, { recursive: true, force: true });
const sums = [];
for (const f of ['lumatrail-agent.zip', 'lumatrail-reader.zip', 'lumatrail-source.zip']) {
  const bytes = await readFile(join(release, f));
  const hash = createHash('sha256').update(bytes).digest('hex');
  sums.push(`${hash}  ${f}`);
  console.log(f, `${(bytes.length / 1024).toFixed(0)} KiB`, hash);
}
await writeFile(join(release, 'SHA256SUMS'), sums.join('\n') + '\n');
console.log('SHA256SUMS written; verify the exact bytes with: node scripts/verify-release.mjs');
