// .29 deferred checks (unit part): CSV Save quoting/formula safety,
// consent category labels distinct in every locale, appearance theme
// apply/stored round-trip. Scripted parts run via autorun checks
// (appearance, languages, upgrade, save-file, keyboard-a11y, model-picker).
import { describe, expect, it, vi } from 'vitest';
import { toCsv } from '@src/side-panel/Markdown';
import en from '../locales/en.json';
import zhCN from '../locales/zh_CN.json';
import zhTW from '../locales/zh_TW.json';

describe('CSV Save (table.csv)', () => {
  it('quotes commas, quotes, LF and CR; doubles inner quotes', () => {
    expect(toCsv([['a,b', 'say "hi"', 'one\ntwo', 'one\rtwo', 'plain']])).toBe(
      '"a,b","say ""hi""","one\ntwo","one\rtwo",plain',
    );
  });

  it('neutralises spreadsheet formula cells from page/model text', () => {
    expect(toCsv([['=2+5', '+SUM(A1:A2)', '-2+5', '@SUM(A1)', '\t=cmd', '=HYPERLINK("x")']])).toBe(
      '\'=2+5,\'+SUM(A1:A2),\'-2+5,\'@SUM(A1),\'\t=cmd,"\'=HYPERLINK(""x"")"',
    );
  });

  it('plain numbers (including negatives and decimals) stay numbers', () => {
    expect(toCsv([['-5', '-5.25', '42', '3.14']])).toBe('-5,-5.25,42,3.14');
  });

  it('empty and ragged rows survive', () => {
    expect(toCsv([[], ['a'], ['', 'b']])).toBe('\na\n,b');
  });
});

describe('consent labels in every locale', () => {
  const categories = [
    'prior-history',
    'attachments',
    'screenshots',
    'profile',
    'memory',
    'calendar',
    'gmail',
    'drive',
    'github',
  ];
  for (const [name, catalogue] of Object.entries({ en, zh_CN: zhCN, zh_TW: zhTW })) {
    it(`${name}: every category has its own distinct label (no attachments fallback)`, () => {
      const labels = categories.map(c => (catalogue as Record<string, string>)[`card.consent.cat.${c}`]);
      expect(labels.every(l => typeof l === 'string' && l.length > 0)).toBe(true);
      expect(new Set(labels).size).toBe(categories.length);
    });
    it(`${name}: connector run-only line exists with its minutes placeholder`, () => {
      const line = (catalogue as Record<string, string>)['card.consent.connectorOnce'];
      expect(line).toContain('{minutes}');
    });
  }
});

describe('appearance theme', () => {
  it('applyTheme toggles the dark class and stores the preference; storedTheme reads it back', async () => {
    const store = new Map<string, string>();
    const classes = new Set<string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    });
    vi.stubGlobal('document', {
      documentElement: {
        classList: {
          toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)),
          contains: (name: string) => classes.has(name),
        },
      },
    });
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => undefined }));
    try {
      const { applyTheme, storedTheme } = await import('../theme');
      applyTheme('dark');
      expect(classes.has('dark')).toBe(true);
      expect(storedTheme()).toBe('dark');
      applyTheme('light');
      expect(classes.has('dark')).toBe(false);
      expect(storedTheme()).toBe('light');
      applyTheme('system'); // system prefers dark in this stub
      expect(classes.has('dark')).toBe(true);
      expect(storedTheme()).toBe('system');
      store.set('nb.theme', 'bogus');
      expect(storedTheme()).toBe('system');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
