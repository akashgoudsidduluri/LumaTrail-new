// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// The RunManager: one run per active conversation, the panel commands, run records and statuses. The worker owns the
// run; panels are views that can close and reopen.
import { AgentLoop, MODEL_CONSENT_REFUSED, REASONING_DROPPED, STOPPED_BY_USER, STOPPED_NOTE } from '@src/agent/loop';
import type { FallbackTurnContext, FallbackTurnOutcome, LoopEnd } from '@src/agent/loop';
import type { HostPort } from '@src/agent/ports';
import type { Session, UserStepDetails } from '@src/browser-control';
import { agentSystemPrompt } from '@src/agent/prompt';
import { COMPACT_CONTEXT_MAX, toolsForRun } from '@src/agent/tools';
import { toDisplay } from '@src/agent/display';
import {
  activeBranch,
  appendEntry,
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  getRun,
  listRuns,
  newId,
  patchRun,
  putRun,
  setLeaf,
  getBlob,
  listBlobs,
  putBlob,
  titleFrom,
  updateConversation,
} from '@src/store/conversations';
import {
  DEFAULT_SETTINGS,
  findModel,
  getLive,
  providersStorage,
  removeLive,
  setLive,
  settingsStorage,
} from '@src/store/settings';
import { NOTE_LABEL, RunWriter } from '@src/agent/records';
import { planRestore, RESTART_NOTE, takenOver } from '@src/agent/restore';
import { runCompaction } from '@src/agent/compaction';
import { attachmentKind, MAX_CONVERSATION, MAX_FILE, MAX_FILES } from '@src/agent/attachments';
import { toModelMessages } from '@src/agent/context';
import type {
  Conversation,
  Entry,
  EntryOf,
  LivePair,
  MessagePart,
  QueuedMessage,
  RunRecord,
  RunStatus,
} from '@src/store/types';
import { EMPTY_GUARDS, UNFINISHED, ZERO_USAGE, addUsage } from '@src/store/types';
import type { AttachmentRef, PanelCommand, PanelEventBody } from '@src/ui/protocol';
import { createAgentSession, layerPort } from './agent-session';
import { TabScope, clearScopeState } from './bindings';
import { PageBorder, injectBorder, listenForBorder } from './border';
import { addPromptRoute, controllerReady } from './layer';
import { Permissions } from './permissions';
import { PromptBroker } from './prompt-broker';
import { notifyFinished, notifyNeeds, shouldNotifyFinished } from './notify';
import { eraseAllLocalData } from './erase-all';
import { bumpWipeEpoch, currentWipeEpoch, wipeEpochCurrent } from '@src/store/generation';
import { currentPrincipal, ensurePrincipal, ownerVisibleTo } from '@src/store/principal';
import { stopRelayClient } from './relay-client';
import { thumbnail } from './thumbnail';
import { isNumberedCopy, saveText } from './downloads';
import { checkSave, sanitizeCsvContent } from '@src/agent/save-file';
import { buildBrief, checkBrief } from '@src/agent/document-tool';
import { checkPdf } from '@src/agent/pdf-tool';
import { generatePdf } from '@src/lumatrail/pdf';
import { conversationMarkdown, exportName } from '@src/agent/export';
import { isBlockedSite, quote } from '@src/browser-control';
import { isStartUrl } from '@src/store/shortcuts';
import { upgradeFromOldVersion } from './upgrade';
import { requestOutputLimit, streamTurn } from '@src/llm';
import type { ToolCallRequest } from '@src/llm';
import { turnEffort } from '@src/agent/run';
import { fallbackOrder, runFallbackChain } from '@src/lumatrail/model-fallback';
import type { FallbackEntry } from '@src/lumatrail/model-fallback';
import { appendUsage, readFallbackConfig } from '@src/store/model-fallback';
import { classifyRequestIntent, requestedEffectLabel } from '@src/agent/completion';
import type { DebtEntry } from '@src/agent/completion';
import { Journal } from './journal';
import type { Sink } from './journal';
import { effectiveBaseUrl, livePair, ModelUnavailable, resolveModel } from './models';
import { createRunApprovals } from './approvals';
import { outcomeStore } from './outcomes';
import { rememberedConsentStore } from './consent-store';
import {
  checkMemoryProposal,
  findEvidenceEntry,
  memoryPromptBlock,
  newMemoryFact,
} from '@src/lumatrail/long-term-memory';
import { addMemoryFact, listMemoryFacts, memoryGeneration, StaleMemoryViewError } from '@src/store/long-term-memory';
import { memoryWorkspace } from './memory-request';
import {
  findIdenticalWatch,
  newWatch,
  validateWatchInput,
  watchConditionLabel,
  watchConsentScope,
  watchNextCheckLabel,
  watchStateAt,
  watchUpdateSchedule,
  WATCH_MAX_COUNT,
} from '@src/lumatrail/watch';
import type { WatchCondition, WatchConditionKind, WatchExtract, WatchRecipe } from '@src/lumatrail/watch';
import { listWatches } from '@src/store/watches';
import {
  assertWatchBinding,
  captureWatchBinding,
  checkWatchManually,
  runWatchCheck,
  serializedWatchMutation,
  syncWatchAlarms,
  deleteWatchAndNotices,
} from './watch-runner';
import {
  buildConsentProposal,
  ConsentGate,
  ConsentRequiredError,
  OPTIONAL_CATEGORIES,
  rememberedGrantCovers,
  REMEMBERED_CONSENT_MS,
} from '@src/lumatrail/provider-consent';
import type { ConsentDecision, ConsentProposal, DataClass, ProviderGrant } from '@src/lumatrail/provider-consent';
import { presentOptional } from '@src/agent/consent-categories';
import { BUILD_ID } from '@src/lumatrail/build-id';
import { redactCredentials } from '@src/lumatrail/redaction';
import { loginsForOrigin, maskedLogin } from '@src/lumatrail/vault-logins';
import { listLogins } from '@src/store/vault-logins';
import { vaultSession } from '@src/store/vault';
import { fillVaultLogin, vaultLogout } from './vault-login';
import { queryFreeBusy } from './google-calendar';
import { calendarConnected, getCalendarClientId } from '@src/store/google-calendar';
import { driveRead, driveSearch, githubRepo, gmailSearch } from './connectors';
import { connectorAccountId, connectorConnected, getConnectorClientId } from '@src/store/connectors';
import { connectorAccountDisplay, connectorAccountMatches } from '@src/lumatrail/connectors';
import { trustedOrigin } from '@src/lumatrail/signin';
import type { ConsentCallInfo, ConsentScope } from '@src/agent/consent-categories';
import { count, deleteKeepingChoices, noteActivity, observe, runEnded, runModel, runStarted } from './analytics';

export interface PanelConnection {
  tabId: number | null;
  conversationId: string | null;
  sink: Sink;
  unsubscribe?: () => void;
}

interface ConsentSession {
  gate: ConsentGate;
  proposal: (present: readonly DataClass[], reasons?: ConsentProposal['reasons']) => ConsentProposal;
  ask: (
    proposal: ConsentProposal,
    options?: { requirePresent?: boolean },
  ) => Promise<ReturnType<ConsentGate['decide']>>;
  check: (info: ConsentCallInfo) => Promise<void>;
  scope: () => ConsentScope;
  /** The profile name went into this run's system prompt; it stays a carried category. */
  noteProfileSent: () => void;
  /** Approved memory facts went into this run's system prompt; carried category. */
  noteMemorySent: () => void;
}

interface ActiveRun {
  runId: string;
  controller: AbortController;
  done: Promise<void>;
  /** Wipe epoch the run started under; post-wipe completions write nothing. */
  epoch: number;
  /** Set once the loop exists: `/compact` asks it for compaction at the next turn boundary. */
  loop?: AgentLoop;
}

export class RunManager {
  readonly journal = new Journal();
  readonly permissions = new Permissions();
  readonly broker: PromptBroker;
  #runs = new Map<string, ActiveRun>();
  /** Standalone /compact abort controllers (.30): Stop cancels idle compaction too. */
  #compactions = new Map<string, AbortController>();
  #sessions = new Map<string, Session>();
  /** The mode of a conversation with a run, read by the page header each turn (the user may change it). */
  #modes = new Map<string, Conversation['mode']>();
  #records = new Map<string, RunRecord>();
  /** One consent gate per conversation with a run; a restart starts undecided. */
  #consents = new Map<string, ConsentGate>();
  /** The live consent session per conversation, so enable-history can re-ask mid-run. */
  #consentSessions = new Map<string, ConsentSession>();
  /**
   * Grants the user explicitly decided for one conversation via the
   * enable-history card, worker memory only, expiring with the grant.
   * Adopted by later runs of that conversation only when the binding and
   * scope still match; attachments/profile newly present re-ask.
   */
  #conversationGrants = new Map<string, ProviderGrant>();
  /** Connector account captured at consent time per conversation (.30 P1). */
  #connectorGrantAccounts = new Map<string, Record<string, string>>();
  readonly scope: TabScope;
  /** The glow on the pages a working run acts on. */
  readonly border: PageBorder;
  /** Messages typed while the agent works: one queue per conversation, in the worker. */
  #queues = new Map<string, QueuedMessage[]>();
  /** The open panels, for what goes to one tab's panel only (a selection). */
  readonly connections = new Set<PanelConnection>();
  /** Selections for a tab whose panel is not open yet, delivered when it subscribes. */
  #selections = new Map<number, Array<{ text: string; url: string; title: string }>>();
  /**
   * Queued messages of runs restored after a restart: they go back to the composer. The stored record keeps them too
   * until a panel has them, so a second restart before that does not lose them.
   */
  #returned = new Map<string, QueuedMessage[]>();

  constructor() {
    this.scope = new TabScope({
      blocked: () => this.permissions.blockedSites(),
      changed: (conversationId, added, removed) => void this.#scopeChanged(conversationId, added, removed),
    });
    this.border = new PageBorder({
      conversationOf: tabId => this.scope.conversationOf(tabId),
      tabsOf: conversationId => this.scope.tabsOf(conversationId),
      scopedTabs: () => this.scope.scopedTabs(),
      enabled: async () => ((await settingsStorage.get()) ?? DEFAULT_SETTINGS).pageBorder,
      inject: injectBorder,
    });
    listenForBorder(this.border);
    // A worker that stopped during a run leaves its pages with a border, and the extension id they check is still
    // there: no run works at worker start, so every scoped tab loses it.
    void this.border.start().catch(() => undefined);
    this.broker = new PromptBroker({
      emit: (conversationId, body) => this.emit(conversationId, body),
      waiting: (conversationId, open) => void this.#waiting(conversationId, open.length > 0),
      conversationOf: tabId => this.#conversationOfSessionTab(tabId),
      tabUrl: async tabId => (await chrome.tabs.get(tabId).catch(() => null))?.url ?? '',
      remember: site => this.permissions.allow(site),
    });
    // The layer's prompts for tabs a conversation's session holds come to the broker.
    addPromptRoute({ owns: tabId => this.#conversationOfSessionTab(tabId) !== null, prompt: this.broker.userPrompt() });
    // Cancel on Chrome's debugger bar is Stop.
    chrome.debugger.onDetach.addListener((source, reason) => {
      if (reason !== 'canceled_by_user' || source.tabId === undefined) return;
      const conversationId = this.#conversationOfSessionTab(source.tabId);
      if (conversationId) this.#stop(conversationId);
    });
    // A site the user blocks is refused in every open session at once.
    this.permissions.onBlockedChange(() => {
      for (const session of this.#sessions.values()) {
        void session.setUrlPolicy({ allow: [], deny: [], blocked: this.permissions.blockedSites() });
      }
    });
  }

  /** The scope changed: the panels get the new list, and a session in a run gains or loses the tab. */
  async #scopeChanged(conversationId: string, added: number[], removed: number[]): Promise<void> {
    void this.border.tabsChanged(added, removed).catch(() => undefined);
    const session = this.#sessions.get(conversationId);
    if (session) {
      for (const tabId of added) if (!session.hasTab(tabId)) await session.share(tabId).catch(() => undefined);
      for (const tabId of removed) if (session.hasTab(tabId)) await session.unshareTab(tabId).catch(() => undefined);
    }
    this.emit(conversationId, { type: 'tabs', tabs: await this.scope.scopeTabs(conversationId) });
    // A tab that joined, by @ or by a drag, brings its open panel along: the panel shows the tab's conversation,
    // whichever it showed before.
    for (const connection of this.connections) {
      if (connection.tabId !== null && added.includes(connection.tabId) && connection.conversationId !== conversationId)
        await this.#subscribe(connection, connection.tabId, conversationId);
    }
  }

  /** A panel of the conversation is open and the user is on one of its tabs. */
  async #inView(conversationId: string): Promise<boolean> {
    return this.journal.hasSubscribers(conversationId) && (await this.scope.watching(conversationId));
  }

  #queueWrites: Promise<void> = Promise.resolve();

