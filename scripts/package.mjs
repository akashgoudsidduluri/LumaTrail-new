// Packages release artifacts into release/:
//   lumatrail-agent.zip  (production dist/, test panel stripped, manifest at root)
//   lumatrail-reader.zip (dist-reader/, manifest at root)
//   lumatrail-source.zip (tracked+unignored source incl. lockfile and generated
//                         icons; no node_modules/.git/dist)
import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const release = join(root, 'release');
const stage = join(release, '.stage');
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

// Agent: production dist minus developer test panel, plus licence/notices.
const agentStage = join(stage, 'agent');
await cp(join(root, 'dist'), agentStage, { recursive: true });
await rm(join(agentStage, 'testpanel.html'), { force: true });
for (const f of await walk(agentStage)) {
  if (/^(chunks|assets)\/testpanel-/.test(f) || f.endsWith('.map')) await rm(join(agentStage, f), { force: true });
}
for (const f of ['LICENSE', 'NOTICE', 'CHANGES.md', 'THIRD-PARTY-NOTICES.md', 'sbom.json'])
  await cp(join(root, f), join(agentStage, f));
zipDir(agentStage, join(release, 'lumatrail-agent.zip'));

// Reader.
const readerStage = join(stage, 'reader');
await cp(join(root, 'dist-reader'), readerStage, { recursive: true });
for (const f of ['LICENSE', 'NOTICE', 'CHANGES.md', 'THIRD-PARTY-NOTICES.md', 'sbom.json'])
  await cp(join(root, f), join(readerStage, f));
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
for (const f of ['lumatrail-agent.zip', 'lumatrail-reader.zip', 'lumatrail-source.zip']) {
  const s = await stat(join(release, f));
  console.log(f, `${(s.size / 1024).toFixed(0)} KiB`);
}
