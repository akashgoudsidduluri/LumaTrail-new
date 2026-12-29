// Settings → Data → Watches (.21 EPIC 1): generic bounded read-only
// recipes. Consent scope shown before creation; state/next run/failures,
// pause/resume/check/delete and run history live here. Compound (all/any)
// watches are created in chat. No model, no writes, ever.
import { SEALED_LEGACY_MESSAGE } from '@src/store/principal';
import { useCallback, useEffect, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { requestOptionalPermissions } from '@src/ui/optional-permissions';
import { SettingsCard } from './SettingsCard';
import {
  validateWatchInput,
  watchConditionLabel,
  watchNextCheckLabel,
  watchConsentScope,
  WATCH_CONDITION_KINDS,
  WATCH_MAX_COUNT,
  WATCH_MIN_INTERVAL_MINUTES,
} from '@src/lumatrail/watch';
import type { WatchConditionKind, WatchExtract, WatchInput, WatchNotice, WatchRecipe } from '@src/lumatrail/watch';
import { listWatchNotices, listWatches } from '@src/store/watches';
import { WATCH_REQUEST } from '@src/ui/protocol';

interface LegacyWatchPlan {
  fingerprint?: string;
  heldPartitions?: number;
  partitions: number;
  watches: number;
  notices: number;
  duplicates: number;
  current: number;
  cap: number;
  willClaim: number;
  overflow: number;
  noticesWillClaim: number;
}
interface WatchWorkerResult {
  ok: boolean;
  error?: string;
  rateLimited?: boolean;
  retryAfterMs?: number;
  legacy?: LegacyWatchPlan;
  claimed?: number;
  noticesClaimed?: number;
  duplicatesSkipped?: number;
  overflow?: number;
  discardedPartitions?: number;
  discardedWatches?: number;
  discardedNotices?: number;
}

/**
 * Every mutation goes through the worker's serialized watch queue — Settings
 * never writes watch storage directly, so it cannot race a running check,
 * resurrect a deleted watch, or silently evict one at the count cap.
 */
async function askWorker(
  op:
    | 'sync'
    | 'check'
    | 'create'
    | 'pause'
    | 'resume'
    | 'delete'
    | 'clear-notices'
    | 'legacy-preview'
    | 'claim-legacy'
    | 'discard-legacy',
  extra: { id?: string; input?: WatchInput; legacyFingerprint?: string } = {},
): Promise<WatchWorkerResult> {
  const result = (await chrome.runtime.sendMessage({ type: WATCH_REQUEST, op, ...extra }).catch(() => undefined)) as
    WatchWorkerResult | undefined;
  return result ?? { ok: false, error: 'Watch worker did not answer; reload Settings and try again.' };
}

const KIND_LABELS: Partial<Record<WatchConditionKind, string>> = {
  'price-below': 'Price below',
  'number-below': 'Number below',
  'number-above': 'Number above',
  'text-contains': 'Text appears',
  'text-lacks': 'Text disappears',
  'text-changes': 'Text changes',
  'text-equals': 'Value equals',
  'item-appears': 'Item appears in list',
  'item-disappears': 'Item disappears from list',
  'new-item': 'New item in list',
  'count-zero': 'Count reaches zero',
  'count-at-least': 'Count at least',
  'http-not-ok': 'HTTP not OK',
};
const FORM_KINDS = WATCH_CONDITION_KINDS.filter(k => k !== 'all' && k !== 'any');
const NEEDS_THRESHOLD = ['price-below', 'number-below', 'number-above'];
const NEEDS_TEXT = ['text-contains', 'text-lacks', 'text-equals', 'item-appears', 'item-disappears'];

export function WatchesCard() {
  const [watches, setWatches] = useState<WatchRecipe[]>([]);
  const [notices, setNotices] = useState<WatchNotice[]>([]);
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<WatchConditionKind>('price-below');
  const [threshold, setThreshold] = useState('');
  const [currency, setCurrency] = useState('');
  const [text, setText] = useState('');
  const [count, setCount] = useState('');
  const [extract, setExtract] = useState<WatchExtract | 'auto'>('auto');
  const [selector, setSelector] = useState('');
  const [windowHours, setWindowHours] = useState('');
  const [interval, setIntervalMinutes] = useState('60');
  const [days, setDays] = useState('7');
  const [maxRuns, setMaxRuns] = useState('100');
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [legacy, setLegacy] = useState<LegacyWatchPlan | null>(null);

  const reload = useCallback(() => {
    void listWatches()
      .then(setWatches)
      .catch(() => undefined);
    void listWatchNotices()
      .then(setNotices)
      .catch(() => undefined);
    // Counts preview only: quarantined email-keyed partitions, nothing moves.
    void askWorker('legacy-preview')
      .then(result => {
        if (result.ok && result.legacy) setLegacy(result.legacy);
      })
      .catch(() => undefined);
  }, []);
  useEffect(reload, [reload]);

  const input: WatchInput = {
    name,
    url,
    condition: {
      kind,
      threshold: Number(threshold),
      currency: currency.trim() || undefined,
      text,
      count: Number(count),
    },
    intervalMinutes: Number(interval),
    lifetimeDays: Number(days),
    maxRuns: Number(maxRuns),
    extract,
    selector: selector || undefined,
    windowHours: windowHours ? Number(windowHours) : undefined,
  };
  const valid = validateWatchInput(input);

  const atCap = watches.length >= WATCH_MAX_COUNT;

  const create = () => {
    // First synchronous call in the click gesture; create either way —
    // denied permission still leaves persistent in-panel notices.
    const perm = requestOptionalPermissions(['notifications']);
    void (async () => {
      await perm;
      if (!valid.ok) {
        setError(valid.error);
        return;
      }
      if (atCap) {
        setError(`Already ${WATCH_MAX_COUNT} watches (the limit); delete one first. Nothing was removed.`);
        return;
      }
      setError(null);
      const result = await askWorker('create', { input: valid.input });
      if (!result.ok) setError(result.error ?? 'Could not create the watch.');
      else {
        setName('');
        setUrl('');
      }
      reload();
    })();
  };

  const pause = async (watch: WatchRecipe) => {
    const result = await askWorker('pause', { id: watch.id });
    setError(result.ok ? null : (result.error ?? 'Could not pause the watch.'));
    reload();
  };
  const resume = async (watch: WatchRecipe) => {
    const result = await askWorker('resume', { id: watch.id });
    setError(result.ok ? null : (result.error ?? 'Could not resume the watch.'));
    reload();
  };
  const checkNow = async (watch: WatchRecipe) => {
    const result = await askWorker('check', { id: watch.id });
    if (result.rateLimited)
      setError(
        `"${watch.name}" was just checked; manual checks are limited to one per minute (retry in ${Math.ceil((result.retryAfterMs ?? 0) / 1000)}s). Scheduled checks are unaffected.`,
      );
    else setError(result.ok ? null : (result.error ?? 'Check failed.'));
    reload();
  };
  const deleteWatch = async (watch: WatchRecipe) => {
    const result = await askWorker('delete', { id: watch.id });
    setConfirmDeleteId(null);
    setError(result.ok ? null : (result.error ?? 'Could not delete the watch.'));
    reload();
  };

  const field = 'rounded border border-nb-border bg-transparent px-2 py-1 text-sm';
  const unread = notices.filter(n => !n.read).length;
  return (
    <SettingsCard
      title="Watches"
      description="Bounded read-only monitoring you create (or ask in chat). Static fetch, no JavaScript/sign-in pages; runs while Chrome is open. On-device extraction, no model, never writes/submits/purchases. Alerts land in the panel inbox always; desktop notifications need the notifications permission. Missed intervals while Chrome is closed are not replayed — the next check runs when Chrome/worker next wakes."
      className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2 text-xs opacity-80">
        <span>
          Desktop notifications: {typeof Notification !== 'undefined' ? Notification.permission : 'unknown'} — inbox
          alerts work either way.
        </span>
        <Button
          variant="ghost"
          onClick={() => {
            const perm = requestOptionalPermissions(['notifications']);
            void (async () => {
              const granted = await perm;
              if (granted && chrome.notifications) {
                const shown = await chrome.notifications
                  .create('lumatrail-test-alert', {
                    type: 'basic',
                    iconUrl: chrome.runtime.getURL('/icon-128.png'),
                    title: 'LumaTrail test alert',
                    message: 'Desktop notifications work. Watch alerts also stay in the panel inbox.',
                  })
                  .then(() => true)
                  .catch(() => false);
                setError(
                  shown
                    ? null
                    : 'The browser did not accept the test notification — alerts will stay in the panel inbox.',
                );
              } else setError('Notifications permission not granted — alerts will stay in the panel inbox only.');
            })();
          }}>
          Test alert
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        <input className={field} placeholder="Name" value={name} onChange={e => setName(e.target.value)} />
        <input
          className={`${field} min-w-56 flex-1`}
          placeholder="https://example.com/product"
          value={url}
          onChange={e => setUrl(e.target.value)}
        />
        <select className={field} value={kind} onChange={e => setKind(e.target.value as WatchConditionKind)}>
          {FORM_KINDS.map(k => (
            <option key={k} value={k}>
              {KIND_LABELS[k] ?? k}
            </option>
          ))}
        </select>
        {NEEDS_THRESHOLD.includes(kind) ? (
          <input
            className={field}
            placeholder="Threshold"
            inputMode="decimal"
            value={threshold}
            onChange={e => setThreshold(e.target.value)}
          />
        ) : null}
        {kind === 'price-below' ? (
          <input
            className={`${field} w-24`}
            placeholder="Currency (INR)"
            aria-label="Currency, required for price watches"
            maxLength={3}
            value={currency}
            onChange={e => setCurrency(e.target.value.toUpperCase())}
          />
        ) : null}
        {NEEDS_TEXT.includes(kind) ? (
          <input className={field} placeholder="Text" value={text} onChange={e => setText(e.target.value)} />
        ) : null}
        {kind === 'count-at-least' ? (
          <input
            className={field}
            placeholder="Count"
            inputMode="numeric"
            value={count}
            onChange={e => setCount(e.target.value)}
          />
        ) : null}
        <select className={field} value={extract} onChange={e => setExtract(e.target.value as WatchExtract | 'auto')}>
          {['auto', 'price', 'number', 'text', 'list', 'value', 'http-status'].map(x => (
            <option key={x} value={x}>
              extract: {x}
            </option>
          ))}
        </select>
        <input
          className={field}
          placeholder="Selector (optional, e.g. .price or json-ld:offers.availability)"
          value={selector}
          onChange={e => setSelector(e.target.value)}
        />
        {kind === 'count-zero' ? (
          <label className="text-xs">
            after{' '}
            <input
              className={`${field} w-16`}
              type="number"
              min={1}
              max={720}
              value={windowHours}
              onChange={e => setWindowHours(e.target.value)}
            />{' '}
            h
          </label>
        ) : null}
        <label className="text-xs">
          Every{' '}
          <input
            className={`${field} w-20`}
            type="number"
            min={WATCH_MIN_INTERVAL_MINUTES}
            value={interval}
            onChange={e => setIntervalMinutes(e.target.value)}
          />{' '}
          min
        </label>
        <label className="text-xs">
          For{' '}
          <input
            className={`${field} w-16`}
            type="number"
            min={1}
            max={30}
            value={days}
            onChange={e => setDays(e.target.value)}
          />{' '}
          days
        </label>
        <label className="text-xs">
          Max{' '}
          <input
            className={`${field} w-20`}
            type="number"
            min={1}
            max={500}
            value={maxRuns}
            onChange={e => setMaxRuns(e.target.value)}
          />{' '}
          checks
        </label>
      </div>
      {valid.ok ? (
        <Notice>
          {watchConsentScope(valid.input)}{' '}
          <strong>
            Creating now: first check immediately, then{' '}
            {watchNextCheckLabel(Date.now() + valid.input.intervalMinutes * 60_000)}.
          </strong>
        </Notice>
      ) : null}
      {error ? <Notice tone="error">{error}</Notice> : null}
      <div className="flex items-center gap-2">
        <Button onClick={create} disabled={atCap}>
          Create watch
        </Button>
        <span className="text-xs opacity-70">
          {watches.length}/{WATCH_MAX_COUNT} watches
          {atCap
            ? ' — limit reached; delete one before creating another (watches are never removed automatically).'
            : watches.length >= WATCH_MAX_COUNT - 2
              ? ' — near the limit.'
              : ''}
        </span>
      </div>
      {legacy && legacy.partitions > 0 ? (
        <div className="rounded border border-amber-300 p-2 text-sm dark:border-amber-800">
          <p>Sealed earlier watches/alerts are held on this device and never run. {SEALED_LEGACY_MESSAGE}</p>
        </div>
      ) : null}
      {notices.length ? (
        <div className="rounded border border-nb-border/60 p-2 text-sm">
          <div className="flex items-center gap-2">
            <strong>Pending alerts{unread ? ` (${unread} unread)` : ''}</strong>
            <span className="flex-1" />
            <Button
              variant="ghost"
              onClick={() =>
                void askWorker('clear-notices').then(result => {
                  setError(result.ok ? null : (result.error ?? 'Could not clear alerts.'));
                  reload();
                })
              }>
              Clear
            </Button>
          </div>
          {[...notices]
            .reverse()
            .slice(0, 10)
            .map(n => (
              <div key={n.id} className="text-xs opacity-80">
                {new Date(n.at).toLocaleString()} — {n.watchName} ({n.kind}): {n.detail}
              </div>
            ))}
        </div>
      ) : null}
      {watches.map(watch => (
        <div key={watch.id} className="rounded border border-nb-border/60 p-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <strong>{watch.name}</strong>
            <span className="text-xs opacity-70">
              {watch.state}
              {watch.pauseReason ? ` (${watch.pauseReason})` : ''} · {watchConditionLabel(watch.condition)} ·{' '}
              {watch.runs}/{watch.maxRuns} checks · every {watch.intervalMinutes} min · expires{' '}
              {new Date(watch.expiresAt).toLocaleDateString()}
              {watch.state === 'paused' ? ' · no next check while paused' : ''}
              {watch.state === 'active' && watch.nextRunAt
                ? watch.nextRunAt < Date.now()
                  ? ` · next check overdue (was ${new Date(watch.nextRunAt).toLocaleString()}) — runs when Chrome/worker next wakes; missed intervals are not replayed`
                  : ` · next check ${new Date(watch.nextRunAt).toLocaleString()}`
                : ''}
              {watch.lastStatus ? ` · last ${watch.lastStatus}${watch.lastValue ? ` (${watch.lastValue})` : ''}` : ''}
              {watch.schedulingError ? ` · ${watch.schedulingError}` : ''}
              {watch.consecutiveFailures ? ` · ${watch.consecutiveFailures} failure(s) in a row` : ''}
            </span>
            <span className="flex-1" />
            {watch.state === 'active' ? (
              <Button variant="ghost" onClick={() => void pause(watch)}>
                Pause
              </Button>
            ) : watch.state === 'paused' ? (
              <Button variant="ghost" onClick={() => void resume(watch)}>
                {watch.pauseReason === 'product-changed' && watch.pendingProduct
                  ? `Resume for “${watch.pendingProduct}”`
                  : 'Resume'}
              </Button>
            ) : null}
            {watch.state === 'active' ? (
              <Button variant="ghost" onClick={() => void checkNow(watch)}>
                Check now
              </Button>
            ) : null}
            {confirmDeleteId === watch.id ? (
              <>
                <span className="text-xs">Delete “{watch.name}” and its history?</span>
                <Button variant="danger" onClick={() => void deleteWatch(watch)}>
                  Confirm delete
                </Button>
                <Button variant="ghost" onClick={() => setConfirmDeleteId(null)}>
                  Keep
                </Button>
              </>
            ) : (
              <Button variant="danger" onClick={() => setConfirmDeleteId(watch.id)}>
                Delete
              </Button>
            )}
          </div>
          <div className="truncate text-xs opacity-70">{watch.url}</div>
          {watch.history
            .slice(-5)
            .reverse()
            .map((entry, i) => (
              <div key={i} className="text-xs opacity-80">
                {new Date(entry.at).toLocaleString()} — {entry.status}: {entry.detail}
              </div>
            ))}
        </div>
      ))}
    </SettingsCard>
  );
}
