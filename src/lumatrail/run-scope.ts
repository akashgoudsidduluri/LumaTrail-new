/**
 * Run scope + provider-consent enforcement (Specification §2–§4, Acceptance P1/B3).
 *
 * The host records what the run is scoped to, from the user's consent decision (provider-consent.ts): — task, provider/model, recipient origin, data classes,
 * screenshot scope, budget, expiry, and the site origins it starts on — and grants consent for exactly that. Before
 * every model call the current provider configuration is re-checked against the grant: a changed endpoint, a removed
 * provider/model, widened data scope, a screenshot the grant does not cover, or an expired grant refuses the call
 * instead of silently falling back. Writes on origins outside the scope are prompted (see the confirmation gate).
 *
 * Pure module: the host supplies the current configuration; no storage or network here.
 */
import {
  assertConsentCovers,
  assertNoSilentFallback,
  ConsentRequiredError,
  createProviderGrant,
  recipientOrigin,
} from './provider-consent';
import type { DataClass, ProviderGrant } from './provider-consent';

export interface RunScope {
  runId: string;
  /** Short task label (conversation title or first instruction, truncated by the host). */
  task: string;
  providerId: string;
  model: string;
  /** Recipient origin only — no credentials, path or query. */
  origin: string;
  /** True for localhost/Ollama/LM Studio endpoints: data stays on this machine. */
  local: boolean;
  dataClasses: readonly DataClass[];
  screenshotsAllowed: boolean;
  budget: { turnCap: number; maxToolCalls: number; maxWallClockMs: number };
  startedAt: number;
  expiresAt: number;
  /** Site origins the run started on, plus origins where the user approved a write during the run. */
  origins: ReadonlySet<string>;
}

export interface CreateRunScopeOptions {
  runId: string;
  task: string;
  providerId: string;
  model: string;
  kind?: string;
  baseUrl: string;
  local: boolean;
  dataClasses?: readonly DataClass[];
  screenshotsAllowed: boolean;
  budget?: Partial<RunScope['budget']>;
  /** Site origins of the conversation's tabs at run start. */
  initialOrigins?: readonly string[];
  now?: number;
  /** Grant/scope lifetime; hand-overs pause the budget clock, so this is generous. Default 30 minutes. */
  ttlMs?: number;
}

/** Least privilege: only the categories a run cannot work without. Attachments, prior history and screenshots are explicit opt-ins on the consent card, never part of a default grant. */
export const RUN_DATA_CLASSES: readonly DataClass[] = ['goal', 'messages', 'observations', 'tool-errors'];

export function createRunScope(options: CreateRunScopeOptions): { scope: RunScope; grant: ProviderGrant } {
  const now = options.now ?? Date.now();
  const expiresAt = now + (options.ttlMs ?? 30 * 60_000);
  const dataClasses = options.dataClasses ?? RUN_DATA_CLASSES;
  const scope: RunScope = Object.freeze({
    runId: options.runId,
    task: options.task.slice(0, 200),
    providerId: options.providerId,
    model: options.model,
    origin: recipientOrigin(options.baseUrl),
    local: options.local,
    dataClasses: Object.freeze([...dataClasses]),
    screenshotsAllowed: options.screenshotsAllowed,
    budget: Object.freeze({
      turnCap: options.budget?.turnCap ?? 30,
      maxToolCalls: options.budget?.maxToolCalls ?? 80,
      maxWallClockMs: options.budget?.maxWallClockMs ?? 420_000,
    }),
    startedAt: now,
    expiresAt,
    origins: new Set(options.initialOrigins ?? []),
  });
  const grant = createProviderGrant({
    providerId: options.providerId,
    model: options.model,
    kind: options.kind ?? '',
    baseUrl: options.baseUrl,
    decidedAt: now,
    dataClasses,
    screenshotsAllowed: options.screenshotsAllowed,
    expiresAt,
  });
  return { scope, grant };
}

/** What the host found when it re-read the provider configuration before a model call. */
export interface CurrentProvider {
  providerId: string;
  model: string;
  kind?: string;
  baseUrl: string;
}

export interface ModelCallCheck {
  /** Null when the chosen provider/model is no longer configured (removed mid-run). */
  current: CurrentProvider | null;
  /** The request carries a screenshot image. */
  screenshots: boolean;
  /** Current screenshot setting allows remote screenshots (host-computed, local models included). */
  screenshotsCurrentlyAllowed: boolean;
  dataClasses?: readonly DataClass[];
  now?: number;
}

/**
 * The dispatch-boundary check before a model call. Throws ConsentRequiredError (or SilentFallbackError) when the
 * call would go anywhere, or carry anything, outside the run's grant. Nothing is sent when this throws.
 */
export function assertModelCallInScope(scope: RunScope, grant: ProviderGrant, check: ModelCallCheck): void {
  const now = check.now ?? Date.now();
  if (!check.current) {
    throw new ConsentRequiredError(['provider-changed']);
  }
  assertNoSilentFallback(scope.providerId, check.current.providerId);
  if (check.current.model !== scope.model) {
    throw new ConsentRequiredError(['provider-changed']);
  }
  // Screenshot scope changed mid-run in either direction: the grant was for the scope shown at run start.
  if (check.screenshots && check.screenshotsCurrentlyAllowed !== scope.screenshotsAllowed) {
    throw new ConsentRequiredError(['screenshots-not-granted']);
  }
  assertConsentCovers(
    grant,
    {
      providerId: check.current.providerId,
      model: check.current.model,
      kind: check.current.kind ?? '',
      baseUrl: check.current.baseUrl,
      dataClasses: check.dataClasses ?? scope.dataClasses,
      screenshots: check.screenshots,
    },
    now,
  );
  if (now >= scope.expiresAt) throw new ConsentRequiredError(['grant-expired']);
}

/** Origin tracking for the confirmation gate's run-scope prompt. */
export class OriginScope {
  readonly #known: Set<string>;

  constructor(initialOrigins: readonly string[] = []) {
    this.#known = new Set(initialOrigins);
  }

  status(origin: string): 'known' | 'new' {
    return this.#known.has(origin) ? 'known' : 'new';
  }

  markApproved(origin: string): void {
    this.#known.add(origin);
  }

  known(): readonly string[] {
    return [...this.#known];
  }
}