  #emitQueue(conversationId: string, returned?: QueuedMessage[]): void {
    // The queue is kept in the run record too, so a worker restart hands it back to the composer.
    const items = [...(this.#queues.get(conversationId) ?? [])];
    this.#queueWrites = this.#queueWrites
      .then(async () => {
        await patchRun(conversationId, run => (UNFINISHED.has(run.status) ? { steering: items } : null));
      })
      .catch(() => undefined);
    this.emit(conversationId, {
      type: 'queue',
      items: [...(this.#queues.get(conversationId) ?? [])],
      ...(returned ? { returned } : {}),
    });
  }

  /**
   * Stop: the run aborts; queued messages go back to the composer rather than being sent. It is also how the user takes
   * the page back: there is no Take over, and a message afterwards carries the task on.
   */
  #stop(conversationId: string, returnQueued = true): void {
    // Stop is also a revoke: nothing more may be sent to the model.
    this.#consents.get(conversationId)?.revoke();
    this.#runs.get(conversationId)?.controller.abort();
    this.#compactions.get(conversationId)?.abort();
    this.broker.withdrawAll(conversationId);
    const returned = this.#queues.get(conversationId)?.splice(0) ?? [];
    // Identity change must not hand A's queued words to B's composer.
    this.#emitQueue(conversationId, returnQueued ? returned : undefined);
    // Terminal cancel of a waiting clarification (.30.3 P1-04): no live
    // run exists to abort, so persist stopped + clear the question and
    // its obligations. Reload then shows stopped, late answers cannot
    // resurrect it, and no late write lands.
    if (!this.#runs.has(conversationId)) {
      void (async () => {
        // Atomic terminal cancel (.30.4 P1-02): one transaction clears
        // the question/prompt/obligations/steering; the panel is told
        // only after the durable commit, and stale writers are refused
        // by the store's terminal guard.
        const reason = 'Stopped by you while waiting for your answer. The requested step was not done.';
        const stopped = await patchRun(conversationId, record =>
          record.status === 'awaiting_user' || record.status === 'interrupted'
            ? {
                status: 'stopped' as const,
                reason,
                pendingQuestion: undefined,
                pendingPrompt: undefined,
                obligations: [],
                steering: [],
              }
            : null,
        ).catch(() => undefined);
        if (!stopped || stopped.status !== 'stopped' || stopped.reason !== reason) return;
        await updateConversation(conversationId, { status: 'stopped' });
        this.emit(conversationId, {
          type: 'run_status',
          status: 'stopped',
          reason,
          startedAt: stopped.startedAt,
          runId: stopped.runId,
          buildId: stopped.buildId ?? BUILD_ID,
        });
      })().catch(() => undefined);
    }
  }

  /** Principal switch (.30.2 eval): active runs stop — a run started
   *  under A must not keep reading/writing memory, watches or chats
   *  after B signs in. Queued messages return to their composers. */
  #identityEpoch = 0;
  stopAllForIdentityChange(): number {
    this.#identityEpoch += 1;
    const ids = [
      ...new Set([
        ...this.#runs.keys(),
        ...this.#compactions.keys(),
        ...[...this.connections].map(c => c.conversationId).filter((id): id is string => !!id),
        ...this.#queues.keys(),
      ]),
    ];
    for (const id of ids) this.#stop(id, false);
    // No prior-principal surface survives in an already-open panel:
    // prompts/cards, queued/returned words, selections, consent state
    // and the panel's chat/history/tabs all invalidate together. The
    // stored A records stay partitioned for A's return; B sees empty.
    this.#queues.clear();
    this.#returned.clear();
    this.#selections.clear();
    this.#consents.clear();
    this.#consentSessions.clear();
    this.#conversationGrants.clear();
    this.#connectorGrantAccounts.clear();
    for (const connection of this.connections) {
      connection.unsubscribe?.();
      connection.unsubscribe = undefined;
      connection.conversationId = null;
      this.journal.direct(null, connection.sink, { type: 'principal_changed', epoch: this.#identityEpoch });
      this.journal.direct(null, connection.sink, { type: 'bound', conversationId: null });
      this.journal.direct(null, connection.sink, {
        type: 'snapshot',
        conversation: null,
        entries: [],
        status: 'idle',
        queue: [],
        prompts: [],
      });
      this.journal.direct(null, connection.sink, { type: 'history', items: [] });
      this.journal.direct(null, connection.sink, { type: 'tabs', tabs: [] });
    }
    return ids.length;
  }

  #conversationOfSessionTab(tabId: number): string | null {
    for (const [conversationId, session] of this.#sessions) if (session.hasTab(tabId)) return conversationId;
    return null;
  }

  /** A card opened or closed: the run waits for the user while one is open. */
  async #waiting(conversationId: string, open: boolean): Promise<void> {
    const record = this.#records.get(conversationId);
    if (!record || !this.#runs.has(conversationId)) return;
    // The card a run waits on is kept in its record, so a restart knows what to open again. The hand-over's own record,
    // with the call's partial result, is written by the loop.
    const newest = this.broker.promptsOf(conversationId).at(-1);
    {
      const pendingPrompt =
        newest?.kind === 'write-card'
          ? { kind: 'write-card' as const, request: newest.data, openedAt: newest.openedAt }
          : newest?.kind === 'ask-takeover' || newest?.kind === 'ask-input'
            ? {
                kind: 'ask-user' as const,
                request: {
                  kind: newest.kind === 'ask-takeover' ? 'takeover' : 'input',
                  ...newest.data,
                  tabId: newest.tabId,
                },
                openedAt: newest.openedAt,
              }
            : undefined;
      await patchRun(conversationId, stored =>
        stored.runId === record.runId && stored.pendingPrompt?.kind !== 'handover' ? { pendingPrompt } : null,
      );
    }
    const status: RunStatus = open ? 'awaiting_user' : 'running';
    if (record.status !== status && (record.status === 'running' || record.status === 'awaiting_user')) {
      await this.#setStatus(record, status);
      // Out of view, the user hears about it.
      const prompt = this.broker.promptsOf(conversationId).at(-1);
      if (open && prompt && !(await this.#inView(conversationId))) {
        await notifyNeeds(prompt, (await this.scope.tabsOf(conversationId))[0], this.#runs.get(conversationId)?.epoch);
      }
    }
  }

  /** The loop's hand-over, as a card. A page prompt must be answered before Done is taken. */
  #host(conversationId: string, session: Session): HostPort {
    return {
      handover: async (request, signal) => {
        const details: UserStepDetails = request.details;
        // While the user holds the tab, a file chooser they open is Chrome's own dialog.
        await session.controller.setFileChooserInterception(request.tabId, false);
        // Destination revalidation (C1): if the tab moved to another origin while the user held it, the first
        // Done only warns (the card stays open); a second Done at that same origin resumes, with a fresh
        // sanitized observation taken by the loop. Cancel always works.
        let acknowledgedOrigin: string | null = null;
        try {
          const answer = await this.broker.open<'given-back' | 'cancelled'>(
            conversationId,
            'handover',
            { ...details, tabId: request.tabId },
            signal,
            {
              tabId: request.tabId,
              check: async a => {
                if (a !== 'given-back') return null;
                if (details.reason === 'prompt') {
                  const pending = session.controller.tabState(request.tabId).pending;
                  if (pending.some(p => p.kind === 'dialog')) return 'dialog-waiting';
                }
                if (details.origin) {
                  const tab = await chrome.tabs.get(request.tabId).catch(() => null);
                  let now = '';
                  try {
                    now = tab?.url ? new URL(tab.url).origin : '';
                  } catch {
                    now = '';
                  }
                  if (now && now !== details.origin && now !== acknowledgedOrigin) {
                    acknowledgedOrigin = now;
                    return 'origin-changed';
                  }
                }
                return null;
              },
            },
          );
          return answer === 'given-back' ? 'given-back' : 'cancelled';
        } finally {
          await session.controller.setFileChooserInterception(request.tabId, true);
        }
      },
    };
  }

  /** The conversation's layer session for a run, holding the tabs bound to it. */
  async #openSession(conversationId: string): Promise<Session> {
    const controller = await controllerReady;
    await this.permissions.ready();
    const session = createAgentSession(controller, {
      decideWrite: question => this.permissions.decide(this.#modes.get(conversationId) ?? 'ask', question),
      urlPolicy: { allow: [], deny: [], blocked: this.permissions.blockedSites() },
      // The watching rule: a tab becomes visible only while the user is on the conversation's tabs.
      reveal: () => this.scope.watching(conversationId),
      onTabJoined: (tabId, how) => {
        if (how === 'shared') return;
        void (async () => {
          const watching = await this.scope.watching(conversationId);
          await this.scope.add(conversationId, tabId, 'agent');
          // Chrome brings a page-opened tab forward; out of view, the user's tab goes back on top.
          if (how === 'page-opened' && !watching) await this.scope.restoreView(tabId);
        })();
      },
    });
    this.#sessions.set(conversationId, session);
    for (const tabId of await this.scope.tabsOf(conversationId)) {
      // A tab on a blocked site stays out; the run says so through the layer's refusals.
      await session.share(tabId).catch(() => undefined);
    }
    return session;
  }

  async #closeSession(conversationId: string): Promise<void> {
    const session = this.#sessions.get(conversationId);
    this.#sessions.delete(conversationId);
    if (session) await (await controllerReady).closeSession(session);
  }

  isRunning(conversationId: string): boolean {
    return this.#runs.has(conversationId);
  }

  emit(conversationId: string, body: PanelEventBody): void {
    this.journal.emit(conversationId, body);
    observe(body);
  }

  /**
   * Worker start: every run that has not finished is restored by the restore table. The worker calls no model and runs
   * no tool on its own; a card that was open opens again with a new ID, and the run continues only when the user
   * answers it, or presses Resume.
   */
  async restore(): Promise<void> {
    for (const run of await listRuns()) {
      if (this.#runs.has(run.conversationId)) continue;
      if (!(UNFINISHED.has(run.status) || takenOver(run))) {
        // Restored before, and its queued messages have not reached a panel yet.
        if (run.steering.length) this.#returned.set(run.conversationId, run.steering);
        continue;
      }
      const conversationId = run.conversationId;
      const branch = await activeBranch(conversationId);
      const plan = planRestore(run, branch);
      const writer = new RunWriter(conversationId, run.runId);
      for (const r of plan.results) {
        const delivered = r.text.includes('delivery unknown') ? 'unknown' : false;
        await writer.toolResult(r.toolCallId, r.toolName, r.text, true, {
          ok: false,
          error: { code: 'INTERRUPTED', message: r.text, delivered, hint: '' },
        });
      }
      // One note per restart, not one per wake-up of the worker: an interrupted run can wait a long time.
      const last = [...branch].reverse().find(e => e.type === 'message');
      const noted =
        last?.type === 'message' &&
        !!last.appOwned &&
        last.message.parts.some(p => p.type === 'text' && p.text === `${NOTE_LABEL} ${RESTART_NOTE}]`);
      if (!noted && (plan.results.length > 0 || plan.reopen || run.status === 'running'))
        await writer.appNote(plan.note);
      if (run.steering.length) this.#returned.set(conversationId, run.steering);
      const record: RunRecord = {
        ...run,
        status: plan.status,
        reason: plan.reason,
        pendingPrompt: plan.reopen ? run.pendingPrompt : undefined,
      };
      await putRun(record);
      // A run the restart ended is counted once, as interrupted; one already interrupted was counted before.
      if (plan.status === 'interrupted' && run.status !== 'interrupted') runEnded(record, {});
      await updateConversation(conversationId, { status: plan.status });
      await this.scope.status(conversationId, plan.status, (await getConversation(conversationId))?.title ?? '');
      // A panel that subscribed before the restore got the stored status; it gets the restored one, and the queued
      // messages, now.
      this.emit(conversationId, {
        type: 'run_status',
        status: plan.status,
        reason: plan.reason,
        startedAt: run.startedAt,
      });
      this.#handBack(
        conversationId,
        [...this.connections].find(c => c.conversationId === conversationId),
      );
      if (plan.reopen) void this.#reopen(conversationId, record, plan.reopen);
    }
    await this.#watchdog();
  }

  /** One alarm, while any run is unfinished, wakes the worker so an interrupted run is found. */
  async #watchdog(): Promise<void> {
    if (!globalThis.chrome?.alarms) return;
    const unfinished = this.#runs.size > 0 || (await listRuns()).some(r => UNFINISHED.has(r.status));
    if (unfinished) await chrome.alarms.create('nb-watchdog', { periodInMinutes: 0.5 });
    else await chrome.alarms.clear('nb-watchdog');
  }

  /** A card that was open when the worker stopped opens again; its answer continues the run. */
  async #reopen(
    conversationId: string,
    record: RunRecord,
    prompt: NonNullable<RunRecord['pendingPrompt']> & { toolCallId?: string },
  ): Promise<void> {
    const writer = new RunWriter(conversationId, record.runId);
    const request = (prompt.request ?? {}) as Record<string, unknown>;
    const tabId = request.tabId as number | undefined;
    const toolCallId = prompt.toolCallId!;
    // The result answers the call that met the step, under that call's own tool name.
    const branch = await activeBranch(conversationId);
    let toolName = prompt.kind === 'ask-user' ? 'ask_user' : 'fill_form';
    for (const e of branch) {
      if (e.type !== 'message' || e.message.role !== 'assistant') continue;
      for (const p of e.message.parts) if (p.type === 'tool-call' && p.toolCallId === toolCallId) toolName = p.toolName;
    }
    if (prompt.kind === 'handover') {
      const details = (request.details ?? {}) as Record<string, unknown>;
      // Same destination revalidation as a live hand-over (C1): a moved origin warns once before resuming.
      let acknowledgedOrigin: string | null = null;
      const answer = await this.broker.open<string>(
        conversationId,
        'handover',
        { ...details, tabId, restarted: true },
        new AbortController().signal,
        {
          tabId,
          check: async a => {
            if (a !== 'given-back' || typeof details.origin !== 'string' || tabId === undefined) return null;
            const tab = await chrome.tabs.get(tabId).catch(() => null);
            let now = '';
            try {
              now = tab?.url ? new URL(tab.url).origin : '';
            } catch {
              now = '';
            }
            if (now && now !== details.origin && now !== acknowledgedOrigin) {
              acknowledgedOrigin = now;
              return 'origin-changed';
            }
            return null;
          },
        },
      );
      // The call that met the step is answered by the hand-over and never sent again: its partial result, the
      // outcome, and on Done a fresh observation.
      const partial = prompt.answers?.partialResult;
      const fields = (partial as { data?: { receipts?: unknown[] } } | undefined)?.data?.receipts?.length;
      const before = fields ? `fill_form: ${fields} fields were set before the step.` : '';
      const tab = tabId !== undefined ? await chrome.tabs.get(tabId).catch(() => null) : null;
      if (!tab) {
        await writer.toolResult(
          toolCallId,
          toolName,
          [
            before,
            'outcome unknown: the tab is gone, and the step may have been completed; do not repeat it; ask the user.',
          ]
            .filter(Boolean)
            .join('\n'),
          true,
          partial,
        );
        await this.#setStatus(
          { ...record, pendingPrompt: undefined },
          'interrupted',
          'The tab of the hand-over is gone.',
        );
        return;
      }
      let text: string;
      if (answer === 'given-back') {
        const controller = await controllerReady;
        const session = createAgentSession(controller, {
          urlPolicy: { allow: [], deny: [], blocked: this.permissions.blockedSites() },
        });
        session.shareTab(tab.id!);
        const seen = await session.call('snapshot', { tabId: tab.id });
        await controller.closeSession(session);
        text = [
          before,
          `hand-over: the user did the step (${String(details.reason)}) and gave the tab back.`,
          seen.text,
        ]
          .filter(Boolean)
          .join('\n');
      } else {
        text = [
          before,
          'hand-over: the user cancelled the step. Do not try to do it another way: ask the user, or finish.',
        ]
          .filter(Boolean)
          .join('\n');
      }
      await writer.toolResult(toolCallId, toolName, text, answer !== 'given-back', partial);
      await putRun({ ...record, pendingPrompt: undefined });
      if (answer === 'given-back' || answer === 'cancelled') this.#launch(conversationId, record);
      return;
    }
    if (prompt.kind === 'ask-user') {
      const kind = request.kind === 'takeover' ? 'ask-takeover' : 'ask-input';
      const answer = await this.broker.open<{ outcome: string; data?: string }>(
        conversationId,
        kind,
        { message: request.message, site: request.site },
        new AbortController().signal,
        { tabId },
      );
      const continued = answer !== 'withdrawn' && answer.outcome === 'continue';
      const text = continued
        ? [
            'ask_user · the user continued',
            // Ask answers are redacted like composer text (.30.8 P0-20).
            ...(answer.data !== undefined ? [`answer: ${redactCredentials(answer.data).text}`] : []),
          ].join('\n')
        : 'error USER_DECLINED (nothing dispatched)\nThe user cancelled the step.';
      await writer.toolResult(toolCallId, toolName, text, !continued);
      await putRun({ ...record, pendingPrompt: undefined });
      if (answer !== 'withdrawn') this.#launch(conversationId, record);
    }
  }

  async handle(connection: PanelConnection, command: PanelCommand): Promise<void> {
    switch (command.type) {
      case 'subscribe':
        return this.#subscribe(connection, command.tabId, command.conversationId, command.sinceSeq);
      case 'send':
        return this.#send(connection, command);
      case 'stop':
        this.#stop(command.conversationId);
        return;
      case 'revoke-consent': {
        // Revoke first, then stop: the gate is closed before the abort lands,
        // so no retry in flight can release anything further. An explicit
        // revoke also deletes any remembered grant for this binding,
        // so the next run asks again. Stop alone only stops the run.
        const gate = this.#consents.get(command.conversationId);
        const grant = gate?.grant;
        gate?.revoke();
        this.#conversationGrants.delete(command.conversationId);
        if (grant) {
          void rememberedConsentStore()
            .revoke(grant)
            .catch(() => undefined);
        }
        this.#stop(command.conversationId);
        return;
      }
      case 'queue': {
        // Fail closed (.30.8 P0-13): a queued send binds to a visible
        // conversation of the current principal at enqueue time.
        if (!(await getConversation(command.conversationId))) return;
        const queue = this.#queues.get(command.conversationId) ?? [];
        queue.push({
          id: command.id,
          text: redactCredentials(command.text).text,
          attachments: [],
          at: new Date().toISOString(),
        });
        this.#queues.set(command.conversationId, queue);
        this.#emitQueue(command.conversationId);
        return;
      }
      case 'unqueue': {
        if (!(await getConversation(command.conversationId))) return;
        const queue = this.#queues.get(command.conversationId) ?? [];
        this.#queues.set(
          command.conversationId,
          queue.filter(q => q.id !== command.id),
        );
        this.#emitQueue(command.conversationId);
        return;
      }
      case 'continue':
        if (!(await this.#takeUp(connection, command.conversationId))) return;
        return this.#continue(command.conversationId, 'capped', 'the user pressed Continue; go on with the task.');
      case 'resume':
        if (!(await this.#takeUp(connection, command.conversationId))) return;
        return this.#continue(
          command.conversationId,
          'interrupted',
          'the user resumed the run; observe before acting.',
        );
      case 'answer':
        await this.broker.answer(command.promptId, command.answer);
        return;
      case 'compact':
        return this.#compact(command.conversationId);
      case 'enable-history':
        return this.#enableHistory(command.conversationId);
      case 'export': {
        const conversation = await getConversation(command.conversationId);
        if (!conversation) return;
        this.journal.direct(command.conversationId, connection.sink, {
          type: 'export',
          conversationId: command.conversationId,
          filename: exportName(conversation),
          markdown: conversationMarkdown(conversation, await activeBranch(command.conversationId)),
          owner: conversation.owner ?? (await currentPrincipal()),
        });
        return;
      }
      case 'screenshot-tab':
        return this.#screenshotTab(connection, command.tabId, command.conversationId);
      case 'edit':
      case 'restart':
        return this.#rebranch(connection, command.conversationId, command.type, command.entryId, command.text);
      case 'retry':
        return this.#rebranch(connection, command.conversationId, 'retry');
      case 'new-chat': {
        // The panel asks first when its own conversation works; a panel that shows another one, opened from Recent
        // tasks, cannot know, so the worker refuses while the tab's conversation works in it.
        const owner = await this.scope.conversationOf(command.tabId);
        if (owner && owner !== connection.conversationId && this.#runs.has(owner)) {
          this.journal.direct(connection.conversationId, connection.sink, {
            type: 'error',
            message: 'scope.ownerRunning',
          });
          return;
        }
        await this.scope.detach(command.tabId);
        return this.#subscribe(connection, command.tabId, null);
      }
      case 'set-mode':
        // A mode chosen in the composer is the default for new conversations too.
        if (!(await getConversation(command.conversationId))) return;
        await this.#setMode(command.conversationId, command.mode);
        await settingsStorage.set(s => ({ ...s, defaultMode: command.mode }));
        return;
      case 'set-model':
        await this.#setModel(command.conversationId, { model: command.model, reasoning: command.reasoning });
        return;
      case 'history':
        return this.#history(connection, command.query);
      case 'rename': {
        const title = command.title.replace(/\s+/g, ' ').trim();
        if (!title) return;
        const updated = await updateConversation(command.conversationId, { title, titleByUser: true });
        if (updated) this.emit(command.conversationId, { type: 'conversation', conversation: updated });
        return this.#history(connection);
      }
      case 'delete':
        await this.#delete(command.conversationId, !!command.closeAgentTabs);
        return this.#history(connection);
      case 'share-tab':
        await this.#shareTab(connection, command.conversationId, command.tabId, 'user');
        return;
      case 'unshare-tab':
        await this.scope.remove(command.conversationId, command.tabId);
        return;
      case 'open': {
        // A conversation with tabs of its own is shown there: the panel brings its first tab to the front, and a panel
        // on that tab that shows another conversation goes back to it. This panel stays as it is.
        const own = await this.scope.tabsOf(command.conversationId);
        if (own.length && !own.includes(command.tabId)) {
          for (const other of [...this.connections]) {
            if (other.tabId === own[0] && other.conversationId !== command.conversationId)
              await this.#subscribe(other, own[0], command.conversationId);
          }
          return;
        }
        // Otherwise Recent tasks shows the conversation in this panel and leaves the tab, its group and its panel as
        // they are. The panel keeps Recent tasks closed while the tab's own conversation works; this is the worker's
        // side of that rule.
        const owner = await this.scope.conversationOf(command.tabId);
        if (owner && owner !== command.conversationId && this.#runs.has(owner)) {
          this.journal.direct(connection.conversationId, connection.sink, {
            type: 'error',
            message: 'scope.ownerRunning',
          });
          return;
        }
        return this.#subscribe(connection, command.tabId, command.conversationId);
      }
      default:
        this.journal.direct(connection.conversationId, connection.sink, {
          type: 'error',
          message: `The command ${(command as { type: string }).type} is not available.`,
        });
    }
  }

  /**
   * A conversation opened from Recent tasks is only shown until the user takes it up in this panel: then the tab moves
   * to it from the conversation it belonged to, keeping its panel, and the run has this tab. The tab stays where it is
   * while that conversation works in it, or when it is on a blocked site. Returns whether the command may go on.
   */
  async #takeUp(connection: PanelConnection, conversationId: string): Promise<boolean> {
    const tabId = connection.tabId;
    if (tabId === null || connection.conversationId !== conversationId) return true;
    const owner = await this.scope.conversationOf(tabId);
    if (owner === conversationId) return true;
    if (owner && this.#runs.has(owner)) {
      this.journal.direct(conversationId, connection.sink, { type: 'error', message: 'scope.ownerRunning' });
      return false;
    }
    const result = await this.scope.add(conversationId, tabId, 'start', { move: true });
    if (!result.ok) {
      // A tab on a blocked site stays out, and the run does not start without it.
      this.journal.direct(conversationId, connection.sink, {
        type: 'error',
        message: result.reason === 'blocked' ? 'scope.blocked' : 'scope.gone',
      });
      return false;
    }
    return true;
  }

  async #subscribe(
    connection: PanelConnection,
    tabId: number,
    requested?: string | null,
    sinceSeq?: number,
  ): Promise<void> {
    connection.tabId = tabId;
    const conversationId =
      requested !== undefined && requested !== null ? requested : await this.scope.conversationOf(tabId);
    connection.unsubscribe?.();
    connection.unsubscribe = undefined;
    connection.conversationId = conversationId;
    if (!conversationId || !(await getConversation(conversationId))) {
      connection.conversationId = null;
      this.journal.direct(null, connection.sink, { type: 'bound', conversationId: null });
      this.journal.direct(null, connection.sink, {
        type: 'snapshot',
        conversation: null,
        entries: [],
        status: 'idle',
        queue: [],
        prompts: [],
      });
      this.#deliverSelections(connection, tabId);
      return;
    }
    await this.journal.ready(conversationId);
    // A later subscribe of the same panel, made while this one waited, has the last word.
    if (connection.conversationId !== conversationId) return;
    // Another subscribe to the same conversation may have finished meanwhile; its subscription goes.
    // (Read through a second reference: the compiler keeps the `undefined` it saw before the await.)
    const current: PanelConnection = connection;
    current.unsubscribe?.();
    connection.unsubscribe = this.journal.subscribe(conversationId, connection.sink);
    const missed = sinceSeq !== undefined ? this.journal.since(conversationId, sinceSeq) : null;
    if (missed) {
      for (const event of missed) connection.sink(event);
      const streaming = this.journal.streaming(conversationId);
      if (streaming) this.journal.direct(conversationId, connection.sink, { type: 'message_update', ...streaming });
      return;
    }
    this.journal.direct(conversationId, connection.sink, { type: 'bound', conversationId });
    this.journal.direct(conversationId, connection.sink, await this.snapshot(conversationId));
    this.journal.direct(conversationId, connection.sink, {
      type: 'tabs',
      tabs: await this.scope.scopeTabs(conversationId),
    });
    this.#deliverSelections(connection, tabId);
    this.#handBack(conversationId, connection);
  }

  /**
   * The queued messages of a restored run go back to one panel's composer, and then out of the stored record, so a
   * later restart does not hand them back again.
   */
  #handBack(conversationId: string, connection: PanelConnection | undefined): void {
    const returned = this.#returned.get(conversationId);
    if (!returned?.length || !connection) return;
    this.#returned.delete(conversationId);
    this.journal.direct(conversationId, connection.sink, { type: 'queue', items: [], returned });
    this.#queueWrites = this.#queueWrites
      .then(async () => {
        if (!this.#runs.has(conversationId))
          await patchRun(conversationId, run => (run.steering.length ? { steering: [] } : null));
      })
      .catch(() => undefined);
  }

  async #history(connection: PanelConnection, query?: string): Promise<void> {
    const items = (await listConversations(query)).map(c => ({
      id: c.id,
      title: c.title,
      updatedAt: c.updatedAt,
      status: c.status,
      outcome: c.outcome,
      agentTabs: 0,
      tabs: [] as number[],
    }));
    for (const item of items) {
      item.agentTabs = await this.scope.agentTabCount(item.id);
      item.tabs = await this.scope.tabsOf(item.id);
    }
    this.journal.direct(connection.conversationId, connection.sink, { type: 'history', items });
  }

