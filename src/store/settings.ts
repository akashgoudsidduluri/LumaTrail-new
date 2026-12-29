// Settings and provider configurations in chrome.storage.local; API keys default to chrome.storage.session
// (.31 P2-02, profile-wide only by explicit choice). Keys are never exported and never logged.
import type { ProviderKind } from '../llm/providers';
import { resolveProfile } from '../llm/profiles';
import type { LearntFacts } from '../llm/profiles';
import { MAX_CONTEXT_WINDOW, MIN_CONTEXT_WINDOW } from '../llm/catalogue';
import type { ReasoningEffort, ReasoningSupport } from '../llm/catalogue';
import { createStorage } from './storage';
import type { Storage } from './storage';
import { currentPrincipal, ensurePrincipal, isLocalPrincipal, peekPrincipal } from './principal';
import type { LivePair, ModelRef, PermissionMode } from './types';

export type UiLanguage = 'auto' | 'en' | 'zh_CN' | 'zh_TW';
export type Theme = 'system' | 'light' | 'dark';

export interface Settings {
  defaultMode: PermissionMode;
  defaultModel: ModelRef | null;
  /** The effort for new conversations on a model that reasons; the latest choice in a picker. */
  reasoning: ReasoningEffort;
  turnCap: number;
  /** Segmented continuation segments (1 = baseline single segment; max 3). >1 counts assisted. */
  maxSegments: number;
  /** Custom instructions; at most CUSTOM_INSTRUCTIONS_MAX characters reach the prompt. */
  customInstructions: string;
  theme: Theme;
  uiLanguage: UiLanguage;
  /** 'auto': answer in the language of the user's message. */
  responseLanguage: string;
  /** The voice model for voice input, from an OpenAI or Gemini provider; null until one is chosen. */
  voiceModel: ModelRef | null;
  /** The language spoken for voice input, as a BCP 47 tag; 'auto' lets the voice model detect it. */
  dictationLanguage: string;
  /** The first-use notice for Auto mode was shown. */
  autoNoticeShown: boolean;
  /** What to do with the tabs the agent opened when a conversation ends. */
  agentTabsOnEnd: 'ask' | 'close' | 'keep';
  onboarded: boolean;
  /** The anonymous daily ping that counts active users. */
  analyticsPing: boolean;
  /** The daily usage counts. */
  analyticsStats: boolean;
  /** A glowing border on the pages a working run acts on. */
  pageBorder: boolean;
  /** Allow screenshots to be sent to a remote (non-localhost) model. Off by default. */
  allowRemoteScreenshots: boolean;
  /**
   * The user's name / how to address them, typed by the user in Settings.
   * Stored locally only; sent to a model only when the run's consent grant
   * includes the 'profile' category. Never inferred from chat or pages.
   * Empty means no profile name.
   */
  profileName: string;
  /** Principal owning profileName/customInstructions (.30.9). Absent
   *  on legacy settings: visible to the local principal only. */
  profileOwner?: string;
  /** Per-principal profile fields (.30.9): each principal keeps its
   *  own name/instructions; switching never overwrites another's. */
  profileByOwner?: Record<string, { profileName: string; customInstructions: string }>;
}

export const DEFAULT_SETTINGS: Settings = {
  defaultMode: 'ask',
  defaultModel: null,
  reasoning: 'medium',
  turnCap: 30,
  maxSegments: 3,
  customInstructions: '',
  theme: 'system',
  uiLanguage: 'auto',
  responseLanguage: 'auto',
  voiceModel: null,
  dictationLanguage: 'auto',
  autoNoticeShown: false,
  agentTabsOnEnd: 'ask',
  onboarded: false,
  analyticsPing: false,
  analyticsStats: false,
  pageBorder: true,
  allowRemoteScreenshots: false,
  profileName: '',
};

