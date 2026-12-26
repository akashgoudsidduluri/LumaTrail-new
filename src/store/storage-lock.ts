// Serialized read-modify-write for chrome.storage.local arrays (.25 H).
// chrome.storage has no compare-and-swap, so concurrent writers used to
// read the same array snapshot and the last write silently dropped the
// others (5 simultaneous inbox inserts kept 1). The Web Locks API
// serializes across extension contexts (worker, panel, options) in
// Chrome; an in-module queue covers same-context callers and test
// environments without navigator.locks.
const queues = new Map<string, Promise<unknown>>();

export async function withStorageLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const locks = (globalThis.navigator as Navigator | undefined)?.locks;
    if (locks?.request) return locks.request(`lumatrail:${name}`, fn);
    return fn();
  };
  const previous = queues.get(name) ?? Promise.resolve();
  const next = previous.then(run, run);
  queues.set(
    name,
    next.catch(() => undefined),
  );
  return next;
}
