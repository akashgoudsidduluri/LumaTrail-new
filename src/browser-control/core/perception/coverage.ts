// Coverage reporting for virtualized containers and unreadable regions (spec §3.3: "State which regions, frames or
// rows were omitted. For long lists, scroll in bounded increments and deduplicate stable records. Report partial
// coverage.").
//
// The outline only ever contains what the page rendered. A virtualized listbox/grid renders a window of its records
// and declares the full size through aria-setsize (on items) or aria-rowcount (on the container). Chrome's
// accessibility tree does not surface those attributes (verified against Chrome for Testing: option nodes carry
// only `selected`), so the declared totals are read from the layout snapshot's DOM attributes instead. Comparing
// the declared total with the rendered children turns a silently partial view into a stated omission the model can
// act on (bounded scroll + re-observe) instead of mistaking the window for the whole list. Pure functions only:
// nothing here acts on the page.
import type { LayoutDocument, LayoutNode } from './layout';

/** One virtualized container whose rendered window is smaller than its declared total. */
export interface VirtualOmission {
  /** Container label, e.g. `listbox "Cities"` (role + aria-label, as the outline prints it). */
  container: string;
  /** Records actually rendered (and therefore present in the outline). */
  shown: number;
  /** Declared total (aria-setsize / aria-rowcount). */
  total: number;
  /** 1-based positions of the rendered window (aria-posinset), when the page declares them. */
  range?: [number, number];
}

function positiveInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function containerLabel(node: LayoutNode): string {
  const role = node.attrs.role || node.tag;
  const label = node.attrs['aria-label']?.trim();
  return label ? `${role} "${label}"` : role;
}

/**
 * The omission for one container, or undefined when the rendered records cover the declared total (or no total is
 * declared, in which case nothing can honestly be claimed either way). aria-setsize="-1" means "unknown total"
 * and is not a total.
 */
export function omissionFor(
  container: string,
  rendered: LayoutNode[],
  declaredTotal: number | undefined,
): VirtualOmission | undefined {
  if (declaredTotal === undefined || rendered.length >= declaredTotal) return undefined;
  const positions = rendered
    .map(n => positiveInt(n.attrs['aria-posinset']))
    .filter((p): p is number => p !== undefined);
  const range: [number, number] | undefined = positions.length
    ? [Math.min(...positions), Math.max(...positions)]
    : undefined;
  return { container, shown: rendered.length, total: declaredTotal, ...(range ? { range } : {}) };
}

/**
 * Every virtualized container in one layout document: a rendered container whose direct children declare a larger
 * set (aria-setsize), or which declares more rows (aria-rowcount) than it rendered as direct row children.
 * Hidden containers (no layout box, e.g. a closed popup) are skipped: they render nothing to omit from.
 */
export function virtualOmissionsIn(doc: LayoutDocument): VirtualOmission[] {
  const childrenOf = new Map<number, LayoutNode[]>();
  for (const node of doc.byIndex) {
    if (!node || node.parent < 0) continue;
    const siblings = childrenOf.get(node.parent);
    if (siblings) siblings.push(node);
    else childrenOf.set(node.parent, [node]);
  }
  const omissions: VirtualOmission[] = [];
  for (const node of doc.byIndex) {
    if (!node || node.tag === '#text' || !node.bounds) continue;
    const children = (childrenOf.get(node.index) ?? []).filter(c => c.tag !== '#text' && c.bounds);
    if (!children.length) continue;
    const sized = children.filter(c => positiveInt(c.attrs['aria-setsize']) !== undefined);
    if (sized.length) {
      const declared = Math.max(...sized.map(c => positiveInt(c.attrs['aria-setsize'])!));
      const omission = omissionFor(containerLabel(node), sized, declared);
      if (omission) omissions.push(omission);
      continue;
    }
    const rows = children.filter(c => c.attrs.role === 'row' || c.tag === 'tr');
    if (rows.length) {
      const omission = omissionFor(containerLabel(node), rows, positiveInt(node.attrs['aria-rowcount']));
      if (omission) omissions.push(omission);
    }
  }
  return omissions;
}

/** Drops duplicate omissions (the same container seen through nested wrappers or several frames). */
export function dedupeOmissions(omissions: VirtualOmission[]): VirtualOmission[] {
  const seen = new Set<string>();
  return omissions.filter(o => {
    const key = `${o.container}|${o.shown}|${o.total}|${o.range?.join('-') ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The model-facing notice for one omission: what is missing, and the bounded way to see more. */
export function virtualNotice(o: VirtualOmission): string {
  const where = o.range ? ` (positions ${o.range[0]}–${o.range[1]})` : '';
  return (
    `… virtualized content: ${o.container} shows ${o.shown} of ${o.total} records${where}; the rest are not rendered ` +
    'and are not in this outline. Scroll the container in bounded steps and re-observe to see more, deduplicate ' +
    'records by their stable text across steps, and treat coverage as partial until the end is reached.'
  );
}

/** The model-facing notice for canvas regions, which the outline cannot read as text or controls. */
export function canvasNotice(count: number): string {
  return (
    `… ${count} canvas region${count > 1 ? 's' : ''} on the page ${count > 1 ? 'are' : 'is'} not readable as text ` +
    'or controls in this outline. Do not guess at canvas controls or click by position: use a screenshot only if ' +
    'permitted, otherwise hand the step to the user with ask_user (takeover).'
  );
}

/**
 * Sponsored/carousel modules whose contents rotate: refs inside them churn between observations (the Amazon
 * lesson: chasing a carousel card burned the turn budget). Detected from declared attributes only — roledescription,
 * aria-label, class/id/data markers naming sponsored or carousel content. Counts topmost modules, not children.
 */
export function churnModulesIn(doc: LayoutDocument): number {
  const marked = new Set<number>();
  for (const node of doc.byIndex) {
    if (!node || node.tag === '#text' || !node.bounds) continue;
    const hay = [
      node.attrs['aria-roledescription'],
      node.attrs['aria-label'],
      node.attrs.class,
      node.attrs.id,
      node.attrs['data-component-type'],
      node.attrs['data-testid'],
    ]
      .filter(Boolean)
      .join(' ');
    if (/carousel|sponsored/i.test(hay)) marked.add(node.index);
  }
  let top = 0;
  for (const index of marked) {
    let nested = false;
    for (let p = doc.byIndex[index]?.parent ?? -1; p >= 0; p = doc.byIndex[p]?.parent ?? -1) {
      if (marked.has(p)) {
        nested = true;
        break;
      }
    }
    if (!nested) top++;
  }
  return top;
}

/** The model-facing notice for rotating sponsored/carousel modules. */
export function churnNotice(count: number): string {
  return (
    `… ${count} sponsored/carousel module${count > 1 ? 's' : ''} on the page rotate${count > 1 ? '' : 's'}: ` +
    'refs inside them churn between observations. Prefer the stable main results; take a direct product/item link ' +
    'early instead of chasing a rotating card, and re-observe once after a stale ref, then navigate direct.'
  );
}

/** The model-facing notice for actionable elements the page gives no accessible name. */
export function unlabeledNotice(count: number): string {
  return (
    `… ${count} actionable element${count > 1 ? 's' : ''} shown ${count > 1 ? 'have' : 'has'} no accessible name. ` +
    'Do not guess what they do from position alone: use surrounding context, a permitted screenshot, or ask_user.'
  );
}
