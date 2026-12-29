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
// Modern secret formats (.30.9), shared by dist + source-zip scans.
const SECRET_RE =
  /sk-[A-Za-z0-9]{20,}|(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{10,}|(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}|glpat-[0-9A-Za-z_-]{20,}|hf_[0-9A-Za-z]{34,}|npm_[0-9A-Za-z]{36,}|gh[pousr]_[0-9A-Za-z]{36,}|-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/;
const agent = JSON.parse(await readFile(join(root, 'dist/manifest.json'), 'utf8'));
check(agent.manifest_version === 3, 'agent manifest MV3');
check(agent.version === pkg.version, `agent manifest version bumped (${agent.version})`);
check(JSON.stringify(agent.name).includes('MSG') || agent.name.includes('LumaTrail'), 'agent name branded/localized');
console.log('agent permissions:', (agent.permissions ?? []).join(','));
console.log('agent optional:', (agent.optional_permissions ?? []).join(','));
console.log('agent host_permissions:', (agent.host_permissions ?? []).join(','));
// Exact permission sets (.30.9): logging proved nothing.
{
  const sorted = list => JSON.stringify([...(list ?? [])].sort());
  check(
    sorted(agent.permissions) ===
      sorted([
        'debugger',
        'tabs',
        'sidePanel',
        'storage',
        'webNavigation',
        'unlimitedStorage',
        'alarms',
        'offscreen',
        'contextMenus',
        'scripting',
      ]),
    'agent permissions exactly the required set',
  );
  check(
    sorted(agent.optional_permissions) ===
      sorted(['tabGroups', 'notifications', 'downloads', 'downloads.open', 'identity']),
    'agent optional permissions exactly the optional set',
  );
  check(sorted(agent.host_permissions) === sorted(['<all_urls>']), 'agent host_permissions exactly <all_urls>');
  check(!agent.optional_host_permissions?.length, 'agent no optional host permissions');
}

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
    check(!SECRET_RE.test(text), `${dir}: no bundled secret pattern in ${f.split('/').pop()}`);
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
    check(new Set(list).size === list.length, `${zip}: no duplicate zip entries (${list.length})`);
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
// Exact release/ bytes (.31 P1-04): the packet is these three zips
// under these names plus SHA256SUMS — no versioned/renamed extras,
// no raw dist zip, and the manifests/secrets checked INSIDE the zips
// (not only in dist/, which is how a raw-dist packet passed review).
{
  const entries = (await readdir(join(root, 'release'))).sort();
  check(
    JSON.stringify(entries) ===
      JSON.stringify(['SHA256SUMS', 'lumatrail-agent.zip', 'lumatrail-reader.zip', 'lumatrail-source.zip']),
    `release/ contains exactly the packet files (${entries.join(', ')})`,
  );
  const sums = new Map(
    (await readFile(join(root, 'release/SHA256SUMS'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => {
        const [hash, name] = line.trim().split(/\s+/);
        return [name, hash];
      }),
  );
  for (const f of ['lumatrail-agent.zip', 'lumatrail-reader.zip', 'lumatrail-source.zip']) {
    const hash = createHash('sha256')
      .update(await readFile(join(root, 'release', f)))
      .digest('hex');
    check(sums.get(f) === hash, `release/SHA256SUMS matches exact bytes of ${f}`);
  }
  const rawZips = await readdir(join(root, 'dist-zip')).catch(() => []);
  check(
    !rawZips.some(f => f.endsWith('.zip')),
    `no raw dist zip in dist-zip/ to mistake for the packet (${rawZips.join(', ') || 'empty'})`,
  );
  for (const [zip, want] of [
    ['release/lumatrail-agent.zip', agent],
    ['release/lumatrail-reader.zip', reader],
  ]) {
    const manifest = JSON.parse(
      execFileSync(
        'python3',
        [
          '-c',
          'import zipfile,sys; print(zipfile.ZipFile(sys.argv[1]).read("manifest.json").decode())',
          join(root, zip),
        ],
        { encoding: 'utf8' },
      ),
    );
    check(manifest.version === pkg.version, `${zip}: manifest inside zip is version ${pkg.version}`);
    check(
      JSON.stringify([...(manifest.permissions ?? [])].sort()) === JSON.stringify([...(want.permissions ?? [])].sort()),
      `${zip}: manifest inside zip permissions match the built tree`,
    );
    const texts = execFileSync(
      'python3',
      [
        '-c',
        [
          'import zipfile,sys,re',
          'z=zipfile.ZipFile(sys.argv[1])',
          'for n in z.namelist():',
          '    if re.search(r"\\.(js|html|json)$", n):',
          '        print(n + "\\t" + z.read(n).decode("utf-8","ignore").replace("\\n","\\x01"))',
        ].join('\n'),
        join(root, zip),
      ],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
    let scanned = 0;
    for (const line of texts.split('\n')) {
      if (!line.includes('\t')) continue;
      scanned += 1;
      const [name, ...rest] = line.split('\t');
      check(!SECRET_RE.test(rest.join('\t')), `${zip}: no bundled secret pattern in ${name}`);
      check(!/posthog|VITE_POSTHOG|phc_[A-Za-z0-9]/.test(rest.join('\t')), `${zip}: no analytics in ${name}`);
    }
    check(scanned > 5, `${zip}: in-zip secret scan covered ${scanned} files`);
  }
}
// .29 SBOM/notices: inventory matches package.json, MIT/ISC texts present,
// no AGPL-licensed dependency, Nanobrowser Apache provenance stated.
const sbom = JSON.parse(await readFile(join(root, 'sbom.json'), 'utf8'));
const notices = await readFile(join(root, 'THIRD-PARTY-NOTICES.md'), 'utf8');
check(sbom.version === pkg.version, `sbom version matches package (${sbom.version})`);
// Build identity (.30.4 P1-08): version/build ID derived once; every
// surface must agree, and no stale build identifier may ship.
{
  const buildIdSrc = await readFile(join(root, 'src/lumatrail/build-id.ts'), 'utf8');
  const buildVersion = /BUILD_VERSION = '([^']+)'/.exec(buildIdSrc)?.[1];
  const buildBase = /BUILD_BASE_COMMIT = '([^']+)'/.exec(buildIdSrc)?.[1];
  check(buildVersion === pkg.version, `build-id version matches package (${buildVersion})`);
  const suffix = pkg.version.split('.').slice(1).join('.');
  const buildId = /BUILD_ID = '([^']+)'/.exec(buildIdSrc)?.[1] ?? '';
  check(buildId.endsWith(`-${buildBase}.${suffix}`), `build id names base commit + version (${buildId})`);
  check(buildIdSrc.includes('BUILD_ID'), 'build-id exports BUILD_ID');
  const serverPkg = JSON.parse(await readFile(join(root, 'server/package.json'), 'utf8'));
  check(serverPkg.version === pkg.version, `server version matches package (${serverPkg.version})`);
  const readerSrc = JSON.parse(await readFile(join(root, 'reader/manifest.json'), 'utf8'));
  check(readerSrc.version === pkg.version, `reader source manifest version matches package (${readerSrc.version})`);
  let foundBuildId = false;
  for (const f of await walk(join(root, 'dist'))) {
    if (!/\.(js|html|json)$/.test(f)) continue;
    const text = await readFile(f, 'utf8');
    if (text.includes(buildId)) foundBuildId = true;
    for (const m of text.matchAll(/lumatrail-(?:merged-)?\d{8}-[0-9a-f]+\.30\.\d+\b/g))
      check(m[0] === buildId, `dist: no stale build id (${m[0]}) in ${f.split('/').pop()}`);
  }
  check(foundBuildId, `dist contains current build id (${buildId})`);
}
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