/** Stored settings over the defaults, so a field added later has its default. */
export function mergeSettings(stored: unknown): Settings {
  // LumaTrail hard-disables analytics: stored values can never re-enable it.
  const merged = {
    ...DEFAULT_SETTINGS,
    ...(stored && typeof stored === 'object' ? (stored as Partial<Settings>) : {}),
    analyticsPing: false,
    analyticsStats: false,
  };
  // A malformed stored profile name reads as no name, never as something sent.
  if (typeof merged.profileName !== 'string') merged.profileName = '';
  if (typeof merged.customInstructions !== 'string') merged.customInstructions = '';
  if (typeof merged.profileOwner !== 'string' || !merged.profileOwner) delete merged.profileOwner;
  if (merged.profileByOwner && typeof merged.profileByOwner === 'object') {
    const clean: Record<string, { profileName: string; customInstructions: string }> = {};
    for (const [owner, entry] of Object.entries(merged.profileByOwner).slice(0, 20)) {
      if (!entry || typeof entry !== 'object') continue;
      clean[owner] = {
        profileName: typeof entry.profileName === 'string' ? entry.profileName : '',
        customInstructions: typeof entry.customInstructions === 'string' ? entry.customInstructions : '',
      };
    }
    merged.profileByOwner = clean;
  } else delete merged.profileByOwner;
  merged.maxSegments = Math.max(1, Math.min(3, Math.floor(Number(merged.maxSegments) || 3)));
  return merged;
}

const rawSettingsStorage = createStorage<Settings>('nb.settings', DEFAULT_SETTINGS, {
  liveUpdate: true,
  merge: mergeSettings,
});

/**
 * Principal-scoped profile (.30.9): profileName/customInstructions
 * belong to the principal who set them. Another principal reads them
 * blank, and their unrelated settings writes preserve the owner's
 * stored profile instead of overwriting or inheriting it. Legacy
 * unowned profile fields are visible to the local principal only.
 */
function profileVisibleTo(settings: Settings, principal: string): boolean {
  if (settings.profileOwner) return settings.profileOwner === principal;
  return isLocalPrincipal(principal);
}

function scopedSettings(settings: Settings, principal: string): Settings {
  const own = settings.profileByOwner?.[principal];
  if (own) return { ...settings, profileName: own.profileName, customInstructions: own.customInstructions };
  if (profileVisibleTo(settings, principal)) return settings;
  return { ...settings, profileName: '', customInstructions: '' };
}

let lastKnownPrincipal = '';
let scopedListeners: Array<() => void> = [];
// Snapshot identity cache (.30.9): useSyncExternalStore requires a
// stable getSnapshot result between changes.
let snapshotCache: { raw: Settings; principal: string; scoped: Settings } | null = null;
const emitScoped = () => scopedListeners.forEach(listener => listener());

async function refreshScopedPrincipal(): Promise<string> {
  lastKnownPrincipal = await peekPrincipal().catch(() => lastKnownPrincipal);
  return lastKnownPrincipal;
}

rawSettingsStorage.subscribe(() => {
  void refreshScopedPrincipal().then(emitScoped);
});
try {
  globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if ('lt.sync.v1' in changes || 'lt.localPrincipal.v1' in changes) void refreshScopedPrincipal().then(emitScoped);
  });
} catch {
  /* no chrome.storage (unit tests) */
}
void refreshScopedPrincipal();

