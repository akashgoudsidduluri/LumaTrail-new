// Adaptive-control coverage: virtualized containers, canvas regions and unlabeled controls are stated in the
// observation instead of being silently partial (spec §3.3 and the adaptive-choice table).
import { describe, expect, it } from 'vitest';
import { RefRegistry } from '../refs';
import type { AXNode } from '../perception/ax';
import type { Capture } from '../perception/capture';
import { churnModulesIn, churnNotice, dedupeOmissions, omissionFor, virtualOmissionsIn } from '../perception/coverage';
import type { LayoutDocument, LayoutNode } from '../perception/layout';
import { buildObservation } from '../perception/observe';

let backend = 0;
function ax(
  nodeId: string,
  role: string,
  name: string,
  extra: Partial<AXNode> = {},
  properties: Record<string, unknown> = {},
): AXNode {
  return {
    nodeId,
    ignored: false,
    role: { type: 'role', value: role },
    name: { type: 'computedString', value: name },
    backendDOMNodeId: ++backend,
    properties: Object.entries(properties).map(([propName, value]) => ({
      name: propName,
      value: { type: 'integer', value },
    })),
    ...extra,
  };
}

function captureOf(children: AXNode[]): Capture {
  const root = ax('root', 'RootWebArea', 'Adaptive fixture', { childIds: children.map(c => c.nodeId) });
  const nodes = [root, ...children];
  for (const child of children) child.parentId = 'root';
  return {
    tabId: 1,
    url: 'http://localhost/adaptive',
    title: 'Adaptive fixture',
    frames: [
      {
        frameId: 'main',
        sessionId: undefined,
        loaderId: 'loader',
        url: 'http://localhost/adaptive',
        ownerBackendNodeId: null,
        status: 'captured',
        nodes,
        fields: {},
      } as Capture['frames'][number],
    ],
    viewport: null,
    ms: 1,
  };
}

const observe = (capture: Capture) => buildObservation(capture, new RefRegistry('e'), { mode: 'all', budget: 30_000 });

describe('virtualized container coverage', () => {
  // Declared totals come from DOM attributes in the layout snapshot: Chrome's AX tree does not surface
  // aria-setsize/posinset/rowcount (verified in Chrome for Testing), so these build layout documents directly.
  let index = 0;
  const el = (
    tag: string,
    attrs: Record<string, string>,
    parent: number,
    bounds: LayoutNode['bounds'] = [0, 0, 100, 20],
  ): LayoutNode => ({
    index: index++,
    backendNodeId: index,
    parent,
    tag,
    attrs,
    bounds,
    client: bounds,
    styles: {},
    clickable: false,
    scrollable: false,
    checked: false,
  });
  const docOf = (nodes: LayoutNode[]): LayoutDocument => ({ byIndex: nodes }) as unknown as LayoutDocument;

  it('states shown/total and positions for a listbox rendering a window of its options', () => {
    index = 0;
    const list = el('div', { role: 'listbox', 'aria-label': 'Cities' }, -1);
    const options = [21, 22, 23].map(pos =>
      el('div', { role: 'option', 'aria-setsize': '50', 'aria-posinset': String(pos) }, list.index),
    );
    expect(virtualOmissionsIn(docOf([list, ...options]))).toEqual([
      { container: 'listbox "Cities"', shown: 3, total: 50, range: [21, 23] },
    ]);
  });

  it('states row omissions from aria-rowcount on a grid', () => {
    index = 0;
    const grid = el('div', { role: 'grid', 'aria-label': 'Records', 'aria-rowcount': '200' }, -1);
    const rows = [1, 2].map(() => el('div', { role: 'row' }, grid.index));
    expect(virtualOmissionsIn(docOf([grid, ...rows]))).toEqual([{ container: 'grid "Records"', shown: 2, total: 200 }]);
  });

  it('claims nothing at full coverage, with no declared total, or for aria-setsize -1 (unknown)', () => {
    index = 0;
    const full = el('div', { role: 'listbox', 'aria-label': 'Cities' }, -1);
    const fullOptions = [1, 2].map(pos =>
      el('div', { role: 'option', 'aria-setsize': '2', 'aria-posinset': String(pos) }, full.index),
    );
    const unknown = el('div', { role: 'listbox', 'aria-label': 'Unknown' }, -1);
    const unknownOption = el('div', { role: 'option', 'aria-setsize': '-1', 'aria-posinset': '1' }, unknown.index);
    const plain = el('div', { role: 'listbox', 'aria-label': 'Plain' }, -1);
    const plainOption = el('div', { role: 'option' }, plain.index);
    expect(virtualOmissionsIn(docOf([full, ...fullOptions, unknown, unknownOption, plain, plainOption]))).toEqual([]);
  });

  it('skips hidden containers (a closed popup renders nothing to omit from) and spacer children', () => {
    index = 0;
    const closed = el('div', { role: 'listbox', 'aria-label': 'Cities' }, -1, null);
    const closedOption = el('div', { role: 'option', 'aria-setsize': '12', 'aria-posinset': '1' }, closed.index, null);
    const records = el('div', { role: 'listbox', 'aria-label': 'Records' }, -1);
    const spacer = el('div', {}, records.index);
    const rendered = [1, 2].map(pos =>
      el('div', { role: 'option', 'aria-setsize': '60', 'aria-posinset': String(pos) }, records.index),
    );
    expect(virtualOmissionsIn(docOf([closed, closedOption, records, spacer, ...rendered]))).toEqual([
      { container: 'listbox "Records"', shown: 2, total: 60, range: [1, 2] },
    ]);
  });
});

