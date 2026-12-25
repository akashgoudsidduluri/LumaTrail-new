// Settings → Data → Connectors (Stage 4): honest registry states.
// Nothing here is connected; calendar is availability-only by design and
// disabled until an OAuth client is configured; Gmail/Drive are roadmap.
import { SettingsCard } from './SettingsCard';
import { CONNECTOR_REGISTRY } from '@src/lumatrail/connectors';

export function ConnectorsCard() {
  return (
    <SettingsCard
      title="Connectors"
      description="Each connector needs its own consent with exact scopes; a model approval never covers a connector. Nothing below is connected in this build."
      className="flex flex-col gap-3">
      <ul className="flex flex-col gap-2">
        {CONNECTOR_REGISTRY.map(c => (
          <li key={c.id} className="rounded-lg border border-nb-border px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{c.name}</span>
              <span className="text-sm text-nb-muted">
                {c.state === 'disabled-no-oauth-client'
                  ? 'Disabled — no OAuth client configured'
                  : 'Roadmap — not implemented'}
              </span>
            </div>
            <p className="text-sm">{c.purpose}</p>
            <p className="text-sm text-nb-muted">
              Scopes it may ever request: {c.scopes.join(', ')}. Never: {c.never.join('; ')}.
            </p>
            <p className="text-sm text-nb-muted">{c.disabledReason}</p>
          </li>
        ))}
      </ul>
    </SettingsCard>
  );
}
