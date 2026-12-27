// Verifies release artifacts: manifests, permissions, no source maps / analytics / bundled keys.
import { readFile, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
async function walk(dir) {
  const files = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) files.push(...(await walk(p)));
    else files.push(p);
  }
  return files;
}
function check(cond, msg) {
  if (!cond) throw new Error(msg);
  console.log('ok -', msg);
}

const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const agent = JSON.parse(await readFile(join(root, 'dist/manifest.json'), 'utf8'));
check(agent.manifest_version === 3, 'agent manifest MV3');
check(agent.version === pkg.version, `agent manifest version bumped (${agent.version})`);
check(JSON.stringify(agent.name).includes('MSG') || agent.name.includes('LumaTrail'), 'agent name branded/localized');
console.log('agent permissions:', (agent.permissions ?? []).join(','));
console.log('agent optional:', (agent.optional_permissions ?? []).join(','));
console.log('agent host_permissions:', (agent.host_permissions ?? []).join(','));

const reader = JSON.parse(await readFile(join(root, 'dist-reader/manifest.json'), 'utf8'));
check(
  JSON.stringify([...reader.permissions].sort()) === JSON.stringify(['activeTab', 'scripting', 'sidePanel', 'storage']),
  'reader permissions exactly minimal',
);
check(!reader.host_permissions?.length, 'reader no host_permissions');
check(reader.version === pkg.version, `reader manifest version bumped (${reader.version})`);

for (const dir of ['dist', 'dist-reader']) {
  const files = await walk(join(root, dir));
  check(!files.some(f => f.endsWith('.map')), `${dir}: no source maps (${files.length} files)`);
  for (const f of files) {
    if (!/\.(js|html|json)$/.test(f)) continue;
    const text = await readFile(f, 'utf8');
    check(
      !/posthog|VITE_POSTHOG|phc_[A-Za-z0-9]/.test(text),
      `${dir}: no analytics endpoint/key in ${f.split('/').pop()}`,
    );
    check(!/sk-[A-Za-z0-9]{20,}/.test(text), `${dir}: no bundled API key pattern in ${f.split('/').pop()}`);
  }
}
for (const zip of ['release/lumatrail-agent.zip', 'release/lumatrail-reader.zip', 'release/lumatrail-source.zip']) {
  try {
    const list = execFileSync(
      'python3',
      ['-c', `import zipfile,sys; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))`, join(root, zip)],
      { encoding: 'utf8' },
    )
      .trim()
      .split('\n');
    if (!zip.includes('source'))
      check(list.includes('manifest.json'), `${zip}: manifest.json at root (${list.length} entries)`);
    else
      check(
        list.includes('package.json') && list.includes('pnpm-lock.yaml'),
        `${zip}: source package+lockfile (${list.length} entries)`,
      );
    check(!list.some(n => n.endsWith('.map')), `${zip}: no source maps`);
    // .24: packaged artifacts, never raw dist — no developer test panel,
    // licence/notices present (Codex packaging finding).
    if (!zip.includes('source')) check(!list.some(n => /testpanel/i.test(n)), `${zip}: no test panel`);
    check(list.includes('LICENSE') && list.includes('NOTICE'), `${zip}: LICENSE + NOTICE included`);
    check(
      list.includes('THIRD-PARTY-NOTICES.md') && list.includes('sbom.json'),
      `${zip}: THIRD-PARTY-NOTICES.md + sbom.json included`,
    );
    check(list.includes('CHANGES.md'), `${zip}: CHANGES.md included`);
  } catch (e) {
    // .30.2: archives are mandatory — a missing zip is a failed
    // release check, never a skip.
    if (e.code === 'ENOENT' || /No such file/.test(String(e.stderr ?? e)))
      throw new Error(`${zip}: archive missing — run package before verify:release`);
    throw e;
  }
}
// .29 SBOM/notices: inventory matches package.json, MIT/ISC texts present,
// no AGPL-licensed dependency, Nanobrowser Apache provenance stated.
const sbom = JSON.parse(await readFile(join(root, 'sbom.json'), 'utf8'));
const notices = await readFile(join(root, 'THIRD-PARTY-NOTICES.md'), 'utf8');
check(sbom.version === pkg.version, `sbom version matches package (${sbom.version})`);
check(
  JSON.stringify(sbom.directRuntime.map(d => d.name).sort()) === JSON.stringify(Object.keys(pkg.dependencies).sort()),
  `sbom direct runtime inventory == package.json dependencies (${sbom.directRuntime.length})`,
);
check(sbom.lockedPackages.length > sbom.directRuntime.length, `sbom locked inventory (${sbom.lockedPackages.length})`);
check(!sbom.directRuntime.some(d => /AGPL|GPL/i.test(d.licence)), 'sbom: no AGPL/GPL direct runtime licence');
check(
  (notices.match(/Permission is hereby granted/g) ?? []).length >=
    sbom.directRuntime.filter(d => d.licence === 'MIT').length,
  'notices: MIT licence texts present in full',
);
check(
  notices.includes('09ffdf47e53b1f2b35ccc815fbc83c56f266965f') && notices.includes('modified derivative'),
  'notices: Nanobrowser Apache provenance + modified-file notice',
);
// .30.1 P1-6: every icon the Reader PWA manifest references must exist in
// the tree at its declared size — icon-128.png was in the packet but the
// generator never produced it, so a fresh checkout shipped a broken PWA.
const pwa = JSON.parse(await readFile(join(root, 'apps/reader-pwa/manifest.webmanifest'), 'utf8'));
for (const icon of pwa.icons ?? []) {
  const file = await readFile(join(root, 'apps/reader-pwa', icon.src)).catch(() => null);
  check(!!file, `reader-pwa: manifest icon ${icon.src} exists`);
  if (file && icon.type === 'image/png' && /^\d+x\d+$/.test(icon.sizes ?? '')) {
    const [w, h] = icon.sizes.split('x').map(Number);
    check(
      file.readUInt32BE(16) === w && file.readUInt32BE(20) === h,
      `reader-pwa: ${icon.src} is ${icon.sizes} (IHDR ${file.readUInt32BE(16)}x${file.readUInt32BE(20)})`,
    );
  }
}