  /**
   * Settings → Data → Delete everything: running tasks stop first, then
   * eraseAllLocalData clears every store wholesale (storage local+session,
   * IndexedDB, alarms, notifications, in-memory caches) — not a key
   * allowlist, which is how the vault/sync/relay/connector state used to
   * survive. Local only: sync-server/provider copies are separate and
   * Settings says so. The analytics wrapper re-writes only the user's
   * two privacy switches afterwards.
   */
  async deleteAll(): Promise<void> {
    // Barrier first (.25 B): sends/runs/watch/sync work captured under the
    // old epoch abort before their next persist instead of recreating
    // state while conversations are being deleted.
    bumpWipeEpoch();
    // A move from the previous version that is still running would write its data back after the deletion.
    await upgradeFromOldVersion().catch(() => undefined);
    let failure: unknown = null;
    await deleteKeepingChoices(async () => {
      for (const c of await listConversations()) await this.#delete(c.id, false);
      this.#conversationGrants.clear();
      this.#consentSessions.clear();
      this.#consents.clear();
      this.#returned.clear();
      try {
        await eraseAllLocalData({
          forgetJournals: () => this.journal.forgetAll(),
          stopRelay: stopRelayClient,
          clearScope: clearScopeState,
        });
      } catch (error) {
        // Partial failure: privacy choices are still restored by
        // deleteKeepingChoices, then the failure is reported honestly
        // instead of claiming everything was deleted (.25 B).
        failure = error;
      }
    });
    if (failure) throw failure;
  }

