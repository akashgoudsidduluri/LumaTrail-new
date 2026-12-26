// .29 SBOM/notices inventory: generated files stay in step with
// package.json, MIT/ISC texts are present, AGPL stays out, and the
// Nanobrowser Apache provenance + modified-file notice is stated.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '../../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const pkg = JSON.parse(read('package.json')) as { version: string; dependencies: Record<string, string> };
const sbom = JSON.parse(read('sbom.json')) as {
  version: string;
  directRuntime: Array<{ name: string; version: string; licence: string }>;
  lockedPackages: Array<{ name: string; version: string }>;
};
const notices = read('THIRD-PARTY-NOTICES.md');

describe('SBOM / third-party notices (.29)', () => {
  it('direct runtime inventory equals package.json dependencies, with installed versions/licences', () => {
    expect(sbom.version).toBe(pkg.version);
    expect(sbom.directRuntime.map(d => d.name).sort()).toEqual(Object.keys(pkg.dependencies).sort());
    for (const d of sbom.directRuntime) {
      const meta = JSON.parse(read(`node_modules/${d.name}/package.json`)) as { version: string; license: string };
      expect(d.version, d.name).toBe(meta.version);
      expect(d.licence, d.name).toBe(meta.license);
      expect(notices).toContain(`| ${d.name} | ${d.version} | ${d.licence} |`);
    }
  });

  it('locked inventory covers the direct deps and is sorted/deduped', () => {
    const ids = sbom.lockedPackages.map(p => `${p.name}@${p.version}`);
    expect(ids.length).toBeGreaterThan(sbom.directRuntime.length);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
    for (const d of sbom.directRuntime) expect(ids).toContain(`${d.name}@${d.version}`);
  });

  it('MIT/ISC licence texts are present in full; no AGPL/GPL direct licence', () => {
    const mit = sbom.directRuntime.filter(d => d.licence === 'MIT');
    expect((notices.match(/Permission is hereby granted/g) ?? []).length).toBeGreaterThanOrEqual(mit.length);
    for (const d of sbom.directRuntime.filter(x => x.licence !== 'Apache-2.0'))
      expect(notices).toContain(`### ${d.name}@${d.version} (${d.licence})`);
    expect(sbom.directRuntime.some(d => /A?GPL/i.test(d.licence))).toBe(false);
  });

  it('provenance: Nanobrowser Apache snapshot + modified derivative; Skyvern AGPL excluded', () => {
    expect(notices).toContain('09ffdf47e53b1f2b35ccc815fbc83c56f266965f');
    expect(notices).toContain('modified derivative');
    expect(notices).toContain('CHANGES.md');
    expect(notices).toMatch(/No .*Skyvern \(AGPL-3\.0\) code/);
  });
});
