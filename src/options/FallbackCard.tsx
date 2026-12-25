// Settings -> Providers -> Model fallback + local usage (build .18).
// The user orders the chain; a fallback destination still needs its own
// provider consent (remembered exact grant or the panel card) before
// anything is sent to it. Usage below is local-only counts/tokens and
// estimates from prices entered here; no keys are stored in the ledger.
import { useCallback, useEffect, useState } from 'react';
import { Button, Notice, Select } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import { providersStorage } from '@src/store/settings';
import type { ProviderConfig } from '@src/store/settings';
import { useStorage } from '@src/ui/hooks';
import { clearUsageLedger, readFallbackConfig, readUsageLedger, writeFallbackConfig } from '@src/store/model-fallback';
import { summarizeUsage } from '@src/lumatrail/model-fallback';
import type { FallbackConfig, FallbackEntry, UsageRow } from '@src/lumatrail/model-fallback';

const EMPTY: ProviderConfig[] = [];

export function FallbackCard() {
  const providers = useStorage(providersStorage, EMPTY);
  const [config, setConfig] = useState<FallbackConfig>({ enabled: false, chain: [], timeoutMs: 0 });
  const [usage, setUsage] = useState<UsageRow[]>([]);
  const [pick, setPick] = useState('');
  const [msg, setMsg] = useState<string | null>(null);

  const refreshUsage = useCallback(() => void readUsageLedger().then(setUsage), []);
  useEffect(() => {
    void readFallbackConfig().then(setConfig);
    refreshUsage();
  }, [refreshUsage]);

  const choices = providers.flatMap(p =>
    p.models
      .filter(m => !m.noToolCalling)
      .map(m => ({ value: `${p.id}\0${m.name}`, label: `${p.name} · ${m.name}`, providerId: p.id, model: m.name })),
  );
  const labelFor = (e: FallbackEntry) =>
    choices.find(c => c.providerId === e.providerId && c.model === e.model)?.label ?? `${e.providerId} · ${e.model}`;

  async function save(next: FallbackConfig) {
    setConfig(await writeFallbackConfig(next));
    setMsg('Saved. Fallback applies from the next run.');
  }
  const move = (i: number, dir: -1 | 1) => {
    const chain = [...config.chain];
    const j = i + dir;
    if (j < 0 || j >= chain.length) return;
    [chain[i], chain[j]] = [chain[j], chain[i]];
    void save({ ...config, chain });
  };
  const setPrice = (i: number, field: 'priceInPer1M' | 'priceOutPer1M' | 'currency', value: string) => {
    const chain = config.chain.map((e, k) => {
      if (k !== i) return e;
      if (field === 'currency') return { ...e, currency: value.toUpperCase().slice(0, 3) || undefined };
      const n = value.trim() === '' ? undefined : Number(value);
      return { ...e, [field]: n !== undefined && Number.isFinite(n) && n >= 0 ? n : undefined };
    });
    setConfig({ ...config, chain });
  };

  const summary = summarizeUsage(usage);
  return (
    <SettingsCard
      title="Model fallback & usage"
      description="If the chosen model fails with a billing (402), rate-limit (429), server (5xx), network or timeout error before replying, LumaTrail may continue with the next model in this chain. Each fallback destination still needs its own provider consent — a remembered grant for that exact provider/model, or the consent card in the panel. A refused destination stops the chain; nothing is ever rerouted silently."
      className="flex flex-col gap-3">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={config.enabled}
          onChange={e => void save({ ...config, enabled: e.target.checked })}
        />
        Enable fallback chain
      </label>
      {config.chain.length ? (
        <ol className="flex flex-col gap-2">
          {config.chain.map((entry, i) => (
            <li key={`${entry.providerId}\0${entry.model}`} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-40">
                {i + 1}. {labelFor(entry)}
              </span>
              <Button variant="ghost" onClick={() => move(i, -1)} aria-label={`Move ${entry.model} up`}>
                ↑
              </Button>
              <Button variant="ghost" onClick={() => move(i, 1)} aria-label={`Move ${entry.model} down`}>
                ↓
              </Button>
              <Button
                variant="ghost"
                onClick={() => void save({ ...config, chain: config.chain.filter((_, k) => k !== i) })}>
                Remove
              </Button>
              <label className="flex items-center gap-1">
                $/1M in
                <input
                  className="w-20 rounded border px-1 py-0.5"
                  inputMode="decimal"
                  value={entry.priceInPer1M ?? ''}
                  onChange={e => setPrice(i, 'priceInPer1M', e.target.value)}
                  onBlur={() => void save(config)}
                />
              </label>
              <label className="flex items-center gap-1">
                $/1M out
                <input
                  className="w-20 rounded border px-1 py-0.5"
                  inputMode="decimal"
                  value={entry.priceOutPer1M ?? ''}
                  onChange={e => setPrice(i, 'priceOutPer1M', e.target.value)}
                  onBlur={() => void save(config)}
                />
              </label>
              <label className="flex items-center gap-1">
                Currency
                <input
                  className="w-16 rounded border px-1 py-0.5"
                  value={entry.currency ?? ''}
                  placeholder="USD"
                  onChange={e => setPrice(i, 'currency', e.target.value)}
                  onBlur={() => void save(config)}
                />
              </label>
            </li>
          ))}
        </ol>
      ) : (
        <p className="text-sm">No fallback models yet. Add models in the order they should be tried.</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Select aria-label="Add fallback model" value={pick} onChange={e => setPick(e.target.value)}>
          <option value="">Add a model…</option>
          {choices.map(c => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </Select>
        <Button
          onClick={() => {
            const choice = choices.find(c => c.value === pick);
            if (!choice) return;
            setPick('');
            void save({
              ...config,
              chain: [...config.chain, { providerId: choice.providerId, model: choice.model }],
            });
          }}>
          Add to chain
        </Button>
        <label className="flex items-center gap-1 text-sm">
          Per-attempt timeout (seconds, 0 = none)
          <input
            className="w-20 rounded border px-1 py-0.5"
            inputMode="numeric"
            value={config.timeoutMs ? Math.round(config.timeoutMs / 1000) : 0}
            onChange={e => {
              const sec = Number(e.target.value);
              setConfig({ ...config, timeoutMs: Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0 });
            }}
            onBlur={() => void save(config)}
          />
        </label>
      </div>
      <div className="flex flex-col gap-1 text-sm">
        <strong>Local usage</strong>
        <span>
          {summary.requests} requests · {summary.errors} errors · {summary.inputTokens.toLocaleString()} input /{' '}
          {summary.outputTokens.toLocaleString()} output tokens
          {Object.entries(summary.estCostByCurrency).map(([cur, cost]) => (
            <span key={cur}>
              {' '}
              · est. {cost.toFixed(4)} {cur} (your prices)
            </span>
          ))}
        </span>
        {usage.slice(-14).map(r => (
          <span key={`${r.day}\0${r.providerId}\0${r.model}\0${r.currency ?? ''}`}>
            {r.day} · {r.model}: {r.requests} req, {r.inputTokens.toLocaleString()} in /{' '}
            {r.outputTokens.toLocaleString()} out
            {r.estCost !== undefined ? ` · est. ${r.estCost.toFixed(4)} ${r.currency}` : ''}
          </span>
        ))}
        <div className="flex gap-2">
          <Button variant="ghost" onClick={refreshUsage}>
            Refresh usage
          </Button>
          <Button
            variant="ghost"
            onClick={() =>
              void clearUsageLedger().then(() => {
                setUsage([]);
                setMsg('Usage ledger cleared.');
              })
            }>
            Clear usage
          </Button>
        </div>
        <span>Stored only in this browser. No API keys, prompts or replies are recorded.</span>
      </div>
      {msg ? <Notice tone="ok">{msg}</Notice> : null}
    </SettingsCard>
  );
}