// Stale-zip guard (.30.2 eval): existence + entry names proved nothing
// about freshness — a zip packaged before the last build passed. Every
// entry must byte-match the tree it claims to package, and no entry
// may be missing or extra.
async function expectedTree(dir, { stripTestPanel = false } = {}) {
  const out = new Map();
  for (const f of await walk(join(root, dir))) {
    const rel = f.slice(join(root, dir).length + 1);
    if (rel.endsWith('.map')) continue;
    if (stripTestPanel && (rel === 'testpanel.html' || /^(chunks|assets)\/testpanel-/.test(rel))) continue;
    out.set(rel, f);
  }
  for (const f of ['LICENSE', 'NOTICE', 'CHANGES.md', 'THIRD-PARTY-NOTICES.md', 'sbom.json']) out.set(f, join(root, f));
  return out;
}
async function checkZipFresh(zip, expected) {
  const listing = execFileSync(
    'python3',
    [
      '-c',
      'import zipfile,hashlib,sys; z=zipfile.ZipFile(sys.argv[1]); [print(hashlib.sha256(z.read(n)).hexdigest(), n) for n in z.namelist()]',
      join(root, zip),
    ],
    { encoding: 'utf8' },
  )
    .trim()
    .split('\n')
    .filter(Boolean);
  const inZip = new Map(listing.map(line => [line.slice(65), line.slice(0, 64)]));
  check(inZip.size === expected.size, `${zip}: entry count matches packaged tree (${inZip.size}/${expected.size})`);
  for (const [rel, abs] of expected) {
    const want = createHash('sha256')
      .update(await readFile(abs))
      .digest('hex');
    check(inZip.get(rel) === want, `${zip}: ${rel} byte-identical to current tree (not stale)`);
  }
  for (const rel of inZip.keys()) check(expected.has(rel), `${zip}: no extra entry ${rel}`);
}
await checkZipFresh('release/lumatrail-agent.zip', await expectedTree('dist', { stripTestPanel: true }));
await checkZipFresh('release/lumatrail-reader.zip', await expectedTree('dist-reader'));
{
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
  const expected = new Map();
  for (const rel of [...new Set([...listed, ...icons])]) {
    try {
      if ((await stat(join(root, rel))).isFile()) expected.set(rel, join(root, rel));
    } catch {
      // listed but deleted in worktree: package.mjs skips it too
    }
  }
  await checkZipFresh('release/lumatrail-source.zip', expected);
  const sourcePkg = JSON.parse(
    execFileSync(
      'python3',
      [
        '-c',
        'import zipfile,sys; print(zipfile.ZipFile(sys.argv[1]).read("package.json").decode())',
        join(root, 'release/lumatrail-source.zip'),
      ],
      { encoding: 'utf8' },
    ),
  );
  check(sourcePkg.version === pkg.version, `source zip package version matches (${sourcePkg.version})`);
}

console.log('verify-release: all checks passed');