export const settingsStorage: Storage<Settings> = {
  async get() {
    const [raw, principal] = await Promise.all([rawSettingsStorage.get(), refreshScopedPrincipal()]);
    return scopedSettings(raw, principal);
  },
  async set(value) {
    const raw = await rawSettingsStorage.get();
    const principal = await currentPrincipal();
    lastKnownPrincipal = principal;
    const scopedPrevious = scopedSettings(raw, principal);
    const next =
      typeof value === 'function'
        ? await (value as (previous: Settings) => Settings | Promise<Settings>)(scopedPrevious)
        : value;
    const profileChanged =
      next.profileName !== scopedPrevious.profileName || next.customInstructions !== scopedPrevious.customInstructions;
    // Writing a profile is record creation (.30.11): ensure an exact
    // local partition. Non-profile settings writes never mint.
    const owner = profileChanged ? await ensurePrincipal() : principal;
    if (profileChanged) lastKnownPrincipal = owner;
    const toStore: Settings = profileChanged
      ? {
          ...next,
          profileOwner: owner,
          profileByOwner: {
            ...raw.profileByOwner,
            [owner]: { profileName: next.profileName, customInstructions: next.customInstructions },
          },
        }
      : {
          // Preserve every principal's stored profile untouched.
          ...next,
          profileName: raw.profileName,
          customInstructions: raw.customInstructions,
          profileOwner: raw.profileOwner,
          profileByOwner: raw.profileByOwner,
        };
    await rawSettingsStorage.set(toStore);
    emitScoped();
  },
  getSnapshot() {
    const raw = rawSettingsStorage.getSnapshot();
    if (!raw) return null;
    const principal = lastKnownPrincipal;
    if (snapshotCache && snapshotCache.raw === raw && snapshotCache.principal === principal)
      return snapshotCache.scoped;
    // Fail closed until the principal is known.
    const scoped = !principal ? { ...raw, profileName: '', customInstructions: '' } : scopedSettings(raw, principal);
    snapshotCache = { raw, principal, scoped };
    return scoped;
  },
  subscribe(listener) {
    scopedListeners = [...scopedListeners, listener];
    void refreshScopedPrincipal().then(emitScoped);
    return () => {
      scopedListeners = scopedListeners.filter(l => l !== listener);
    };
  },
};

export type { ProviderKind };

/** Overrides of a model's profile; Settings sets the window of the default model, and the checks set the others. */
export interface ProfileOverrides {
  contextWindow?: number;
  maxOutput?: number;
  vision?: boolean;
}

export interface ModelEntry {
  name: string;
  overrides?: ProfileOverrides;
  /** Detected from a local server: the window when it is the one the server loaded, else only a lower bound. */
  detectedContext?: number;
  /** Whether `detectedContext` is the window the server has loaded. */
  detectedLoaded?: boolean;
  /** Test models found no tool calling; the model cannot be chosen for the agent. */
  noToolCalling?: boolean;
  /** What the model's API said at the last test; replaced whole at each test. */
  fromApi?: LearntFacts;
  /** What a probe or a run's fallback found; a field changes only with a new answer. */
  tested?: LearntFacts;
  /** An older version's probe value, read once as `tested` and not written again. */
  reasoningSupport?: ReasoningSupport;
}

/**
 * The two records of what was learnt about a model, with an older version's `reasoningSupport` read as `tested`:
 * `none` as "reasons: no", `optional` as "reasons", since that probe never proved None.
 */
export function learnt(model: ModelEntry): { fromApi?: LearntFacts; tested?: LearntFacts } {
  const legacy =
    model.reasoningSupport && model.tested?.reasons === undefined
      ? { reasons: model.reasoningSupport !== 'none', at: '' }
      : undefined;
  const tested = legacy ? { ...legacy, ...model.tested } : model.tested;
  return { ...(model.fromApi ? { fromApi: model.fromApi } : {}), ...(tested ? { tested } : {}) };
}

export interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  name: string;
  baseUrl?: string;
  models: ModelEntry[];
}

export const providersStorage = createStorage<ProviderConfig[]>('nb.providers', [], { liveUpdate: true });

/**
 * API keys by provider id (.31 P2-02). Never exported, never logged,
 * never sent anywhere but to their provider. Scope is explicit:
 * - 'session' (default for every new save): chrome.storage.session,
 *   cleared when Chrome closes; not kept across sign-out/restart.
 * - 'profile': chrome.storage.local ('nb.keys', the legacy store),
 *   profile-wide — it stays after LumaTrail sign-out and is usable
 *   by any LumaTrail account in this Chrome profile until removed
 *   or moved into the vault. Only an explicit choice saves here.
 * The vault remains the encrypted option.
 */
export const keysStorage = createStorage<Record<string, string>>('nb.keys', {}, { liveUpdate: true });
export const sessionKeysStorage = createStorage<Record<string, string>>(
  'nb.keys.session',
  {},
  {
    area: 'session',
    liveUpdate: true,
  },
);
export type KeyScope = 'session' | 'profile';
export const DEFAULT_KEY_SCOPE: KeyScope = 'session';