describe('canvas and unlabeled controls', () => {
  it('states canvas regions and routes to screenshot-if-permitted or ask_user, never position guessing', () => {
    const canvas = ax('canvas', 'Canvas', '');
    const o = observe(captureOf([canvas]));
    expect(o.notices).toContainEqual(expect.stringContaining('1 canvas region'));
    expect(o.notices.join('\n')).toContain('ask_user (takeover)');
    expect(o.notices.join('\n')).toContain('Do not guess at canvas controls');
  });

  it('counts actionable elements with no accessible name', () => {
    const unnamed = ax('unnamed', 'button', '');
    const named = ax('named', 'button', 'Save');
    const o = observe(captureOf([unnamed, named]));
    expect(o.notices).toContainEqual(expect.stringContaining('1 actionable element shown has no accessible name'));
  });

  it('adds no such notices on a fully labeled page without canvas', () => {
    const o = observe(captureOf([ax('save', 'button', 'Save')]));
    expect(o.notices.some(n => n.includes('canvas') || n.includes('no accessible name'))).toBe(false);
  });
});

describe('omission helpers', () => {
  it('omissionFor returns undefined at full coverage and dedupeOmissions collapses repeats', () => {
    const item = {
      attrs: { 'aria-posinset': '1' },
    } as unknown as LayoutNode;
    expect(omissionFor('listbox "X"', [item], 1)).toBeUndefined();
    expect(omissionFor('listbox "X"', [item], undefined)).toBeUndefined();
    const omission = omissionFor('listbox "X"', [item], 9)!;
    expect(omission).toEqual({ container: 'listbox "X"', shown: 1, total: 9, range: [1, 1] });
    expect(dedupeOmissions([omission, { ...omission }])).toHaveLength(1);
  });
});

describe('sponsored/carousel churn modules', () => {
  const node = (index: number, parent: number, attrs: Record<string, string>): LayoutNode => ({
    index,
    backendNodeId: index,
    parent,
    tag: 'div',
    attrs,
    bounds: [0, 0, 100, 20],
    client: [0, 0, 100, 20],
    styles: {},
    clickable: false,
    scrollable: false,
    checked: false,
  });
  it('counts topmost sponsored/carousel modules only, not their children', () => {
    const doc = {
      byIndex: [
        node(0, -1, { 'aria-roledescription': 'carousel', 'aria-label': 'Sponsored products' }),
        node(1, 0, { class: 'sponsored-card' }),
        node(2, -1, { 'data-component-type': 'sponsored-result' }),
        node(3, -1, { class: 'main-results' }),
      ],
    } as unknown as LayoutDocument;
    expect(churnModulesIn(doc)).toBe(2);
    expect(churnNotice(2)).toContain('refs inside them churn');
    expect(churnNotice(1)).toContain('direct product/item link');
  });
  it('claims nothing on a plain results page', () => {
    const doc = { byIndex: [node(0, -1, { class: 'results' })] } as unknown as LayoutDocument;
    expect(churnModulesIn(doc)).toBe(0);
  });
});
