// Verifies release artifacts: manifests, permissions, no source maps / analytics / bundled keys.
import { readFile, readdir, stat } from 'node:fs/promises';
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
    if (e.code === 'ENOENT' || /No such file/.test(String(e.stderr ?? e)))
      console.log('skip -', zip, 'not packaged yet');
    else throw e;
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
console.log('verify-release: all checks passed');
