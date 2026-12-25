// Resolves a conversation's live model and effort to a callable model and its profile, from the stored providers and
// keys. The key leaves storage only to build the provider client.
import { createModel, detectContext, makePair, resolveProfile } from '@src/llm';
import {
  capabilityOf,
  findModel,
  getLive,
  learnFacts,
  learnt,
  LOCAL_KINDS,
  providersStorage,
  settingsStorage,
  usableModel,
} from '@src/store/settings';
import type { LivePair } from '@src/store/types';
import type { ResolvedModel } from '@src/agent/run';
import { resolveProviderKey } from '@src/store/vault';

export class ModelUnavailable extends Error {}

/**
 * The endpoint a provider actually sends to, with the kind's default filled in: the recipient the run's consent
 * grant binds to. An openai-compatible provider without an address has no recipient — the raw value is returned and
 * consent creation refuses it rather than guessing.
 */
export function effectiveBaseUrl(kind: string, baseUrl?: string): string {
  const configured = baseUrl?.trim().replace(/\/+$/, '');
  if (kind === 'bedrock') return `https://bedrock-runtime.${(configured || 'us-east-1').toLowerCase()}.amazonaws.com`;
  // OpenRouter's address is fixed; the card has no field for it.
  if (kind === 'openrouter') return 'https://openrouter.ai/api/v1';
  if (kind === 'ollama' || kind === 'lmstudio') {
    const url = configured || (kind === 'ollama' ? 'http://localhost:11434' : 'http://localhost:1234');
    return url.endsWith('/v1') ? url : `${url}/v1`;
  }
  if (configured) return configured;
  const known: Record<string, string> = {
    anthropic: 'https://api.anthropic.com/v1',
    openai: 'https://api.openai.com/v1',
    gemini: 'https://generativelanguage.googleapis.com/v1beta',
    google: 'https://generativelanguage.googleapis.com/v1beta',
  };
  // An openai-compatible provider without an address has no recipient: the
  // empty value makes consent refuse rather than guess one.
  return known[kind] ?? '';
}

/**
 * The model and effort a run uses: the conversation's live pair, or one made from the settings when there is none. A
 * model no longer configured falls back as the panel's picker does, keeping the pair's effort. Null when no model is
 * configured. The key is read first, so a pair written after the call does not reach it.
 */
export async function livePair(conversationId: string | null): Promise<LivePair | null> {
  const [stored, settings, providers] = await Promise.all([
    conversationId ? getLive(conversationId) : undefined,
    settingsStorage.get(),
    providersStorage.get(),
  ]);
  // LumaTrail: no silent fallback. A chosen model that was removed stays chosen here, so
  // resolveModel refuses with a clear error instead of redirecting to another provider.
  const chosen = stored?.model ?? settings.defaultModel;
  if (chosen) {
    return stored
      ? { model: chosen, reasoning: stored.reasoning }
      : makePair(chosen, settings.reasoning, capabilityOf(providers, chosen));
  }
  const model = usableModel(providers);
  if (!model) return null;
  return makePair(model, settings.reasoning, capabilityOf(providers, model));
}

export async function resolveModel(pair: LivePair | null): Promise<ResolvedModel> {
  if (!pair) throw new ModelUnavailable('No model is chosen. Add one in Settings → Providers.');
  const ref = pair.model;
  const providers = await providersStorage.get();
  const found = findModel(providers, ref);
  if (!found) throw new ModelUnavailable(`The model ${ref.model} is no longer configured. Choose another one.`);
  if (found.model.noToolCalling) {
    throw new ModelUnavailable(`${ref.model} did not pass the tool-calling test and cannot run the agent.`);
  }
  const resolvedKey = await resolveProviderKey(found.provider.id);
  if (resolvedKey.vaultLocked) {
    throw new ModelUnavailable(
      "This provider's API key is in the experimental vault, which is locked. Unlock it in Settings \u2192 Memory, then retry.",
    );
  }
  const keys = { [found.provider.id]: resolvedKey.key ?? '' };
  // Ollama and LM Studio are asked again at the start of each run: the window a server loads can change. A server that
  // answers and has not loaded the model clears the loaded mark, so an old loaded number never raises the window; a slow
  // or silent server keeps what was found before.
  let { detectedContext, detectedLoaded } = found.model;
  if (found.provider.kind === 'ollama' || found.provider.kind === 'lmstudio') {
    const spec = { kind: found.provider.kind, modelName: found.model.name, baseUrl: found.provider.baseUrl };
    const fresh = await Promise.race([
      detectContext(spec),
      new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 2_000)),
    ]);
    const window = fresh?.window ?? detectedContext;
    if (fresh && (window !== detectedContext || fresh.loaded !== !!detectedLoaded)) {
      detectedContext = window;
      detectedLoaded = fresh.loaded;
      const detected = { detectedContext: window, detectedLoaded: fresh.loaded };
      // Stored only while the provider still has the address that was asked: a change of address clears what was learnt
      // about the old server.
      await providersStorage.set(list =>
        list.map(p =>
          p.id === found.provider.id && (p.baseUrl ?? '') === (found.provider.baseUrl ?? '')
            ? { ...p, models: p.models.map(m => (m.name === found.model.name ? { ...m, ...detected } : m)) }
            : p,
        ),
      );
    }
  }
  const profile = resolveProfile({
    kind: found.provider.kind,
    modelName: found.model.name,
    baseUrl: found.provider.baseUrl,
    overrides: found.model.overrides,
    detectedContext,
    detectedLoaded,
    ...learnt(found.model),
  });
  const chat = createModel({
    kind: found.provider.kind,
    modelName: found.model.name,
    apiKey: keys[found.provider.id],
    baseUrl: found.provider.baseUrl,
    maxOutputTokens: profile.maxOutput,
    // Ollama and LM Studio take one request at a time by default; more wait in the extension, not on the server.
    ...(LOCAL_KINDS.has(found.provider.kind) ? { maxConcurrent: 1 } : {}),
  });
  const learn = (facts: Parameters<NonNullable<ResolvedModel['learn']>>[0]) =>
    void learnFacts(found.provider.id, found.provider.baseUrl, found.model.name, facts);
  return {
    ref,
    chat,
    profile,
    reasoning: pair.reasoning,
    learn,
    providerKind: found.provider.kind,
    providerName: found.provider.name,
    baseUrl: found.provider.baseUrl,
  };
}