export async function providerKeys(): Promise<Record<string, string>> {
  const [profile, session] = await Promise.all([keysStorage.get(), sessionKeysStorage.get()]);
  return { ...profile, ...session };
}
export async function keyScopeOf(providerId: string): Promise<KeyScope | null> {
  const [profile, session] = await Promise.all([keysStorage.get(), sessionKeysStorage.get()]);
  if (session[providerId]) return 'session';
  if (profile[providerId]) return 'profile';
  return null;
}
/** Save in exactly one plain scope (default session); removes the other plain copy. */
export async function saveProviderKey(
  providerId: string,
  key: string,
  scope: KeyScope = DEFAULT_KEY_SCOPE,
): Promise<void> {
  const target = scope === 'session' ? sessionKeysStorage : keysStorage;
  const other = scope === 'session' ? keysStorage : sessionKeysStorage;
  await target.set(k => ({ ...k, [providerId]: key }));
  await other.set(({ [providerId]: _removed, ...rest }) => rest);
}
export async function removeProviderKey(providerId: string): Promise<void> {
  await Promise.all([
    keysStorage.set(({ [providerId]: _a, ...rest }) => rest),
    sessionKeysStorage.set(({ [providerId]: _b, ...rest }) => rest),
  ]);
}

export const LOCAL_KINDS: ReadonlySet<ProviderKind> = new Set(['ollama', 'lmstudio']);

/**
 * A provider with a new base URL. What was learnt about its models describes the old server, so the detected window,
 * the tool-calling mark and the reasoning probe's value are cleared.
 */
export function withBaseUrl(provider: ProviderConfig, baseUrl: string): ProviderConfig {
  if ((provider.baseUrl ?? '') === baseUrl) return provider;
  return {
    ...provider,
    baseUrl,
    models: provider.models.map(({ name, overrides }) => ({ name, ...(overrides ? { overrides } : {}) })),
  };
}

/**
 * Keeps facts a run learnt about a model in its `tested` record, unless the provider's base URL changed since, since
 * they describe the server the run talked to. A window the provider stated below the number the user set replaces that
 * number, in the same write: the provider's own word wins.
 */
export async function learnFacts(
  providerId: string,
  baseUrl: string | undefined,
  modelName: string,
  facts: Omit<LearntFacts, 'at'>,
): Promise<void> {
  await providersStorage.set(list =>
    list.map(p =>
      p.id !== providerId || (p.baseUrl ?? '') !== (baseUrl ?? '')
        ? p
        : {
            ...p,
            models: p.models.map(m => {
              if (m.name !== modelName) return m;
              const learnt = { ...m, tested: { ...m.tested, ...facts, at: new Date().toISOString() } };
              const set = m.overrides?.contextWindow;
              if (!facts.contextWindow || !set || facts.contextWindow >= set) return learnt;
              const overrides: ProfileOverrides = { ...m.overrides };
              delete overrides.contextWindow;
              if (Object.keys(overrides).length) return { ...learnt, overrides };
              delete (learnt as ModelEntry).overrides;
              return learnt;
            }),
          },
    ),
  );
}

/** A live conversation's pair in `chrome.storage.session`; only the worker writes it. */
export const liveKey = (conversationId: string) => `nb.live.${conversationId}`;

export async function getLive(conversationId: string): Promise<LivePair | undefined> {
  const key = liveKey(conversationId);
  return (await chrome.storage.session.get(key))[key] as LivePair | undefined;
}

export async function setLive(conversationId: string, pair: LivePair): Promise<void> {
  await chrome.storage.session.set({ [liveKey(conversationId)]: pair });
}

export async function removeLive(conversationId: string): Promise<void> {
  await chrome.storage.session.remove(liveKey(conversationId));
}

export function findProvider(providers: ProviderConfig[], id: string): ProviderConfig | null {
  return providers.find(p => p.id === id) ?? null;
}

export function findModel(
  providers: ProviderConfig[],
  ref: ModelRef | null | undefined,
): { provider: ProviderConfig; model: ModelEntry } | null {
  if (!ref) return null;
  const provider = providers.find(p => p.id === ref.providerId);
  const model = provider?.models.find(m => m.name === ref.model);
  return provider && model ? { provider, model } : null;
}