// Referenced icons exist (.30.9): every manifest/action icon path
// resolves inside its dist tree.
for (const [dir, manifest] of [
  ['dist', agent],
  ['dist-reader', reader],
]) {
  const iconPaths = new Set([
    ...Object.values(manifest.icons ?? {}),
    ...(typeof manifest.action?.default_icon === 'string'
      ? [manifest.action.default_icon]
      : Object.values(manifest.action?.default_icon ?? {})),
  ]);
  check(iconPaths.size > 0, `${dir}: manifest references icons (${iconPaths.size})`);
  for (const iconPath of iconPaths) {
    const file = await readFile(join(root, dir, iconPath)).catch(() => null);
    check(!!file && file.length > 0, `${dir}: referenced icon ${iconPath} exists`);
  }
}
// INSTALL version (.30.9): the upgrade heading names this version.
{
  const install = await readFile(join(root, 'docs/INSTALL.md'), 'utf8');
  check(install.includes(pkg.version), `docs/INSTALL.md names current version (${pkg.version})`);
  for (const m of install.matchAll(/Upgrading to (\d+\.\d+\.\d+)/g))
    check(m[1] === pkg.version, `docs/INSTALL.md upgrading heading is current (${m[1]})`);
}
// Testpanel policy (.30.9): dist may carry the developer test panel
// for journeys; the packaged agent zip must not (asserted above and
// by the fresh-tree strip below).
console.log('ok - dist testpanel, if present, is stripped from the packaged agent zip (asserted)');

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
  check(inZip.size === listing.length, `${zip}: no duplicate entries in fresh check (${listing.length})`);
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
  // Secret scan of the source zip (.30.9), modern key formats.
  // Test/fixture files carry synthetic canaries by design and are
  // excluded; everything else must be clean.
  const sourceTexts = execFileSync(
    'python3',
    [
      '-c',
      [
        'import zipfile,sys,re',
        'z=zipfile.ZipFile(sys.argv[1])',
        'skip=re.compile(r"(^|/)(__tests__|tests?|fixtures?|checks|scenarios)(/|$)|\\.test\\.|testpanel")',
        'for n in z.namelist():',
        '    if skip.search(n): continue',
        '    if not re.search(r"\\.(ts|tsx|js|mjs|json|md|yml|yaml|toml|html|css)$", n): continue',
        '    try: print(n + "\\t" + z.read(n).decode("utf-8", "ignore").replace("\\n", "\\x01"))',
        '    except Exception: pass',
      ].join('\n'),
      join(root, 'release/lumatrail-source.zip'),
    ],
    { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  let scanned = 0;
  for (const line of sourceTexts.split('\n')) {
    if (!line.includes('\t')) continue;
    scanned += 1;
    const [name, ...rest] = line.split('\t');
    check(!SECRET_RE.test(rest.join('\t')), `source zip: no secret pattern in ${name}`);
  }
  check(scanned > 100, `source zip: secret scan covered ${scanned} files`);
}

console.log('verify-release: all checks passed');
