// Settings → Data → Watches (Stage 5): user-created bounded read-only
// recipes. Consent scope is shown before creation; pause/resume/delete and
// full run history live here. No model, no writes, ever.
import { useCallback, useEffect, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import {
  newWatch,
  validateWatchInput,
  watchConsentScope,
  WATCH_MIN_INTERVAL_MINUTES,
} from '@src/lumatrail/watch';
import type { WatchConditionKind, WatchInput, WatchRecipe } from '@src/lumatrail/watch';
import { eraseWatch, listWatches, upsertWatch } from '@src/store/watches';
import { WATCH_REQUEST } from '@src/ui/protocol';

async function askWorker(op: 'sync' | 'check', id?: string): Promise<void> {
  await chrome.runtime.sendMessage({ type: WATCH_REQUEST, op, id }).catch(() => undefined);
}

export function WatchesCard() {
  const [watches, setWatches] = useState<WatchRecipe[]>([]);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<WatchConditionKind>('price-below');
  const [threshold, setThreshold] = useState('');
  const [text, setText] = useState('');
  const [interval, setIntervalMinutes] = useState('60');
  const [days, setDays] = useState('7');
  const [maxRuns, setMaxRuns] = useState('100');
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    void listWatches().then(setWatches).catch(() => undefined);
  }, []);
  useEffect(reload, [reload]);

  const input: WatchInput = {
    name,
    url,
    condition: { kind, threshold: Number(threshold), text },
    intervalMinutes: Number(interval),
    lifetimeDays: Number(days),
    maxRuns: Number(maxRuns),
  };
  const valid = validateWatchInput(input);

  const create = async () => {
    if (!valid.ok) {
      setError(valid.error);
      return;
    }
    setError(null);
    await upsertWatch(newWatch(valid.input));
    await askWorker('sync');
    setName('');
    setUrl('');
    reload();
  };

  const setState = async (watch: WatchRecipe, state: WatchRecipe['state']) => {
    const next = { ...watch, state, ...(state === 'active' ? { runs: watch.state === 'exhausted' ? 0 : watch.runs } : {}) };
    await upsertWatch(next);
    await askWorker('sync');
    reload();
  };

  const field = 'rounded border border-nb-border bg-transparent px-2 py-1 text-sm';
  return (
    <SettingsCard
      title="Watches"
      description="Bounded read-only monitoring you create. On-device extraction, no model by default, never writes/submits/purchases."
      className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <input className={field} placeholder="Name" value={name} onChange={e => setName(e.target.value)} />
        <input className={`${field} min-w-56 flex-1`} placeholder="https://example.com/product" value={url} onChange={e => setUrl(e.target.value)} />
        <select className={field} value={kind} onChange={e => setKind(e.target.value as WatchConditionKind)}>
          <option value="price-below">Price below</option>
          <option value="text-contains">Text appears</option>
          <option value="text-changes">Text changes</option>
        </select>
        {kind === 'price-below' ? (
          <input className={field} placeholder="Threshold" inputMode="decimal" value={threshold} onChange={e => setThreshold(e.target.value)} />
        ) : null}
        {kind === 'text-contains' ? (
          <input className={field} placeholder="Text" value={text} onChange={e => setText(e.target.value)} />
        ) : null}
        <label className="text-xs">Every <input className={`${field} w-20`} type="number" min={WATCH_MIN_INTERVAL_MINUTES} value={interval} onChange={e => setIntervalMinutes(e.target.value)} /> min</label>
        <label className="text-xs">For <input className={`${field} w-16`} type="number" min={1} max={30} value={days} onChange={e => setDays(e.target.value)} /> days</label>
        <label className="text-xs">Max <input className={`${field} w-20`} type="number" min={1} max={500} value={maxRuns} onChange={e => setMaxRuns(e.target.value)} /> checks</label>
      </div>
      {valid.ok ? <Notice>{watchConsentScope(valid.input)}</Notice> : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <div>
        <Button onClick={() => void create()}>Create watch</Button>
      </div>
      {watches.map(watch => (
        <div key={watch.id} className="rounded border border-nb-border/60 p-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <strong>{watch.name}</strong>
            <span className="text-xs opacity-70">{watch.state} · {watch.runs}/{watch.maxRuns} checks · every {watch.intervalMinutes} min · expires {new Date(watch.expiresAt).toLocaleDateString()}</span>
            <span className="flex-1" />
            {watch.state === 'active' ? (
              <Button variant="ghost" onClick={() => void setState(watch, 'paused')}>Pause</Button>
            ) : (
              <Button variant="ghost" onClick={() => void setState(watch, 'active')}>Resume</Button>
            )}
            <Button variant="ghost" onClick={() => void askWorker('check', watch.id).then(reload)}>Check now</Button>
            <Button variant="danger" onClick={() => void eraseWatch(watch.id).then(() => askWorker('sync')).then(reload)}>Delete</Button>
          </div>
          <div className="truncate text-xs opacity-70">{watch.url}</div>
          {watch.history.slice(-5).reverse().map((entry, i) => (
            <div key={i} className="text-xs opacity-80">
              {new Date(entry.at).toLocaleString()} — {entry.status}: {entry.detail}
            </div>
          ))}
        </div>
      ))}
    </SettingsCard>
  );
}