/**
 * The model a conversation uses: the first of `wanted` that is configured and passed the tool test, else the first
 * such model. Null only when there is none. The panel's picker follows the same rule.
 */
export function usableModel(
  providers: ProviderConfig[],
  ...wanted: Array<ModelRef | null | undefined>
): ModelRef | null {
  for (const ref of wanted) {
    const found = findModel(providers, ref);
    if (found && !found.model.noToolCalling) return { providerId: found.provider.id, model: found.model.name };
  }
  for (const p of providers) {
    const m = p.models.find(x => !x.noToolCalling);
    if (m) return { providerId: p.id, model: m.name };
  }
  return null;
}

/** Whether a configured model reasons: what Test models learnt, else the catalogue. */
export function capabilityOf(
  providers: ProviderConfig[],
  ref: ModelRef | null | undefined,
): ReasoningSupport | undefined {
  const found = findModel(providers, ref);
  if (!found) return undefined;
  return resolveProfile({
    kind: found.provider.kind,
    modelName: found.model.name,
    baseUrl: found.provider.baseUrl,
    ...learnt(found.model),
  }).reasoning;
}

/**
 * The window a configured model runs at when the user sets none, which Settings shows as "Auto (N)": the profile
 * resolved without the user's window, from what was learnt, the model's API, the catalogue and the local server.
 */
export function autoWindow(providers: ProviderConfig[], ref: ModelRef | null | undefined): number | undefined {
  const found = findModel(providers, ref);
  if (!found) return undefined;
  const overrides: ProfileOverrides = { ...found.model.overrides };
  delete overrides.contextWindow;
  return resolveProfile({
    kind: found.provider.kind,
    modelName: found.model.name,
    baseUrl: found.provider.baseUrl,
    overrides,
    detectedContext: found.model.detectedContext,
    detectedLoaded: found.model.detectedLoaded,
    ...learnt(found.model),
  }).contextWindow;
}

/**
 * A window typed in Settings: null for an empty field (Auto), the number for a whole number of tokens in range, plain
 * or with a separator between groups of three digits (`200,000`, `200.000`, `200 000`), undefined for anything else,
 * which is not stored: a decimal such as `128000.5` is not read as digits.
 */
export function windowFromText(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (!/^(\d+|\d{1,3}([,.\s'_\u00a0\u202f]\d{3})+)$/.test(trimmed)) return undefined;
  const n = Number(trimmed.replace(/\D/g, ''));
  return n >= MIN_CONTEXT_WINDOW && n <= MAX_CONTEXT_WINDOW ? n : undefined;
}

/** Stores the user's window on a model's entry, or removes it (null) so the model runs at Auto. */
export async function setContextWindow(ref: ModelRef, contextWindow: number | null): Promise<void> {
  await providersStorage.set(list =>
    list.map(p =>
      p.id !== ref.providerId
        ? p
        : {
            ...p,
            models: p.models.map(m => {
              if (m.name !== ref.model) return m;
              const overrides: ProfileOverrides = { ...m.overrides };
              if (contextWindow === null) delete overrides.contextWindow;
              else overrides.contextWindow = contextWindow;
              const next: ModelEntry = { ...m, overrides };
              if (!Object.keys(overrides).length) delete next.overrides;
              return next;
            }),
          },
    ),
  );
}

/** A site's rule: one map, keyed with `siteOf`, one rule per site. */
export type SiteRule = 'allow' | 'ask' | 'block';

export interface SiteRuleEntry {
  rule: SiteRule;
  setAt: string;
}

export const siteRulesStorage = createStorage<Record<string, SiteRuleEntry>>('nb.siteRules', {}, { liveUpdate: true });

/**
 * The policy for a classified write: a site's rule decides, otherwise the mode. A pure function of two values.
 */
export function decideWrite(mode: PermissionMode, rule: 'allow' | 'ask' | undefined): 'run' | 'ask' {
  if (rule) return rule === 'allow' ? 'run' : 'ask';
  return mode === 'auto' ? 'run' : 'ask';
}