  /**
   * Deletes a conversation: its run stops and its tabs are unbound. Its panels go back to an empty chat, and a panel
   * that only showed it, opened from Recent tasks, goes back to its tab's own conversation.
   */
  async #delete(conversationId: string, closeAgentTabs: boolean): Promise<void> {
    const run = this.#runs.get(conversationId);
    if (run) {
      run.controller.abort();
      await run.done.catch(() => undefined);
    }
    const showing = [...this.connections].filter(c => c.conversationId === conversationId);
    await this.scope.release(conversationId, closeAgentTabs);
    await deleteConversation(conversationId);
    await removeLive(conversationId);
    this.#conversationGrants.delete(conversationId);
    this.#consentSessions.delete(conversationId);
    this.#consents.delete(conversationId);
    for (const connection of showing) {
      if (connection.tabId !== null) await this.#subscribe(connection, connection.tabId, null);
    }
    this.emit(conversationId, { type: 'bound', conversationId: null });
    this.emit(conversationId, {
      type: 'snapshot',
      conversation: null,
      entries: [],
      status: 'idle',
      queue: [],
      prompts: [],
    });
    this.journal.forget(conversationId);
  }

  async snapshot(conversationId: string): Promise<PanelEventBody> {
    const conversation = (await getConversation(conversationId)) ?? null;
    const live = await getLive(conversationId);
    const branch = await activeBranch(conversationId);
    const run = await getRun(conversationId);
    return {
      type: 'snapshot',
      conversation,
      entries: toDisplay(branch),
      status: run?.status ?? 'idle',
      outcome: run?.outcome,
      reason: run?.reason,
      ...(run ? { startedAt: run.startedAt } : {}),
      queue: this.#queues.get(conversationId) ?? [],
      prompts: this.broker.promptsOf(conversationId),
      streaming: this.journal.streaming(conversationId),
      ...(live ? { live } : {}),
      historyOff: this.#historyOff(conversationId, branch, run?.consent?.['dataClasses']),
      compacting: this.#compactions.has(conversationId),
    };
  }

  async #send(connection: PanelConnection, command: Extract<PanelCommand, { type: 'send' }>): Promise<void> {
    const epoch = currentWipeEpoch();
    // Principal bound at enqueue (.30.8 P0-13): a switch mid-send
    // aborts instead of creating a B-owned chat carrying A's draft,
    // quotes or attachments.
    const principalAtSend = await currentPrincipal();
    // Credential-like text is redacted at the worker boundary (.30.3
    // P1-05) before transcript, queue, relay or model ever see it.
    const text = redactCredentials(command.text.trim()).text;
    if (!text && !command.attachments.length && !command.context.some(c => c.kind === 'selection')) return;
    // A shortcut's start page is a web address on a site the user has not blocked.
    const startUrl = command.startUrl;
    if (startUrl) {
      await this.permissions.ready();
      if (!isStartUrl(startUrl) || isBlockedSite(startUrl, this.permissions.blockedSites())) {
        this.journal.direct(command.conversationId, connection.sink, { type: 'error', message: 'shortcut.blocked' });
        return;
      }
    }
    let conversation: Conversation | undefined;
    if (command.conversationId) {
      conversation = await getConversation(command.conversationId);
      // Supplied-but-invisible id fails closed (.30.8 P0-13): it is
      // another principal's chat (or gone), never a new chat.
      if (!conversation) {
        this.journal.direct(null, connection.sink, { type: 'error', message: 'conversation.notVisible' });
        return;
      }
      if (!(await this.#takeUp(connection, conversation.id))) return;
    }
    if ((await currentPrincipal()) !== principalAtSend) return;
    if (!conversation) {
      if (!wipeEpochCurrent(epoch)) return;
      conversation = await createConversation({ mode: command.mode, tabs: [command.tabId] });
      // The live pair is written before the conversation's state is published.
      if (command.model) await setLive(conversation.id, { model: command.model, reasoning: command.reasoning });
      await this.#subscribe(connection, command.tabId, conversation.id);
      await this.scope.add(conversation.id, command.tabId, 'start', { move: true });
    }
    const conversationId = conversation.id;
    // Every send writes the live pair it carries; a run started now uses it, a run going on keeps its own (5.2).
    if (command.model) await this.#writeLive(conversationId, { model: command.model, reasoning: command.reasoning });
    // Tabs picked with @ before the first message join now.
    for (const c of command.context) {
      if (c.kind === 'tab' && c.tabId !== command.tabId)
        await this.#shareTab(connection, conversationId, c.tabId, 'user');
    }
    if (this.#runs.has(conversationId)) {
      // A message sent while the agent works joins the queue.
      return this.handle(connection, {
        type: 'queue',
        conversationId,
        id: newId(),
        text,
        attachments: [],
        context: [],
      });
    }
    if (command.mode !== conversation.mode) await this.#setMode(conversationId, command.mode);
    const { files, warnings } = await this.#takeAttachments(conversationId, conversation, command.attachments);
    // Quotes from "Ask LumaTrail about this" go with the message, as page text.
    const quotes = command.context.flatMap(c =>
      c.kind === 'selection'
        ? [{ type: 'selection' as const, text: c.text.slice(0, 20_000), url: c.url, title: c.title }]
        : [],
    );
    if (!text && !files.length && !quotes.length) return;
    if (!wipeEpochCurrent(epoch)) return;
    const entry = await appendEntry(conversationId, {
      type: 'message',
      message: { role: 'user', parts: [...(text ? [{ type: 'text' as const, text }] : []), ...quotes, ...files] },
    });
    if (!conversation.title && !conversation.titleByUser) {
      const updated = await updateConversation(conversationId, {
        title: titleFrom(text || quotes[0]?.text || files[0]?.name || 'Conversation'),
      });
      if (updated) this.emit(conversationId, { type: 'conversation', conversation: updated });
    }
    this.emit(conversationId, {
      type: 'message_end',
      entry: {
        kind: 'user',
        id: entry.id,
        text,
        ...(files.length
          ? { attachments: files.map(f => ({ id: f.id, name: f.name, mimeType: f.mimeType, size: f.size })) }
          : {}),
        ...(quotes.length ? { quotes: quotes.map(q => ({ text: q.text, url: q.url, title: q.title })) } : {}),
        at: entry.at,
      },
    });
    // What happened to the files is said after the message they came with.
    for (const warning of warnings) await this.#notice(conversationId, warning, 'warn');
    if (!wipeEpochCurrent(epoch)) return;
    // Answering a clarification consumes its question exactly once
    // (.30.3): clear it durably before launching, so a duplicate send
    // or reload cannot answer the same question twice. Obligations
    // stay on the record and are restored into the resumed run.
    {
      const prior = await getRun(conversationId).catch(() => undefined);
      if (prior?.pendingQuestion && prior.status === 'awaiting_user') {
        const question = prior.pendingQuestion;
        const consumed = await patchRun(conversationId, current =>
          current.runId === prior.runId && current.pendingQuestion?.id === question.id
            ? { pendingQuestion: undefined, status: 'running' as const }
            : null,
        ).catch(() => undefined);
        // Minimal authorized task state (.30.4 P1-02): when earlier
        // history is withheld, the resumed run still knows what it
        // asked and what is outstanding — the answer is never sent
        // as a bare orphan, and withheld history is not resent.
        if (consumed && !consumed.pendingQuestion)
          await new RunWriter(conversationId, prior.runId)
            .appNote(
              `resuming the task you paused on. You asked: "${question.question}" ` +
                `Outstanding: ${question.taskSummary ?? 'the requested step'}. ` +
                `The user's latest message is their answer — act on it and verify the result.`,
            )
            .catch(() => undefined);
      }
    }
    if (startUrl) await openStartPage(command.tabId, startUrl);
    // The run takes the pair this message carried, whatever was chosen since.
    this.#launch(
      conversationId,
      undefined,
      command.model ? { model: command.model, reasoning: command.reasoning } : undefined,
    );
  }

  /**
   * The files sent with a message. The panel wrote each one to the blob store; here each is checked again (it exists,
   * belongs to no other conversation, is an image or a text file, 25 MB at most, 100 MB at most for the conversation)
   * and moved to the conversation. A refused file gets a notice and is left out.
   */
  async #takeAttachments(
    conversationId: string,
    conversation: Conversation,
    refs: AttachmentRef[],
  ): Promise<{ files: Array<Extract<MessagePart, { type: 'attachment' }>>; warnings: string[] }> {
    const warnings: string[] = [];
    if (!refs.length) return { files: [], warnings };
    const out: Array<Extract<MessagePart, { type: 'attachment' }>> = [];
    let total = (await listBlobs(conversationId)).reduce((n, b) => n + b.size, 0);
    const vision = await resolveModel(await livePair(conversationId))
      .then(m => m.profile.vision)
      .catch(() => true);
    for (const ref of refs) {
      const blob = await getBlob(ref.id);
      // Owner-stamped blobs only (.30.8 P0-13): an unowned blob, or
      // another principal's, is never accepted into this chat.
      if (
        !blob ||
        (blob.conversationId && blob.conversationId !== conversationId) ||
        !blob.owner ||
        !ownerVisibleTo(blob.owner, conversation.owner ?? '')
      ) {
        if (blob) warnings.push(`${blob.name} was not attached: it does not belong to this account.`);
        continue;
      }
      const kind = attachmentKind(blob.name, blob.mimeType);
      if ('refused' in kind) {
        warnings.push(`${blob.name}: ${kind.refused}`);
        continue;
      }
      if (blob.size > MAX_FILE) {
        warnings.push(`${blob.name} is larger than 25 MB and was not attached.`);
        continue;
      }
      if (out.length >= MAX_FILES) {
        warnings.push(`${blob.name} was not attached: a message holds at most ${MAX_FILES} files.`);
        continue;
      }
      if (blob.conversationId !== conversationId) {
        if (total + blob.size > MAX_CONVERSATION) {
          warnings.push(`${blob.name} was not attached: a conversation holds at most 100 MB of files.`);
          continue;
        }
        total += blob.size;
        await putBlob({ ...blob, conversationId });
      }
      if (kind.kind === 'image' && !vision) {
        warnings.push(`This model cannot see images: ${blob.name} is kept with the conversation but not sent.`);
      }
      out.push({ type: 'attachment', id: blob.id, name: blob.name, mimeType: blob.mimeType, size: blob.size });
    }
    return { files: out, warnings };
  }

  /**
   * Edit, Restart from here and Retry: a new branch from a user message, run with the conversation's mode and model.
   * The old branch stays in the tree.
   */
  async #rebranch(
    connection: PanelConnection,
    conversationId: string,
    kind: 'edit' | 'restart' | 'retry',
    entryId?: string,
    text?: string,
  ): Promise<void> {
    if (this.#runs.has(conversationId)) {
      this.journal.direct(conversationId, connection.sink, { type: 'error', message: 'run.stopFirst' });
      return;
    }
    if (!(await this.#takeUp(connection, conversationId))) return;
    const branch = await activeBranch(conversationId);
    const userMessages = branch.filter(
      (e): e is EntryOf<'message'> => e.type === 'message' && e.message.role === 'user' && !e.appOwned,
    );
    if (kind === 'edit') {
      const entry = userMessages.find(e => e.id === entryId);
      const edited = text?.trim();
      if (!entry || !edited) return;
      await setLeaf(conversationId, entry.parentId);
      // The edited message keeps its files; they are added again at the start of the run.
      const files = entry.message.parts.flatMap(p => (p.type === 'attachment' ? [{ ...p, inlined: false }] : []));
      await appendEntry(conversationId, {
        type: 'message',
        message: { role: 'user', parts: [{ type: 'text', text: edited }, ...files] },
      });
    } else {
      // Restart answers the given user message again, dropping what came after it; Retry, the last one.
      const user = kind === 'restart' ? userMessages.find(e => e.id === entryId) : userMessages.at(-1);
      if (!user) return;
      await setLeaf(conversationId, user.id);
    }
    this.emit(conversationId, await this.snapshot(conversationId));
    this.#launch(conversationId);
  }

  #deliverSelections(connection: PanelConnection, tabId: number): void {
    const selections = this.#selections.get(tabId);
    if (!selections?.length) return;
    this.#selections.delete(tabId);
    for (const s of selections)
      this.journal.direct(connection.conversationId, connection.sink, { type: 'selection', ...s });
  }

  /** "Ask LumaTrail about this": the selection becomes a quote chip in the tab's panel. */
  addSelection(tabId: number, selection: { text: string; url: string; title: string }): void {
    const open = [...this.connections].filter(c => c.tabId === tabId);
    if (!open.length) {
      this.#selections.set(tabId, [...(this.#selections.get(tabId) ?? []), selection]);
      return;
    }
    for (const c of open) this.journal.direct(c.conversationId, c.sink, { type: 'selection', ...selection });
  }

  /**
   * The agent tools the worker runs: `save_file` and `create_brief`.
   * `save_file` follows the mode: in Ask mode the Save file card asks; in
   * Auto mode the file is saved. `create_brief` generates a cited Markdown
   * brief (src/lumatrail/document.ts) and always shows its preview on the
   * same card: nothing is saved until the user approves, in either mode.
   * Either way an existing file is never overwritten. Saving needs Chrome's
   * downloads permission, which only a user's click can allow: until it is
   * allowed, the card asks in Auto mode too, and the file is never saved
   * without it.
   */
  async #agentTool(
    conversationId: string,
    call: ToolCallRequest,
    signal: AbortSignal,
    model?: { providerId: string; model: string },
  ): Promise<{ text: string; isError: boolean }> {
    const args = (call.input ?? {}) as Record<string, unknown>;
    if (call.toolName === 'create_brief') {
      const brief = checkBrief(args);
      if (!brief.ok) return { text: `error INVALID_ARGUMENT (nothing saved)\n${brief.reason}`, isError: true };
      const doc = buildBrief(brief, {
        generatedAt: new Date().toISOString(),
        model: model?.model,
        provider: model?.providerId,
      });
      const saved = await this.#saveApproved(
        conversationId,
        { filename: brief.filename, content: doc.markdown, mimeType: 'text/markdown' },
        signal,
        {
          forceAsk: true,
          summary:
            `${doc.stats.sources} source(s) · ${doc.stats.claims} claim(s), ` +
            `${doc.stats.sourcedClaims} cited, ${doc.stats.unverifiedClaims} unverified`,
        },
      );
      if (saved.isError) return { text: saved.text.replace(/^save_file/, 'create_brief'), isError: true };
      const warnings = doc.warnings.length ? ` Warnings: ${doc.warnings.join(' ')}` : '';
      return {
        text:
          `${saved.text.replace(/^save_file/, 'create_brief')} ` +
          `Brief: ${doc.stats.sources} source(s), ${doc.stats.claims} claim(s) ` +
          `(${doc.stats.sourcedClaims} cited, ${doc.stats.unverifiedClaims} unverified).${warnings}`,
        isError: false,
      };
    }
    if (call.toolName === 'save_pdf') {
      const pdfCheck = checkPdf(args);
      if (!pdfCheck.ok) return { text: `error INVALID_ARGUMENT (nothing saved)\n${pdfCheck.reason}`, isError: true };
      let pdf;
      try {
        pdf = generatePdf({ title: pdfCheck.title, content: pdfCheck.content });
      } catch (error) {
        return { text: `error INVALID_ARGUMENT (nothing saved)\n${(error as Error).message}`, isError: true };
      }
      const saved = await this.#saveApproved(
        conversationId,
        { filename: pdfCheck.filename, content: pdf.content, mimeType: 'application/pdf' },
        signal,
        {
          forceAsk: true,
          summary: `PDF · ${pdf.pages} page(s)${pdf.redactions ? ` · ${pdf.redactions} redaction(s)` : ''}`,
          previewText: `# ${pdfCheck.title}\n\n${pdfCheck.content}`,
          prechecked: { filename: pdfCheck.filename, mimeType: 'application/pdf', bytes: pdf.bytes },
        },
      );
      if (saved.isError) return { text: saved.text.replace(/^save_file/, 'save_pdf'), isError: true };
      return {
        text: `${saved.text.replace(/^save_file/, 'save_pdf')} PDF: ${pdf.pages} page(s), generated on this device.`,
        isError: false,
      };
    }
    if (call.toolName === 'propose_memory') {
      const proposal = checkMemoryProposal(args);
      if (!proposal.ok) return { text: `error INVALID_ARGUMENT (nothing stored)\n${proposal.reason}`, isError: true };
      // Bind to evidence: quote must appear in the user's own messages
      // (role=user, non-attached text parts, not app-owned). Page text,
      // selections, tool results and assistant text never count.
      const branch = await activeBranch(conversationId);
      const userMessages = branch.flatMap(e =>
        e.type === 'message' && e.message.role === 'user' && !e.appOwned
          ? [
              {
                entryId: e.id,
                text: e.message.parts
                  .filter(part => part.type === 'text' && !part.attached)
                  .map(part => (part.type === 'text' ? part.text : ''))
                  .join('\n'),
              },
            ]
          : [],
      );
      const sourceEntryId = findEvidenceEntry(proposal.evidenceQuote, userMessages);
      if (!sourceEntryId)
        return {
          text: "error MEMORY_EVIDENCE_NOT_FOUND (nothing stored)\nThe evidence quote was not found in the user's own messages in this conversation, so the fact is not bound to user evidence. Do not propose page-derived facts.",
          isError: true,
        };
      // Bind the approval to the workspace/account generation at card
      // open: switching accounts while it is open must not land the
      // fact in the new account when Remember is clicked.
      const approvalWorkspace = await memoryWorkspace();
      const approvalBinding = { generation: memoryGeneration(), workspace: approvalWorkspace };
      const answer = await this.broker.open<'approve' | 'decline'>(
        conversationId,
        'memory-proposal',
        {
          workspace: approvalWorkspace === 'local-only' ? 'local-only memory on this device' : approvalWorkspace,
          fact: proposal.text,
          scope: proposal.scope,
          source: proposal.source,
          evidenceQuote: proposal.evidenceQuote,
          expiresAt: new Date(Date.now() + proposal.ttlMs).toISOString().slice(0, 10),
        },
        signal,
      );
      if (answer !== 'approve')
        return {
          text: 'propose_memory · the user declined; nothing was stored. Do not propose it again.',
          isError: true,
        };
      const fact = newMemoryFact(proposal, { conversationId, sourceEntryId });
      try {
        await addMemoryFact(fact, approvalWorkspace, approvalBinding);
      } catch (error) {
        if (error instanceof StaleMemoryViewError)
          return {
            text: 'propose_memory · the account/workspace changed while the approval card was open, so nothing was stored in either account. Ask again under the current account if still wanted.',
            isError: true,
          };
        throw error;
      }
      return {
        text: `propose_memory · approved and stored (${fact.scope}, expires ${new Date(fact.expiresAt).toISOString().slice(0, 10)}). It is sent to models only when the consent card's memory box is checked.`,
        isError: false,
      };
    }

    if (call.toolName === 'watch') {
      // Tool results go to the model: origin + path only, never query
      // strings/fragments (tokens, search terms) from the full watch URL.
      const minimizedWatchUrl = (raw: string) => {
        try {
          const u = new URL(raw);
          return `${u.origin}${u.pathname}`.slice(0, 120);
        } catch {
          return '(invalid url)';
        }
      };
      const describe = (w: WatchRecipe) =>
        `${w.id} · ${w.name} · ${watchStateAt(w, Date.now())}${w.pauseReason ? ` (${w.pauseReason})` : ''} · ${watchConditionLabel(w.condition)}` +
        ` · every ${w.intervalMinutes}m · ${w.runs}/${w.maxRuns} checks · ${minimizedWatchUrl(w.url)}` +
        `${w.nextRunAt && watchStateAt(w, Date.now()) === 'active' ? ` · next ${new Date(w.nextRunAt).toISOString()}` : ''}` +
        `${w.lastStatus ? ` · last: ${w.lastStatus}${w.lastValue ? ` (${w.lastValue})` : ''}` : ''}`;
      const findWatch = (watches: WatchRecipe[]) => {
        const key = String(args.idOrName ?? '')
          .trim()
          .toLowerCase();
        if (!key) return undefined;
        return (
          watches.find(w => w.id.toLowerCase() === key) ??
          watches.find(w => w.name.toLowerCase() === key) ??
          (watches.filter(w => w.name.toLowerCase().includes(key)).length === 1
            ? watches.find(w => w.name.toLowerCase().includes(key))
            : undefined)
        );
      };
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
      const parseCondition = (fallback?: WatchCondition): WatchCondition => ({
        kind: (str(args.conditionKind) ?? fallback?.kind ?? '') as WatchConditionKind,
        threshold: num(args.threshold) ?? fallback?.threshold,
        currency: str(args.currency) ?? fallback?.currency,
        text: str(args.text) ?? fallback?.text,
        count: num(args.count) ?? fallback?.count,
        conditions: Array.isArray(args.conditions)
          ? (args.conditions as Array<Record<string, unknown>>).map(c => ({
              kind: String(c.conditionKind ?? '') as WatchConditionKind,
              threshold: num(c.threshold),
              currency: str(c.currency),
              text: str(c.text),
              count: num(c.count),
              extract: str(c.extract) as WatchExtract | undefined,
              selector: str(c.selector),
            }))
          : fallback?.conditions,
      });

      if (args.action === 'list') {
        const watches = await syncWatchAlarms();
        return {
          text: watches.length
            ? `watch · ${watches.length} watch(es):\n${watches.map(describe).join('\n')}`
            : 'watch · no watches yet.',
          isError: false,
        };
      }

      if (args.action !== 'create' && args.action !== 'update') {
        const watches = await syncWatchAlarms();
        const watch = findWatch(watches);
        if (!watch)
          return {
            text: `error WATCH_NOT_FOUND\nNo watch matching "${args.idOrName}". Use watch list.`,
            isError: true,
          };
        if (args.action === 'delete' || args.action === 'pause') {
          // Model-initiated delete/pause needs the user's confirm card, like
          // create/update: page content must not talk the agent into silently
          // stopping or erasing a watch.
          if (args.action === 'pause' && watch.state !== 'active')
            return {
              text: `watch · "${watch.name}" is already ${watch.state}; nothing paused.`,
              isError: watch.state !== 'paused',
            };
          const watchBinding = await captureWatchBinding();
          const answer = await this.broker.open<'approve' | 'decline'>(
            conversationId,
            'watch-confirm',
            {
              title: args.action === 'delete' ? 'Delete this watch?' : 'Pause this watch?',
              approveLabel: args.action === 'delete' ? 'Delete watch' : 'Pause watch',
              name: watch.name,
              sourceLabel: watch.url,
              triggerLabel: watchConditionLabel(watch.condition),
              scheduleLabel: `every ${watch.intervalMinutes} min · ${watch.runs}/${watch.maxRuns} checks`,
              actionLabel: args.action === 'delete' ? 'delete watch and its history' : 'pause monitoring',
              scope:
                args.action === 'delete'
                  ? `Deletes "${watch.name}", its alarm, its check history and its alerts. This cannot be undone; a new watch would need a fresh baseline.`
                  : `Pauses "${watch.name}"; it stops checking until resumed. History and baseline are kept.`,
              warnings: [],
            },
            signal,
          );
          if (answer !== 'approve')
            return {
              text: `watch · the user declined; "${watch.name}" was not ${args.action === 'delete' ? 'deleted' : 'paused'}.`,
              isError: true,
            };
          try {
            await assertWatchBinding(watchBinding, 'Watch approval');
          } catch {
            return {
              text: `watch · the account changed while the approval card was open, so "${watch.name}" was not ${args.action === 'delete' ? 'deleted' : 'paused'} in either account. Ask again under the current account.`,
              isError: true,
            };
          }
          if (args.action === 'delete') {
            const { noticesRemoved } = await deleteWatchAndNotices(watch.id);
            return {
              text: `watch · deleted "${watch.name}", cleared its alarm and removed ${noticesRemoved} alert(s).`,
              isError: false,
            };
          }
          const paused = await serializedWatchMutation(current => {
            const target = current.find(w => w.id === watch.id);
            if (target) {
              target.state = 'paused';
              target.pauseReason = 'user';
              target.nextRunAt = undefined;
            }
            return { watches: current, result: target };
          }, watchBinding);
          return { text: `watch · "${watch.name}" is now ${paused?.state ?? 'paused'}.`, isError: false };
        }
        if (args.action === 'check') {
          if (watch.state !== 'active')
            return {
              text: `error WATCH_NOT_ACTIVE\n"${watch.name}" is ${watch.state}; resume it or create a new watch before checking.`,
              isError: true,
            };
          const manual = await checkWatchManually(watch.id);
          if (manual.rateLimited)
            return {
              text:
                `watch · "${watch.name}" was just checked; manual checks are limited to one per minute ` +
                `(retry in ${Math.ceil((manual.retryAfterMs ?? 0) / 1000)}s). Scheduled checks are unaffected.`,
              isError: false,
            };
          const checked = manual.watch;
          const last = checked?.history[checked.history.length - 1];
          return {
            text: `watch · checked: ${checked ? describe(checked) : watch.name}${last ? `\n${last.status}: ${last.detail}` : ''}`,
            isError: false,
          };
        }
        if (args.action === 'resume') {
          const state = watchStateAt(watch, Date.now());
          if (state === 'expired' || state === 'exhausted')
            return {
              text: `error WATCH_${state.toUpperCase()}\n"${watch.name}" is ${state} and cannot resume; create a new watch.`,
              isError: true,
            };
          if (watch.state !== 'paused')
            return { text: `watch · "${watch.name}" is already ${watch.state}; it keeps monitoring.`, isError: false };
          const resumed = await serializedWatchMutation(current => {
            const target = current.find(w => w.id === watch.id);
            if (target && target.state === 'paused') {
              if (target.pauseReason === 'product-changed') {
                target.variantFingerprint = undefined;
                target.baselineProduct = undefined;
                target.wasTrue = undefined;
                // Chat resume rebinds intended identity (.30.9),
                // exactly like the Settings resume path.
                if (target.pendingProduct) target.intendedProduct = target.pendingProduct;
                target.pendingProduct = undefined;
              }
              target.state = 'active';
              target.pauseReason = undefined;
              target.consecutiveFailures = 0;
              target.consecutiveBlocked = 0;
              target.nextRunAt = Date.now();
            }
            return { watches: current, result: target };
          });
          if (resumed?.state === 'active') void runWatchCheck(resumed.id).catch(() => undefined);
          const fresh = (await listWatches()).find(w => w.id === watch.id);
          return {
            text: `watch · "${watch.name}" is now ${fresh?.state ?? resumed?.state}; checking now.`,
            isError: false,
          };
        }
        return { text: `error INVALID_ARGUMENT\nUnknown watch action "${args.action}".`, isError: true };
      }

      // create / update: confirm card always; no network before approval.
      let existing: WatchRecipe | undefined;
      if (args.action === 'update') {
        existing = findWatch(await syncWatchAlarms());
        if (!existing)
          return {
            text: `error WATCH_NOT_FOUND\nNo watch matching "${args.idOrName}". Use watch list.`,
            isError: true,
          };
        const state = watchStateAt(existing, Date.now());
        if (state === 'expired' || state === 'exhausted')
          return {
            text: `error WATCH_${state.toUpperCase()}\n"${existing.name}" is ${state}; create a new watch.`,
            isError: true,
          };
      }
      const panelTabId = [...this.connections].find(c => c.conversationId === conversationId)?.tabId;
      const activeTab = str(args.url) || existing ? null : await this.scope.activePageTab(conversationId, panelTabId);
      if (!str(args.url) && !existing && !activeTab)
        return {
          text: 'error WATCH_NO_TAB\nCould not tell which tab to watch. Ask the user which page, or pass a url.',
          isError: true,
        };
      const remainingDays = existing
        ? Math.max(1, Math.ceil((existing.expiresAt - Date.now()) / 86_400_000))
        : undefined;
      const valid = validateWatchInput({
        name: str(args.name) ?? existing?.name ?? (activeTab?.title.slice(0, 80) || 'Watch'),
        url: str(args.url) ?? existing?.url ?? activeTab?.url ?? '',
        condition: parseCondition(existing?.condition),
        intervalMinutes: num(args.intervalMinutes) ?? existing?.intervalMinutes ?? 60,
        lifetimeDays: num(args.lifetimeDays) ?? remainingDays ?? 7,
        maxRuns: num(args.maxRuns) ?? existing?.maxRuns ?? 100,
        sourceKind: str(args.sourceKind),
        render: str(args.render),
        extract: (str(args.extract) as WatchExtract | 'auto' | undefined) ?? existing?.extract,
        selector: str(args.selector) ?? existing?.selector,
        onTrigger: str(args.onTrigger),
        windowHours: num(args.windowHours) ?? existing?.windowHours,
      });
      if (!valid.ok)
        return {
          text: `error INVALID_ARGUMENT (no watch ${existing ? 'updated' : 'created'})\n${valid.error}`,
          isError: true,
        };
      if (!existing && (await listWatches()).length >= WATCH_MAX_COUNT)
        return { text: `error WATCH_LIMIT\nAlready ${WATCH_MAX_COUNT} watches; delete one first.`, isError: true };
      // Bind approval to owner+generation at card open (.30.2): a
      // switch while deciding creates zero watches in either account.
      const watchBinding = await captureWatchBinding();
      // Honest card (.30.4 P1-04/P3): an update says Update with the
      // old→new schedule and remaining budget; an exact retry says
      // Already monitoring. Neither runs a check now.
      const identical = existing ? undefined : findIdenticalWatch(await listWatches(), valid.input, Date.now());
      const cardNow = Date.now();
      const updateSchedule = existing
        ? watchUpdateSchedule(
            existing,
            {
              intervalMinutes: valid.input.intervalMinutes,
              maxRuns: valid.input.maxRuns,
              expiresAt: num(args.lifetimeDays) ? cardNow + valid.input.lifetimeDays * 86_400_000 : existing.expiresAt,
            },
            cardNow,
          )
        : undefined;
      const answer = await this.broker.open<'approve' | 'decline'>(
        conversationId,
        'watch-confirm',
        existing
          ? {
              title: 'Update this watch?',
              approveLabel: 'Update watch',
              name: `${existing.name} (${existing.id})`,
              url: valid.input.url,
              sourceLabel: valid.input.url,
              triggerLabel: watchConditionLabel(valid.input.condition),
              scheduleLabel:
                `every ${existing.intervalMinutes} → ${valid.input.intervalMinutes} min · ` +
                `${existing.runs}/${valid.input.maxRuns} checks used · ${updateSchedule!.remaining} remaining · ` +
                `expires ${new Date(
                  num(args.lifetimeDays) ? cardNow + valid.input.lifetimeDays * 86_400_000 : existing.expiresAt,
                ).toISOString()}`,
              actionLabel: 'notify (desktop + in-panel notice)',
              nextCheckLabel: watchNextCheckLabel(updateSchedule!.nextRunAt, cardNow),
              scope:
                `Updates the same watch (${existing.id}); the check budget is preserved and no check runs now. ` +
                (updateSchedule!.state === 'active'
                  ? `Next check ${new Date(updateSchedule!.nextRunAt!).toISOString()}.`
                  : `After this update the watch is ${updateSchedule!.state}; monitoring ends.`) +
                (updateSchedule!.remaining === 1 ? ' One check remains; monitoring ends after it.' : ''),
              warnings: [
                'Static fetch, no JavaScript or sign-in pages.',
                'Runs on this device while Chrome is open.',
                "If the page can't be read you'll be told.",
              ],
            }
          : identical
            ? {
                title: 'Already monitoring',
                approveLabel: 'Keep existing watch',
                name: `${identical.name} (${identical.id})`,
                url: identical.url,
                sourceLabel: identical.url,
                triggerLabel: watchConditionLabel(identical.condition),
                scheduleLabel: `every ${identical.intervalMinutes} min · ${identical.runs}/${identical.maxRuns} checks`,
                nextCheckLabel: watchNextCheckLabel(identical.nextRunAt, cardNow),
                actionLabel: 'notify (desktop + in-panel notice)',
                scope:
                  `The same watch already exists (${identical.id}) with this exact schedule. ` +
                  'Keeping it creates no duplicate, runs no check now, and leaves counters and expiry unchanged.',
                warnings: ['Static fetch, no JavaScript or sign-in pages.'],
              }
            : {
                name: valid.input.name,
                url: valid.input.url,
                sourceLabel: valid.input.url,
                triggerLabel: watchConditionLabel(valid.input.condition),
                scheduleLabel: `every ${valid.input.intervalMinutes} min · ${valid.input.lifetimeDays} day(s) · max ${valid.input.maxRuns} checks`,
                actionLabel: 'notify (desktop + in-panel notice)',
                scope: watchConsentScope(valid.input),
                warnings: [
                  'Static fetch, no JavaScript or sign-in pages.',
                  'Runs on this device while Chrome is open; first check starts now.',
                  "If the page can't be read you'll be told.",
                ],
              },
        signal,
      );
      if (answer !== 'approve')
        return { text: `watch · the user declined; no watch was ${existing ? 'updated' : 'created'}.`, isError: true };
      try {
        await assertWatchBinding(watchBinding, 'Watch approval');
      } catch {
        return {
          text: `watch · the account changed while the approval card was open, so no watch was ${existing ? 'updated' : 'created'} in either account. Ask again under the current account.`,
          isError: true,
        };
      }
      const now = Date.now();
      // Set inside the mutation when a create reuses an existing recipe.
      let reused = false;
      const saved = await serializedWatchMutation(current => {
        if (existing) {
          const target = current.find(w => w.id === existing!.id);
          if (!target) return { result: undefined };
          const changedSource =
            target.url !== valid.input.url ||
            JSON.stringify(target.condition) !== JSON.stringify(valid.input.condition) ||
            target.extract !== valid.input.extract ||
            target.selector !== valid.input.selector;
          Object.assign(target, {
            name: valid.input.name,
            source: { kind: 'page' as const, url: valid.input.url, render: 'static' as const },
            url: valid.input.url,
            extract: valid.input.extract,
            selector: valid.input.selector,
            condition: valid.input.condition,
            intervalMinutes: valid.input.intervalMinutes,
            maxRuns: valid.input.maxRuns,
            windowHours: valid.input.windowHours,
            expiresAt: num(args.lifetimeDays) ? now + valid.input.lifetimeDays * 86_400_000 : target.expiresAt,
            // .30.4 P1-04: preserve budget, no immediate check, honest
            // final state (exhausted/expired have no next run).
            ...watchUpdateSchedule(
              target,
              {
                intervalMinutes: valid.input.intervalMinutes,
                maxRuns: valid.input.maxRuns,
                expiresAt: num(args.lifetimeDays) ? now + valid.input.lifetimeDays * 86_400_000 : target.expiresAt,
              },
              now,
            ),
            ...(changedSource
              ? {
                  wasTrue: undefined,
                  baselineHash: undefined,
                  baselineList: undefined,
                  baselineCurrency: undefined,
                  variantFingerprint: undefined,
                  baselineProduct: undefined,
                  // Source-changed update rebinds intended identity
                  // to the new name (.30.9); a rename-only update
                  // keeps the bound intended product.
                  intendedProduct: valid.input.name,
                  pendingProduct: undefined,
                  consecutiveFailures: 0,
                  consecutiveBlocked: 0,
                }
              : {}),
          });
          return { watches: current, result: target };
        }
        // Add / edit / retry are distinct (.30.3 P1-02):
        // - retry: a create identical in every material parameter
        //   (url, name, condition, interval, lifetime, maxRuns, extract,
        //   selector, window) returns the existing recipe, same ID;
        // - second create: same product, different schedule is a second
        //   independent watch (60 + 120 both stay active);
        // - edit: only the explicit update action mutates a recipe.
        // A create never silently rewrites another schedule.
        const duplicate = findIdenticalWatch(current, valid.input, now);
        if (duplicate) {
          reused = true;
          return { result: duplicate };
        }
        if (current.length >= WATCH_MAX_COUNT) return { result: undefined };
        const watch = newWatch(valid.input, now);
        return { watches: [...current, watch], result: watch };
      }, watchBinding);
      if (!saved)
        return { text: `error WATCH_LIMIT\nAlready ${WATCH_MAX_COUNT} watches; delete one first.`, isError: true };
      // Re-read after alarm sync: scheduling may have failed, and no
      // first sample exists yet (.30 P0-2 — never claim checked/active
      // monitoring that has not happened).
      const fresh = (await listWatches()).find(w => w.id === saved.id) ?? saved;
      if (fresh.schedulingError)
        return {
          text:
            `watch · ${existing ? 'updated' : 'created'} but scheduling failed: ${fresh.schedulingError} ` +
            'The watch exists but checks will not run until this is fixed; do not claim it is monitoring, and do not create a duplicate.',
          isError: true,
        };
      const hasSample = fresh.runs > 0 || fresh.history.length > 0;
      const freshState = watchStateAt(fresh, Date.now());
      // First check right after approval, without blocking the chat
      // reply — brand-new creates only (.30.4 P1-04): an update or an
      // exact retry never consumes a check.
      if (!existing && !reused && freshState === 'active' && !hasSample)
        void runWatchCheck(fresh.id).catch(() => undefined);
      const remaining = Math.max(0, fresh.maxRuns - fresh.runs);
      const verb = existing
        ? 'updated'
        : reused
          ? 'already monitoring — already existed with this exact schedule (retry — same watch, no duplicate created, unchanged)'
          : 'created';
      return {
        text:
          `watch · ${verb} and ${freshState}: ${describe(fresh)}. ` +
          (existing
            ? `No check ran for this update; ${remaining} check(s) remaining` +
              (freshState === 'active' && fresh.nextRunAt
                ? `, next check ${new Date(fresh.nextRunAt).toISOString()}. `
                : `; monitoring has ended (${freshState}). `)
            : reused
              ? 'No check ran and counters/expiry are unchanged. '
              : hasSample
                ? 'A check has already run. '
                : 'First check pending — no sample yet, so do not claim a price/result was seen. ') +
          (freshState === 'active'
            ? 'Tell the user it keeps monitoring after an alert and can be paused/deleted in chat.'
            : 'Do not claim it is monitoring.'),
        isError: false,
      };
    }

    if (call.toolName === 'calendar_freebusy') {
      const grant = this.#consents.get(conversationId)?.grant;
      if (!grant?.dataClasses.includes('calendar'))
        return {
          text: 'error CALENDAR_CONSENT\nThe consent card calendar box was not checked, so no calendar data was requested. Ask the user to allow it on the next run.',
          isError: true,
        };
      try {
        return { text: await queryFreeBusy(String(args.start ?? ''), String(args.end ?? '')), isError: false };
      } catch (e) {
        return { text: `error CALENDAR\n${e instanceof Error ? e.message : String(e)}`, isError: true };
      }
    }
    if (['gmail_search', 'drive_search', 'drive_read', 'github_repo'].includes(call.toolName)) {
      const cat = call.toolName.startsWith('gmail') ? 'gmail' : call.toolName.startsWith('drive') ? 'drive' : 'github';
      const grant = this.#consents.get(conversationId)?.grant;
      if (!grant?.dataClasses.includes(cat as never))
        return {
          text: `error CONNECTOR_CONSENT\nThe consent card ${cat} box was not checked, so no ${cat} data was requested.`,
          isError: true,
        };
      // .30 P1: the grant names an account; a changed/unknown account
      // since consent refuses before any provider read.
      const capturedAccount = this.#connectorGrantAccounts.get(conversationId)?.[cat];
      if (!connectorAccountMatches(capturedAccount, connectorAccountId(cat)))
        return {
          text: `error CONNECTOR_ACCOUNT_CHANGED\nThe ${cat} account is not the one named on the consent card (or it could not be verified), so no ${cat} data was requested. Ask the user to allow it again on the next run.`,
          isError: true,
        };
      try {
        const text =
          call.toolName === 'gmail_search'
            ? await gmailSearch(String(args.query ?? ''))
            : call.toolName === 'drive_search'
              ? await driveSearch(String(args.query ?? ''))
              : call.toolName === 'drive_read'
                ? await driveRead(String(args.fileId ?? ''))
                : await githubRepo(String(args.owner ?? ''), String(args.repo ?? ''));
        return { text, isError: false };
      } catch (e) {
        return { text: `error CONNECTOR\n${e instanceof Error ? e.message : String(e)}`, isError: true };
      }
    }
    if (call.toolName === 'vault_login' || call.toolName === 'vault_logout') {
      const tabs = await this.scope.tabsOf(conversationId);
      const tabId = typeof args.tabId === 'number' && tabs.includes(args.tabId) ? args.tabId : tabs[0];
      if (tabId === undefined) return { text: `error NO_TAB\nNo tab in this conversation.`, isError: true };
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const trusted = tab?.url ? trustedOrigin(tab.url) : null;
      if (!trusted)
        return { text: `error ORIGIN\nCannot verify this tab's origin; sign-in is the user's step.`, isError: true };
      if (call.toolName === 'vault_logout') {
        const answer = await this.broker.open<'approve' | 'decline'>(
          conversationId,
          'vault-logout',
          { origin: trusted.origin },
          signal,
          { tabId },
        );
        if (answer !== 'approve')
          return { text: 'vault_logout · the user declined; nothing was clicked.', isError: true };
        const out = await vaultLogout(tabId, trusted.origin);
        return {
          text: `vault_logout · ${out.status} on ${trusted.origin}.`,
          isError: !out.ok,
        };
      }
      if (!vaultSession.unlocked)
        return {
          text: 'error VAULT_LOCKED\nThe vault is locked. Ask the user to unlock it in Settings → Memory → Vault, then retry; or hand sign-in to the user.',
          isError: true,
        };
      const matches = loginsForOrigin(listLogins(), tab!.url!);
      if (!matches.length)
        return {
          text: `error NO_LOGIN\nNo saved vault login for ${trusted.origin} (exact origin only). Sign-in is the user's step; do not ask for the password in chat.`,
          isError: true,
        };
      let chosen = matches.length === 1 && matches[0].permission === 'auto' ? matches[0] : null;
      if (!chosen) {
        const answer = await this.broker.open<string>(
          conversationId,
          'vault-login',
          {
            origin: trusted.origin,
            verified: trusted.verified,
            loopback: trusted.loopback,
            logins: matches.map(maskedLogin),
          },
          signal,
          { tabId },
        );
        chosen = matches.find(l => `approve:${l.id}` === answer) ?? null;
        if (!chosen)
          return {
            text: 'vault_login · the user declined; nothing was filled. Do not retry another way.',
            isError: true,
          };
      }
      const filled = await fillVaultLogin(tabId, chosen, true);
      if (!filled.ok)
        return {
          text: `error VAULT_LOGIN_${filled.status.toUpperCase().replaceAll('-', '_')}\nSign-in did not complete (${filled.status}); hand it to the user if it persists.`,
          isError: true,
        };
      return {
        text:
          filled.status === 'otp-step'
            ? `vault_login · credentials submitted on ${trusted.origin}; the site now asks for a one-time code — that is the user's step (ask_user takeover).`
            : `vault_login · ${filled.status} on ${trusted.origin}. Verify signed-in state by observing the page; do not assume success.`,
        isError: false,
      };
    }
    if (call.toolName !== 'save_file') return { text: `error: ${call.toolName} is not available.`, isError: true };
    return this.#saveApproved(
      conversationId,
      { filename: args.filename, content: args.content, mimeType: args.mimeType },
      signal,
      {},
    );
  }

  /** The approved file-save path shared by `save_file` and `create_brief`. */
  async #saveApproved(
    conversationId: string,
    file: { filename: unknown; content: unknown; mimeType: unknown },
    signal: AbortSignal,
    options: {
      forceAsk?: boolean;
      summary?: string;
      /** Preview shown instead of the raw content (PDF bytes are not readable). */
      previewText?: string;
      /** Already-validated name/type/size, for generated binary files. */
      prechecked?: { filename: string; mimeType: string; bytes: number };
    },
  ): Promise<{ text: string; isError: boolean }> {
    const rawCheck = options.prechecked
      ? { ok: true as const, ...options.prechecked }
      : checkSave(file as Record<string, unknown>);
    if (!rawCheck.ok) return { text: `error INVALID_ARGUMENT (nothing saved)\n${rawCheck.reason}`, isError: true };
    const check = rawCheck;
    // .30: CSV formula neutralisation before preview, so the card shows
    // exactly what will be saved.
    const content = check.mimeType === 'text/csv' ? sanitizeCsvContent(String(file.content)) : String(file.content);
    let saveAs = false;
    const canSave = () => chrome.permissions.contains({ permissions: ['downloads'] }).catch(() => false);
    if (options.forceAsk || (this.#modes.get(conversationId) ?? 'ask') === 'ask' || !(await canSave())) {
      const answer = await this.broker.open<'save' | 'save-as' | 'discard'>(
        conversationId,
        'save-file',
        {
          filename: check.filename,
          mimeType: check.mimeType,
          bytes: check.bytes,
          // The whole brief (bounded) so the approval is on what will be
          // saved, not a stub; plain files get a generous preview too.
          preview: (options.previewText ?? content).slice(0, options.forceAsk ? 12_000 : 4_000),
          previewTotal: (options.previewText ?? content).length,
          previewShown: Math.min((options.previewText ?? content).length, options.forceAsk ? 12_000 : 4_000),
          ...(options.summary ? { summary: options.summary } : {}),
        },
        signal,
      );
      if (answer !== 'save' && answer !== 'save-as') {
        return { text: 'save_file · the user discarded the file; nothing was saved.', isError: true };
      }
      saveAs = answer === 'save-as';
    }
    if (!(await canSave())) {
      return {
        text: "error SAVE_FAILED (not saved)\nSaving files needs Chrome's downloads permission, which the user has not allowed.",
        isError: true,
      };
    }
    const saved = await saveText({ filename: check.filename, content, mimeType: check.mimeType }, saveAs).catch(
      (error: Error) => ({ state: 'interrupted' as const, error: error.message, name: check.filename, downloadId: -1 }),
    );
    if (saved.state !== 'complete') {
      return {
        text: `error SAVE_FAILED (not saved)\nThe download did not complete: ${saved.error ?? 'interrupted'}.`,
        isError: true,
      };
    }
    const entry = await appendEntry(conversationId, {
      type: 'ui',
      kind: 'download',
      data: { name: saved.name, downloadId: saved.downloadId, bytes: check.bytes },
    });
    this.emit(conversationId, {
      type: 'message_end',
      entry: {
        kind: 'download',
        id: entry.id,
        name: saved.name,
        downloadId: saved.downloadId,
        bytes: check.bytes,
        at: entry.at,
      },
    });
    // The name can differ for other reasons too: the user chose another in Save as…, or Chrome changed it.
    const note =
      saved.name === check.filename
        ? ''
        : isNumberedCopy(saved.name, check.filename)
          ? `; a file named ${quote(check.filename, 120)} was already there, so a number was added`
          : `; it was saved under that name instead of ${quote(check.filename, 120)}`;
    return {
      text: `save_file · saved ${quote(saved.name, 120)} (${check.bytes} bytes)${saveAs ? '' : ' in the Downloads folder'}${note}.`,
      isError: false,
    };
  }

  /**
   * "Screenshot of this tab": taken through the layer's `screenshot`, so its masking applies, in a session of its own
   * that ends with the capture. It becomes an image attachment for the next message. A tab a working run holds is not
   * captured.
   */
  async #screenshotTab(connection: PanelConnection, tabId: number, conversationId: string | null): Promise<void> {
    const say = (message: string) => this.journal.direct(conversationId, connection.sink, { type: 'error', message });
    const owner = await this.scope.conversationOf(tabId);
    if ((owner && this.#runs.has(owner)) || (conversationId && this.#runs.has(conversationId))) {
      return say('The agent is working in this tab. Stop it first, or wait until it finishes.');
    }
    const controller = await controllerReady;
    await this.permissions.ready();
    const session = createAgentSession(controller, {
      urlPolicy: { allow: [], deny: [], blocked: this.permissions.blockedSites() },
    });
    let result;
    try {
      session.shareTab(tabId);
      result = await session.call('screenshot', { tabId });
    } catch (error) {
      result = { ok: false, text: String((error as Error)?.message ?? error) };
    } finally {
      await controller.closeSession(session);
    }
    const data = result.ok ? (result as { data?: { base64?: string; mimeType?: string } }).data : undefined;
    if (!data?.base64) return say('This tab cannot be captured: Chrome does not let extensions capture its own pages.');
    const mimeType = data.mimeType ?? 'image/png';
    const bytes = Uint8Array.from(atob(data.base64), c => c.charCodeAt(0));
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const ref = { id: newId(), name: `screenshot-${stamp}.png`, mimeType, size: bytes.length };
    await putBlob({
      ...ref,
      conversationId: '',
      owner: await ensurePrincipal(),
      data: new Blob([bytes], { type: mimeType }),
      createdAt: new Date().toISOString(),
    });
    this.journal.direct(conversationId, connection.sink, {
      type: 'attached',
      ref,
      preview: await thumbnail(data.base64, mimeType),
    });
  }

  /**
   * `/compact`: during a run, compaction at the next turn boundary; otherwise now, with the conversation's model and
   * the settings a run would use.
   */
  async #compact(conversationId: string): Promise<void> {
    const run = this.#runs.get(conversationId);
    if (run) {
      run.loop?.requestCompaction();
      return;
    }
    // One standalone compaction per conversation, registered synchronously
    // (.30.1 P1-1): Stop jumps the panel queue, so the abort controller must
    // exist before the first await — otherwise a Stop pressed while this
    // command was still starting found nothing to abort and the summary
    // committed anyway. A second /compact while one runs is a no-op, never
    // a second summary racing the first.
    if (this.#compactions.has(conversationId)) return;
    const controller = new AbortController();
    this.#compactions.set(conversationId, controller);
    this.emit(conversationId, { type: 'compacting', active: true });
    try {
      const conversation = await getConversation(conversationId);
      if (!conversation) return;
      if (controller.signal.aborted) {
        await this.#notice(conversationId, 'Compaction stopped. Nothing was changed.', 'info');
        return;
      }
      await this.#notice(conversationId, 'Compacting earlier steps… press Stop to cancel.', 'info');
      const model = await resolveModel(await livePair(conversationId));
      const settings = (await settingsStorage.get()) ?? DEFAULT_SETTINGS;
      // A standalone compaction sends a summary request, so it needs the
      // same explicit decision as a run, before anything is released.
      const consent = this.#consentSession(conversationId, model, controller.signal);
      const grant = await consent.ask(consent.proposal(['prior-history']), { requirePresent: true });
      // Stop while the consent card was open: nothing is sent, nothing commits.
      if (controller.signal.aborted) {
        await this.#notice(conversationId, 'Compaction stopped. Nothing was changed.', 'info');
        return;
      }
      if (!grant) {
        await this.#notice(conversationId, 'Compaction was not approved, so nothing was sent.', 'info');
        return;
      }
      if (!grant.dataClasses.includes('prior-history')) {
        await this.#notice(
          conversationId,
          'Compaction summarises earlier history, so it needs that box checked. Nothing was sent.',
          'info',
        );
        return;
      }
      const compact = model.profile.contextWindow <= COMPACT_CONTEXT_MAX;
      const tools = toolsForRun({ vision: model.profile.vision && grant.screenshotsAllowed, compact });
      const system = agentSystemPrompt({
        responseLanguage: settings.responseLanguage,
        tools: tools.map(t => t.name),
        customInstructions: settings.customInstructions,
        compact,
      });
      const unverified = new Set(((await getRun(conversationId))?.debt ?? []).map(d => d.toolCallId));
      const result = await runCompaction({
        conversationId,
        model,
        fixedChars: system.length + JSON.stringify(tools.map(t => [t.name, t.description, t.parameters])).length,
        unverified,
        signal: controller.signal,
        consentCheck: consent.check,
        messages: branch =>
          toModelMessages(branch, {
            vision: model.profile.vision,
            unverified,
            exclude: consent.scope().exclude,
          }),
      });
      if (model.reasoningDropped) await this.#notice(conversationId, REASONING_DROPPED, 'info');
      if (!result) {
        await this.#notice(
          conversationId,
          controller.signal.aborted
            ? 'Compaction stopped. Nothing was changed; the conversation is as it was.'
            : 'Nothing to compact yet: the conversation is still short.',
          'info',
        );
        return;
      }
      this.emit(conversationId, {
        type: 'compacted',
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
      });
      for (const n of result.notices)
        this.emit(conversationId, { type: 'message_end', entry: { kind: 'notice', ...n } });
    } catch (error) {
      if (controller.signal.aborted)
        await this.#notice(conversationId, 'Compaction stopped. Nothing was changed.', 'info');
      else {
        const message = error instanceof ModelUnavailable ? error.message : String((error as Error)?.message ?? error);
        await this.#notice(conversationId, message, 'error');
      }
    } finally {
      if (this.#compactions.get(conversationId) === controller) this.#compactions.delete(conversationId);
      this.emit(conversationId, { type: 'compacting', active: false });
    }
  }

  async #setMode(conversationId: string, mode: Conversation['mode']): Promise<void> {
    const conversation = await getConversation(conversationId);
    if (!conversation || conversation.mode === mode) return;
    const updated = await updateConversation(conversationId, { mode });
    if (this.#modes.has(conversationId)) this.#modes.set(conversationId, mode);
    await appendEntry(conversationId, { type: 'mode_change', mode });
    if (updated) this.emit(conversationId, { type: 'conversation', conversation: updated });
  }

  /**
   * A model or effort chosen in a picker: the conversation's live pair, and the settings, so the latest choice is the
   * default for new conversations. A run going on keeps its own; the next run takes it.
   */
  async #setModel(conversationId: string, pair: LivePair): Promise<void> {
    if (!(await getConversation(conversationId))) return;
    await this.#writeLive(conversationId, pair);
    await settingsStorage.set(s => ({ ...s, defaultModel: pair.model, reasoning: pair.reasoning }));
  }

  /** Writes a live pair to `storage.session` and tells the conversation's panels. */
  async #writeLive(conversationId: string, pair: LivePair): Promise<void> {
    const pairOf = (p: LivePair): LivePair => ({
      model: { providerId: p.model.providerId, model: p.model.model },
      reasoning: p.reasoning,
    });
    const next = pairOf(pair);
    const stored = await getLive(conversationId);
    if (stored && JSON.stringify(pairOf(stored)) === JSON.stringify(next)) return;
    await setLive(conversationId, next);
    this.emit(conversationId, { type: 'live', pair: next });
  }

  /**
   * Shares a tab the user chose (@, Continue here) with a conversation. A tab another conversation holds is moved only
   * after the user agrees; a tab on a blocked site stays out, and the panel says why.
   */
  async #shareTab(
    connection: PanelConnection,
    conversationId: string,
    tabId: number,
    origin: 'user',
  ): Promise<boolean> {
    let result = await this.scope.add(conversationId, tabId, origin);
    if (!result.ok && result.reason === 'owned') {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const answer = await this.broker.open<string>(
        conversationId,
        'confirm',
        { question: 'move-tab', title: tab?.title ?? '' },
        new AbortController().signal,
        { tabId },
      );
      if (answer !== 'yes') return false;
      if (result.owner && this.#runs.has(result.owner)) {
        this.journal.direct(conversationId, connection.sink, { type: 'error', message: 'scope.ownerRunning' });
        return false;
      }
      result = await this.scope.add(conversationId, tabId, origin, { move: true });
    }
    if (!result.ok) {
      this.journal.direct(conversationId, connection.sink, {
        type: 'error',
        message: result.reason === 'blocked' ? 'scope.blocked' : 'scope.gone',
      });
      return false;
    }
    return true;
  }

  async #setStatus(record: RunRecord, status: RunStatus, reason?: string): Promise<void> {
    record.status = status;
    record.reason = reason;
    // A refused write means a terminal cancel (or a newer run) already
    // owns the record: do not re-announce the stale status (.30.4).
    if (!(await putRun(record))) return;
    const conversation = await updateConversation(record.conversationId, { status, outcome: record.outcome });
    this.emit(record.conversationId, {
      type: 'run_status',
      status,
      outcome: record.outcome,
      reason,
      startedAt: record.startedAt,
      runId: record.runId,
      buildId: record.buildId ?? BUILD_ID,
    });
    await this.scope.status(record.conversationId, status, conversation?.title ?? '');
    void this.border.status(record.conversationId, status).catch(() => undefined);
  }

  /** Continue and Resume: a new run on the same context, opened by a note. */
  async #continue(conversationId: string, from: RunStatus, note: string): Promise<void> {
    if (this.#runs.has(conversationId)) return;
    const previous = await getRun(conversationId);
    if (previous?.status !== from) return;
    await this.#start(conversationId, { note, restore: previous });
  }

  async #start(conversationId: string, options: { note?: string; restore?: RunRecord } = {}): Promise<void> {
    if (options.note) await new RunWriter(conversationId, 'note').appNote(options.note);
    this.#launch(conversationId, options.restore);
  }

  /**
   * Starts a run. Its model and effort are the pair given (the message's), or the live pair read now, before anything
   * awaits, so a choice made while the run starts applies to the next run.
   */
  #launch(conversationId: string, restore?: RunRecord, pair?: LivePair): void {
    const epoch = currentWipeEpoch();
    const starting = pair ? Promise.resolve(pair) : livePair(conversationId);
    starting.catch(() => undefined);
    const controller = new AbortController();
    const runId = newId();
    let loopRef: AgentLoop | undefined;
    const done = (async () => {
      const conversation = (await getConversation(conversationId))!;
      // Obligations, receipts, page evidence and unresolved outcomes
      // carry across runs in this conversation (.30.2): a follow-up
      // ("check that watch now", "continue") must neither erase an
      // unproved obligation nor re-demand a proved one.
      const previous = restore ?? (await getRun(conversationId).catch(() => undefined));
      const now = new Date().toISOString();
      const record: RunRecord = {
        conversationId,
        runId,
        buildId: BUILD_ID,
        assisted: !!restore,
        leafEntryId: conversation.leafId,
        status: 'running',
        steering: [],
        turns: 0,
        usage: ZERO_USAGE,
        debt: restore?.debt ?? [],
        unresolved: previous?.unresolved ?? [],
        receipts: previous?.receipts ?? [],
        obligations: previous?.obligations ?? [],
        pageEvidence: previous?.pageEvidence ?? [],
        settledObligations: previous?.settledObligations ?? [],
        checkpoints: [],
        guards: restore?.guards ?? EMPTY_GUARDS,
        tabs: conversation.tabs,
        startedAt: now,
        updatedAt: now,
      };
      this.#records.set(conversationId, record);
      noteActivity('run');
      // Counted here, before the model resolves, since every run that starts is counted when it ends.
      void count('runs.started');
      await this.#setStatus(record, 'running');
      let end: LoopEnd | undefined;
      try {
        const model = await resolveModel(await starting);
        const settings = (await settingsStorage.get()) ?? DEFAULT_SETTINGS;
        record.model = await runModel(model.ref);
        if (record.model) {
          // Written now, so a run the restart cuts still counts its model's outcome.
          await putRun(record);
          void runStarted(record.model, model.reasoning, conversation.mode, model.profile.vision, this.#runs.size > 1);
        }
        this.#modes.set(conversationId, conversation.mode);
        // Explicit model consent (Next-Step §C2): the user's decision comes
        // before the session opens and before any data is released. A
        // restored run asks again unless an explicit remembered
        // grant still matches this exact binding.
        const branch = await activeBranch(conversationId);
        const sinceEntryId = [...branch]
          .reverse()
          .find(e => e.type === 'message' && e.message.role === 'user' && !e.appOwned)?.id;
        const memoryFacts = await memoryWorkspace()
          .then(ws => listMemoryFacts(ws))
          .catch(() => []);
        const consent = this.#consentSession(
          conversationId,
          model,
          controller.signal,
          sinceEntryId,
          settings.profileName,
          memoryFacts.length > 0,
        );
        const present = presentOptional(branch, sinceEntryId);
        if (settings.profileName.trim() && !present.includes('profile')) present.push('profile');
        if (memoryFacts.length && !present.includes('memory')) present.push('memory');
        if (
          (await getCalendarClientId().catch(() => '')) &&
          (await calendarConnected().catch(() => false)) &&
          !present.includes('calendar')
        )
          present.push('calendar');
        for (const k of ['gmail', 'drive', 'github'] as const)
          if (
            (await getConnectorClientId(k).catch(() => '')) &&
            (await connectorConnected(k).catch(() => false)) &&
            !present.includes(k)
          )
            present.push(k);
        const proposal = consent.proposal(present);
        const grant = await consent.ask(proposal);
        if (!grant) {
          await this.#notice(conversationId, MODEL_CONSENT_REFUSED, 'info');
          // Terminal refusal (.30.5 P1-03): the refused goal ends here.
          // Its obligations and any pending question must not judge the
          // next, unrelated answer; resuming takes a visible new user
          // message plus a fresh consent decision.
          record.obligations = [];
          record.pendingQuestion = undefined;
          record.outcome = 'failed';
          await this.#setStatus(record, 'failed', 'Model consent was not approved; nothing was sent.');
          return;
        }
        if (grant.dataClasses.includes('profile') && settings.profileName.trim()) consent.noteProfileSent();
        if (grant.dataClasses.includes('memory') && memoryFacts.length) consent.noteMemorySent();
        record.consent = consent.gate.serialize();
        await putRun(record);
        this.emit(conversationId, {
          type: 'consent_scope',
          historyOff:
            !grant.dataClasses.includes('prior-history') &&
            branch.some(
              e =>
                e.id !== sinceEntryId &&
                e.type === 'message' &&
                !e.appOwned &&
                (e.message.role === 'user' || e.message.role === 'assistant') &&
                e.message.parts.some(p => p.type === 'text' && !p.attached && p.text),
            ),
        });
        const session = await this.#openSession(conversationId);
        record.tabs = session.tabIds();
        const allowScreenshots = grant.screenshotsAllowed && model.profile.vision;
        const compact = model.profile.contextWindow <= COMPACT_CONTEXT_MAX;
        const tools = toolsForRun({ vision: model.profile.vision && allowScreenshots, compact });
        const initialOrigins: string[] = [];
        for (const tabId of session.tabIds()) {
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          if (tab?.url) {
            try {
              initialOrigins.push(new URL(tab.url).origin);
            } catch {
              // not a web origin; not part of the scope
            }
          }
        }
        const consentCheck = consent.check;
        const fallback = await this.#fallbackOptions(conversationId, model, controller.signal);
        // One-use approval ledger scoped to this run: writes on origins outside the scope are prompted.
        session.approvals = createRunApprovals(initialOrigins).port;
        session.outcomes = outcomeStore().port;
        const loop = new AgentLoop({
          conversationId,
          runId,
          startedAt: record.startedAt,
          model,
          system: agentSystemPrompt({
            responseLanguage: settings.responseLanguage,
            tools: tools.map(t => t.name),
            customInstructions: settings.customInstructions,
            // The profile name is sent only when this run's grant names it.
            profileName: grant.dataClasses.includes('profile') ? settings.profileName : undefined,
            memoryBlock: grant.dataClasses.includes('memory')
              ? (memoryPromptBlock(memoryFacts) ?? undefined)
              : undefined,
            compact,
          }),
          tools,
          mode: () => this.#modes.get(conversationId) ?? conversation.mode,
          layer: layerPort(session, this.border),
          host: this.#host(conversationId, session),
          signal: controller.signal,
          emit: event => this.emit(conversationId, event),
          // Turns per segment (BUG-01): the loop checkpoints and auto-continues
          // on progress for up to 3 segments; consent/approvals unchanged.
          turnCap: Math.max(1, Math.min(settings.turnCap, 30)),
          segments: { maxSegments: settings.maxSegments },
          allowScreenshots,
          consentCheck,
          consentScope: consent.scope,
          ...(fallback.modelFallback ? { modelFallback: fallback.modelFallback } : {}),
          onModelUsage: fallback.onModelUsage,
          thumbnail,
          agentTool: (call, signal) => this.#agentTool(conversationId, call, signal, model.ref),
          restore: {
            debt: (restore?.debt ?? []) as DebtEntry[],
            guards: restore?.guards ?? EMPTY_GUARDS,
            unresolved: previous?.unresolved ?? [],
            receipts: previous?.receipts ?? [],
            obligations: (previous?.obligations ?? []) as never,
            pageEvidence: previous?.pageEvidence ?? [],
            settledObligations: previous?.settledObligations ?? [],
          },
          takeSteering: () => {
            const queue = this.#queues.get(conversationId)?.splice(0) ?? [];
            if (queue.length) this.#emitQueue(conversationId);
            return queue.map(q => q.text);
          },
        });
        const active = this.#runs.get(conversationId);
        if (active?.runId === runId) active.loop = loop;
        loopRef = loop;
        loop.hasSteering = () => (this.#queues.get(conversationId)?.length ?? 0) > 0;
        end = await loop.run();
        record.turns += end.turns;
        record.usage = addUsage(record.usage, end.usage);
        record.outcome = end.outcome;
        record.debt = loop.debt;
        record.unresolved = loop.unresolved;
        record.receipts = loop.receipts;
        record.obligations = loop.obligations;
        record.pageEvidence = loop.pageEvidence;
        record.settledObligations = loop.settledObligations;
        record.checkpoints = loop.checkpoints;
        record.guards = loop.guards.state;
        record.pendingQuestion =
          end.status === 'awaiting_user'
            ? {
                id: `q-${runId}`,
                question: end.summary ?? end.reason ?? 'Waiting for your answer.',
                askedAt: new Date().toISOString(),
                obligationIds: loop.obligations.map(o => o.id ?? '').filter(Boolean),
                taskSummary: loop.obligations.map(requestedEffectLabel).join('; ') || 'the requested step',
              }
            : undefined;
        if (end.status === 'failed' && end.reason) await this.#notice(conversationId, end.reason, 'error');
        if (end.status === 'stopped') {
          await this.#notice(conversationId, STOPPED_BY_USER, 'info');
          await new RunWriter(conversationId, runId).appNote(STOPPED_NOTE);
        }
        await this.#setStatus(record, end.status, end.reason);
        // Finished-task alerts are for action/background outcomes only
        // (.30.6): a chat/information/draft answer must not alert as a
        // finished task. The loop does not expose intent, so derive it
        // from the triggering message plus what is new this run —
        // restored obligations/receipts from an earlier goal (in
        // `previous`) never count on their own.
        const priorObligations = new Set(
          ((previous?.obligations ?? []) as Array<{ id?: string }>).map(o => o.id).filter(Boolean),
        );
        const priorSettled = new Set(previous?.settledObligations ?? []);
        const receiptKey = (r: { id?: string; tool: string; verb?: string; subject: string; at: string }) =>
          r.id ?? `${r.tool}|${r.verb ?? ''}|${r.subject}|${r.at}`;
        const priorReceipts = new Set((previous?.receipts ?? []).map(receiptKey));
        const priorEvidence = new Set(
          (previous?.pageEvidence ?? []).map(e => e.id ?? `${e.tool}|${e.target}|${e.at ?? ''}`),
        );
        const priorUnresolved = new Set(
          (previous?.unresolved ?? []).map(u => `${u.tool}|${u.verb ?? ''}|${u.subject}|${u.state}`),
        );
        const triggering = [...branch]
          .reverse()
          .find(e => e.type === 'message' && e.message.role === 'user' && !e.appOwned);
        const triggeringText =
          triggering?.type === 'message'
            ? triggering.message.parts
                .filter(p => p.type === 'text' && !p.attached)
                .map(p => (p.type === 'text' ? p.text : ''))
                .join('\n')
            : '';
        const alertWorthy = shouldNotifyFinished({
          status: end.status,
          outcome: end.outcome,
          intent: triggeringText ? classifyRequestIntent(triggeringText) : undefined,
          newObligations: loop.obligations.filter(o => !o.id || !priorObligations.has(o.id)).length,
          settledObligations: loop.settledObligations.filter(id => !priorSettled.has(id)).length,
          // Same mutating filter the loop uses for receipt lines: watch
          // list/check are reads, not actions.
          // Mutating receipts only (.30.8 P0-10): a gmail_search /
          // drive / github / calendar read never alerts an answer.
          newReceipts: loop.receipts.filter(
            r =>
              !priorReceipts.has(receiptKey(r)) &&
              !['gmail_search', 'drive_search', 'drive_read', 'github_repo', 'calendar_freebusy'].includes(r.tool) &&
              (r.tool !== 'watch' || !['list', 'check'].includes(r.verb ?? '')),
          ).length,
          newPageEvidence: loop.pageEvidence.filter(
            e => !priorEvidence.has(e.id ?? `${e.tool}|${e.target}|${e.at ?? ''}`),
          ).length,
          unresolved: loop.unresolved.filter(
            u => !priorUnresolved.has(`${u.tool}|${u.verb ?? ''}|${u.subject}|${u.state}`),
          ).length,
        });
        if (alertWorthy && !(await this.#inView(conversationId))) {
          await notifyFinished(
            conversationId,
            end.outcome === 'success',
            (await this.scope.tabsOf(conversationId))[0],
            runId,
            epoch,
            conversation.owner,
          ).catch(() => undefined);
        }
      } catch (error) {
        const message = error instanceof ModelUnavailable ? error.message : `The run failed: ${String(error)}`;
        await this.#notice(conversationId, message, 'error');
        record.outcome = 'failed';
        await this.#setStatus(record, 'failed', message);
      } finally {
        if (wipeEpochCurrent(epoch)) runEnded(record, end ?? {});
        this.#runs.delete(conversationId);
        this.#records.delete(conversationId);
        this.broker.withdrawAll(conversationId);
        // When a run ends the debugger is detached; the next run attaches again and starts fresh.
        await this.#closeSession(conversationId);
        // A message queued as the run was ending is sent now, as the next message. Stop gave the queue back already.
        if (!controller.signal.aborted && wipeEpochCurrent(epoch)) await this.#sendQueued(conversationId);
        // `/compact` that reached the run after its last turn is done now.
        if (wipeEpochCurrent(epoch) && loopRef?.compactionPending && !this.#runs.has(conversationId))
          await this.#compact(conversationId);
      }
    })();
    this.#runs.set(conversationId, { runId, controller, done, epoch });
    void this.#watchdog();
    void done.then(() => this.#watchdog());
  }

  async #sendQueued(conversationId: string): Promise<void> {
    const left = this.#queues.get(conversationId)?.splice(0) ?? [];
    if (!left.length || this.#runs.has(conversationId) || !(await getConversation(conversationId))) return;
    this.#emitQueue(conversationId);
    for (const item of left) {
      const entry = await appendEntry(conversationId, {
        type: 'message',
        message: { role: 'user', parts: [{ type: 'text', text: item.text }] },
      });
      this.emit(conversationId, {
        type: 'message_end',
        entry: { kind: 'user', id: entry.id, text: item.text, at: entry.at },
      });
    }
    this.#launch(conversationId);
  }

  /**
   * Whether the panel should warn that earlier history is off: earlier
   * plain messages exist in this conversation, the last run's grant did
   * not name prior history, and no unexpired conversation grant enables
   * it. History is opt-in; this only makes the consequence visible.
   */
  #historyOff(conversationId: string, branch: Entry[], lastDataClasses: unknown): boolean {
    const scoped = this.#conversationGrants.get(conversationId);
    if (scoped && scoped.expiresAt > Date.now() && scoped.dataClasses.includes('prior-history')) return false;
    const texts = branch.filter(
      e =>
        e.type === 'message' &&
        !e.appOwned &&
        (e.message.role === 'user' || e.message.role === 'assistant') &&
        e.message.parts.some(p => p.type === 'text' && !p.attached && p.text),
    );
    if (texts.length < 2) return false;
    return Array.isArray(lastDataClasses) && !lastDataClasses.includes('prior-history');
  }

  /**
   * "Enable history for this conversation": re-ask the consent card with
   * earlier history present. The user's checked boxes are the whole
   * decision — history alone, never bundled with screenshots/attachments —
   * and a decision that names history is kept for this conversation
   * (worker memory, grant expiry) so the next run does not ask again.
   * Denying or leaving history unchecked changes nothing.
   */
  async #enableHistory(conversationId: string): Promise<void> {
    const conversation = await getConversation(conversationId);
    if (!conversation) return;
    try {
      const branch = await activeBranch(conversationId);
      const sinceEntryId = [...branch]
        .reverse()
        .find(e => e.type === 'message' && e.message.role === 'user' && !e.appOwned)?.id;
      const present = presentOptional(branch, sinceEntryId);
      if (!present.includes('prior-history')) present.push('prior-history');
      const settings = (await settingsStorage.get()) ?? DEFAULT_SETTINGS;
      if (settings.profileName.trim() && !present.includes('profile')) present.push('profile');
      const active = this.#runs.has(conversationId) ? this.#consentSessions.get(conversationId) : undefined;
      let session = active;
      if (!session) {
        const model = await resolveModel(await livePair(conversationId));
        session = this.#consentSession(
          conversationId,
          model,
          new AbortController().signal,
          sinceEntryId,
          settings.profileName,
        );
      }
      // requirePresent: a grant that does not already name history (and
      // any present profile/attachments) must show the card, not cover it.
      const grant = await session.ask(session.proposal(present), { requirePresent: true });
      const enabled = !!grant?.dataClasses.includes('prior-history');
      if (grant && enabled) this.#conversationGrants.set(conversationId, grant);
      this.emit(conversationId, { type: 'consent_scope', historyOff: !enabled });
      if (!grant) {
        await this.#notice(conversationId, 'History was not enabled, so nothing was sent.', 'info');
      } else if (!enabled) {
        await this.#notice(
          conversationId,
          'Earlier history stayed off: that box was not checked. Nothing was sent.',
          'info',
        );
      }
    } catch (error) {
      const message = error instanceof ModelUnavailable ? error.message : String((error as Error)?.message ?? error);
      await this.#notice(conversationId, message, 'error');
    }
  }

  /**
   * Model fallback router + usage ledger (build .18). Reads the user's
   * ordered chain once per run. Each fallback destination gets its own
   * consent gate: a remembered grant for the exact provider/model/
   * endpoint/categories covers it without a card; otherwise the panel
   * consent card asks before anything is sent, and a refusal stops the
   * chain (later entries are not tried). Usage is recorded locally
   * (counts/tokens/user-entered price estimate only, never keys).
   */
  async #fallbackOptions(
    conversationId: string,
    primary: Awaited<ReturnType<typeof resolveModel>>,
    signal: AbortSignal,
  ): Promise<{
    modelFallback?: { timeoutMs: number; tryFallback: (ctx: FallbackTurnContext) => Promise<FallbackTurnOutcome> };
    onModelUsage: (event: {
      providerId: string;
      model: string;
      ok: boolean;
      inputTokens?: number;
      outputTokens?: number;
    }) => void;
  }> {
    const config = await readFallbackConfig().catch(() => ({ enabled: false, chain: [], timeoutMs: 0 }));
    const priceFor = (providerId: string, model: string) =>
      config.chain.find(e => e.providerId === providerId && e.model === model);
    const onModelUsage = (event: {
      providerId: string;
      model: string;
      ok: boolean;
      inputTokens?: number;
      outputTokens?: number;
    }) => {
      const price = priceFor(event.providerId, event.model);
      void appendUsage({ ...event, ...(price ? { price } : {}) }).catch(() => undefined);
    };
    const entries = fallbackOrder(config, primary.ref);
    if (!entries.length) return { onModelUsage };
    // Per-run consent gates per fallback destination, so a per-run grant
    // is asked once, not on every turn.
    const gates = new Map<string, ConsentGate>();
    const tryFallback = async (ctx: FallbackTurnContext) => {
      // Resolve chain entries first; a removed/locked model is skipped
      // (it cannot receive anything), a consent refusal stops the chain.
      const resolved: Array<{ entry: FallbackEntry; model: Awaited<ReturnType<typeof resolveModel>> }> = [];
      for (const entry of entries) {
        const model = await resolveModel({
          model: { providerId: entry.providerId, model: entry.model },
          reasoning: primary.reasoning,
        }).catch(() => null);
        if (model) resolved.push({ entry, model });
      }
      if (!resolved.length)
        return {
          stopped: 'Model fallback stopped: no configured fallback model is available. Nothing extra was sent.',
        };
      const byEntry = new Map(resolved.map(r => [`${r.entry.providerId}\0${r.entry.model}`, r.model]));
      const consent = async (entry: FallbackEntry): Promise<boolean> => {
        const model = byEntry.get(`${entry.providerId}\0${entry.model}`)!;
        const baseUrl = effectiveBaseUrl(model.providerKind ?? '', model.baseUrl);
        const present = OPTIONAL_CATEGORIES.filter(c => ctx.categories.includes(c));
        const proposal = buildConsentProposal({
          providerId: entry.providerId,
          providerName: model.providerName ?? entry.providerId,
          kind: model.providerKind ?? '',
          model: entry.model,
          baseUrl,
          present,
          screenshotsOffered: model.profile.vision,
          reasons: ['provider-changed'],
        });
        const request = {
          providerId: entry.providerId,
          model: entry.model,
          kind: model.providerKind ?? '',
          baseUrl,
          dataClasses: ctx.categories,
          screenshots: ctx.categories.includes('screenshots'),
        };
        const key = `${entry.providerId}\0${entry.model}\0${proposal.destination.origin}`;
        let gate = gates.get(key);
        if (gate && gate.check(request).length === 0) return true;
        gate = new ConsentGate();
        gates.set(key, gate);
        const remembered = await rememberedConsentStore()
          .find(proposal, { requirePresent: true })
          .catch(() => null);
        if (remembered && gate.adopt(remembered) && gate.check(request).length === 0) return true;
        const connectorAccounts: Record<string, string> = {};
        const connectorAccountLabels: Record<string, string> = {};
        for (const k of ['gmail', 'drive', 'github'] as const) {
          if (!proposal.optional.includes(k)) continue;
          connectorAccounts[k] = connectorAccountId(k);
          connectorAccountLabels[k] = connectorAccountDisplay(connectorAccounts[k]);
        }
        const answer = await this.broker.open<ConsentDecision>(
          conversationId,
          'model-consent',
          {
            connectorAccounts: connectorAccountLabels,
            providerName: proposal.providerName,
            model: proposal.model,
            origin: proposal.destination.origin,
            host: proposal.destination.host,
            locality: proposal.destination.locality,
            required: [...proposal.required],
            optional: [...proposal.optional],
            present: [...proposal.present],
            durationMinutes: Math.round(proposal.durationMs / 60_000),
            rememberedExpiresAt: new Date(Date.now() + REMEMBERED_CONSENT_MS).toISOString().slice(0, 10),
            reasons: [...proposal.reasons],
          },
          signal,
        );
        const decision: ConsentDecision =
          answer !== 'withdrawn' && answer?.outcome === 'allow'
            ? {
                outcome: 'allow',
                categories: Array.isArray(answer.categories) ? answer.categories : [],
                screenshots: answer.screenshots === true,
                remember: answer.remember === true,
              }
            : { outcome: 'deny' };
        const grant = gate.decide(proposal, decision);
        if (grant) this.#connectorGrantAccounts.set(conversationId, connectorAccounts);
        if (!grant) return false;
        if (grant.remembered)
          await rememberedConsentStore()
            .save(grant)
            .catch(() => undefined);
        // The payload already carries ctx.categories; if the user left a
        // present category unchecked, sending would widen the grant.
        return gate.check(request).length === 0;
      };
      const attempt = async (entry: FallbackEntry) => {
        const model = byEntry.get(`${entry.providerId}\0${entry.model}`)!;
        let timedOut = false;
        let attemptSignal = ctx.signal;
        let timer: ReturnType<typeof setTimeout> | undefined;
        if (config.timeoutMs > 0) {
          const controller = new AbortController();
          ctx.signal.addEventListener('abort', () => controller.abort(), { once: true });
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, config.timeoutMs);
          attemptSignal = controller.signal;
        }
        const { reasoning, noneRetry } = turnEffort(model);
        const reply = await streamTurn({
          chat: model.chat,
          system: ctx.system,
          messages: ctx.messages,
          tools: ctx.tools,
          maxOutputTokens: requestOutputLimit(model.profile),
          reasoning,
          noneRetry,
          signal: attemptSignal,
          onTextDelta: ctx.onTextDelta,
        });
        if (timer) clearTimeout(timer);
        if (ctx.signal.aborted) return { ok: true as const, value: reply };
        if (!reply.error && !timedOut) return { ok: true as const, value: reply };
        void appendUsage({
          providerId: entry.providerId,
          model: entry.model,
          ok: false,
          inputTokens: reply.usage?.input,
          outputTokens: reply.usage?.output,
          price: entry,
        }).catch(() => undefined);
        return {
          ok: false as const,
          status: reply.error?.status,
          network: reply.error?.network,
          timedOut,
          message: reply.error?.message ?? 'model call timed out',
        };
      };
      const result = await runFallbackChain(
        resolved.map(r => r.entry),
        consent,
        attempt,
      );
      if (result.kind === 'ok') {
        const model = byEntry.get(`${result.entry.providerId}\0${result.entry.model}`)!;
        return {
          reply: result.value,
          providerId: result.entry.providerId,
          model: result.entry.model,
          label: `${model.providerName ?? result.entry.providerId} · ${result.entry.model}`,
        };
      }
      if (result.kind === 'consent-stopped')
        return {
          stopped:
            `Model fallback stopped: ${result.entry.model} was not approved for this data, ` +
            'so nothing was sent to it or to any later fallback.',
        };
      return null;
    };
    return { modelFallback: { timeoutMs: config.timeoutMs, tryFallback }, onModelUsage };
  }

  /**
   * One run's model-consent session (Next-Step §C2). The gate starts
   * undecided; `ask` shows the proposal card and records the user's
   * decision; `check` is the dispatch boundary for every model call —
   * turn, retry, compaction summary, final synthesis — comparing the
   * final request's actual categories against the grant and the live
   * provider configuration. A mismatch blocks the call and offers a
   * fresh choice on the current configuration; denial or revocation
   * blocks without re-asking. Nothing is sent to test the boundary.
   */
  #consentSession(
    conversationId: string,
    model: Awaited<ReturnType<typeof resolveModel>>,
    signal: AbortSignal,
    sinceEntryId?: string,
    profileName = '',
    memoryPresent = false,
  ): ConsentSession {
    const gate = new ConsentGate();
    this.#consents.set(conversationId, gate);
    const proposalFor = (
      config: { providerId: string; providerName: string; kind: string; model: string; baseUrl: string },
      present: readonly DataClass[],
      reasons: ConsentProposal['reasons'] = [],
    ): ConsentProposal =>
      buildConsentProposal({
        ...config,
        present,
        // Screenshots are offered only to a vision model, and stay off
        // unless the user checks them — local providers included.
        screenshotsOffered: model.profile.vision,
        reasons,
      });
    const ask = async (proposal: ConsentProposal, options?: { requirePresent?: boolean }) => {
      // A grant the user explicitly decided for this conversation (the
      // enable-history card) covers later runs of it while unexpired and
      // the binding/scope still match; newly present attachments or a
      // profile name re-ask instead of widening it silently.
      const scoped = this.#conversationGrants.get(conversationId);
      if (scoped && rememberedGrantCovers(scoped, proposal, options) && gate.adoptScoped(scoped)) return scoped;
      // A remembered grant for exactly this binding covers the run
      // without a card. Anything changed, expired or widened falls through
      // to the card below, before any data is released.
      const remembered = await rememberedConsentStore()
        .find(proposal, options)
        .catch(() => null);
      if (remembered && gate.adopt(remembered)) return remembered;
      const connectorAccounts: Record<string, string> = {};
      const connectorAccountLabels: Record<string, string> = {};
      for (const k of ['gmail', 'drive', 'github'] as const) {
        if (!proposal.optional.includes(k)) continue;
        connectorAccounts[k] = connectorAccountId(k);
        connectorAccountLabels[k] = connectorAccountDisplay(connectorAccounts[k]);
      }
      const answer = await this.broker.open<ConsentDecision>(
        conversationId,
        'model-consent',
        {
          connectorAccounts: connectorAccountLabels,
          providerName: proposal.providerName,
          model: proposal.model,
          origin: proposal.destination.origin,
          host: proposal.destination.host,
          locality: proposal.destination.locality,
          required: [...proposal.required],
          optional: [...proposal.optional],
          present: [...proposal.present],
          durationMinutes: Math.round(proposal.durationMs / 60_000),
          rememberedExpiresAt: new Date(Date.now() + REMEMBERED_CONSENT_MS).toISOString().slice(0, 10),
          reasons: [...proposal.reasons],
        },
        signal,
      );
      const decision: ConsentDecision =
        answer !== 'withdrawn' && answer?.outcome === 'allow'
          ? {
              outcome: 'allow',
              categories: Array.isArray(answer.categories) ? answer.categories : [],
              screenshots: answer.screenshots === true,
              remember: answer.remember === true,
            }
          : { outcome: 'deny' };
      const grant = gate.decide(proposal, decision);
      if (grant) this.#connectorGrantAccounts.set(conversationId, connectorAccounts);
      if (grant?.remembered) {
        // Persist before the run releases anything; if storage fails the
        // grant still covers this run and the next run simply asks again.
        await rememberedConsentStore()
          .save(grant)
          .catch(() => undefined);
      }
      return grant;
    };
    const check = async (info: ConsentCallInfo): Promise<void> => {
      const providers = await providersStorage.get();
      const found = findModel(providers, model.ref);
      if (!found) throw new ConsentRequiredError(['provider-changed']);
      const config = {
        providerId: found.provider.id,
        providerName: found.provider.name,
        kind: found.provider.kind,
        model: found.model.name,
        baseUrl: effectiveBaseUrl(found.provider.kind, found.provider.baseUrl),
      };
      const request = {
        providerId: config.providerId,
        model: config.model,
        kind: config.kind,
        baseUrl: config.baseUrl,
        dataClasses: info.categories,
        screenshots: info.screenshots,
      };
      const reasons = gate.check(request);
      if (reasons.length === 0) return;
      // A recorded denial or revocation stands; a changed endpoint, model,
      // scope or an expired grant is offered as a fresh choice, with the
      // call still blocked until the user decides.
      if (reasons.includes('denied') || reasons.includes('revoked')) throw new ConsentRequiredError(reasons);
      const present = OPTIONAL_CATEGORIES.filter(c => info.categories.includes(c));
      if (profileName.trim() && !present.includes('profile')) present.push('profile');
      if (memoryPresent && !present.includes('memory')) present.push('memory');
      const grant = await ask(proposalFor(config, present, reasons), { requirePresent: true });
      if (!grant) throw new ConsentRequiredError(['denied']);
      gate.assert(request);
    };
    let profileSent = false;
    let memorySent = false;
    const scope = (): ConsentScope => {
      const grant = gate.grant;
      const exclude = new Set<DataClass>(
        OPTIONAL_CATEGORIES.filter(c => c !== 'screenshots' && !(grant?.dataClasses.includes(c) ?? false)),
      );
      if (!grant?.screenshotsAllowed) exclude.add('screenshots');
      return {
        exclude,
        sinceEntryId,
        // Carried when the grant names it, and still carried if a mid-run
        // decision unchecks it after the name entered the system prompt:
        // the dispatch check then blocks and re-asks instead of sending it
        // outside the new grant.
        profile: !!profileName.trim() && (profileSent || (grant?.dataClasses.includes('profile') ?? false)),
        memory: memoryPresent && (memorySent || (grant?.dataClasses.includes('memory') ?? false)),
      };
    };
    const session: ConsentSession = {
      gate,
      proposal: (present, reasons) =>
        proposalFor(
          {
            providerId: model.ref.providerId,
            providerName: model.providerName ?? model.ref.providerId,
            kind: model.providerKind ?? '',
            model: model.ref.model,
            baseUrl: effectiveBaseUrl(model.providerKind ?? '', model.baseUrl),
          },
          present,
          reasons,
        ),
      ask,
      check,
      scope,
      noteProfileSent: () => {
        profileSent = true;
      },
      noteMemorySent: () => {
        memorySent = true;
      },
    };
    this.#consentSessions.set(conversationId, session);
    return session;
  }

  async #notice(conversationId: string, text: string, tone: 'info' | 'warn' | 'error'): Promise<void> {
    const entry = await appendEntry(conversationId, { type: 'ui', kind: 'notice', data: { text, tone } });
    this.emit(conversationId, {
      type: 'message_end',
      entry: { kind: 'notice', id: entry.id, text, tone, at: entry.at },
    });
  }
}

export function isUnfinished(status: RunStatus): boolean {
  return UNFINISHED.has(status);
}

/** Opens a shortcut's start page in the tab and waits for it to load, at most 15 seconds. */
async function openStartPage(tabId: number, url: string): Promise<void> {
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id: number, info: { status?: string }) => {
      if (id === tabId && info.status === 'complete') done();
    };
    const timer = setTimeout(done, 15_000);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(tabId, { url }).catch(done);
  });
}
