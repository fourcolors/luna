/**
 * frames.ts - the server-frame registry and every handler on it
 * (stack23 S20b).
 *
 * 28 handlers, the pending-user-message stash helpers they share, and the
 * backend capability provider they feed. This is the layer that turns wire
 * frames into engine calls, so it depends on nearly every converted module -
 * which is exactly why it goes LAST among the movable pieces rather than
 * first.
 *
 * THE CAPABILITY PROVIDER MOVES WITH THE `hello` HANDLER, and this is the
 * direction #473 said was safe. That note warned against making
 * capabilities.js itself module-published, because chat.html constructs the
 * provider in a bare top-level `if` and a module global would be undefined
 * there. Moving the CONSUMER the other way has no such problem: vendor classic
 * scripts run before the deferred module, so `window.LunaCapabilities` is
 * already there when this factory runs.
 *
 * The provider and its catalog could not have stayed behind in any case: the
 * `hello` handler CLEARS `_backendCatalog` on every hello (server-swap safety),
 * so the handler and the state it clears are one unit.
 *
 * WHY THIS DELETES THREE HOST MEMBERS. `dispatchFrame` existed so the engines
 * could reach chat.html's registry; `backendCapabilities` and
 * `executeCapability` existed so SlashMenu could reach chat.html's provider.
 * All three are module-to-module calls now.
 */
// @ts-nocheck

import { createQueueTray } from './queueTray'
import { createForkTray } from './forkTray'
import { historyPreviews } from './chatModel'

export interface FramesCtx {
  readonly Logger: {
    info: (m?: unknown, ...a: unknown[]) => void
    warn: (m?: unknown, ...a: unknown[]) => void
    error: (m?: unknown, ...a: unknown[]) => void
  }
  /** The LIVE State object, never a copy. */
  readonly State: Record<string, unknown>
  readonly SPAWN_FRESH: boolean
  readonly PINNED_THREAD: string | null
  readonly winLabel: string | null
  /** Every engine a handler can reach. Passed WHOLE - handlers hand these on. */
  readonly engines: Record<string, unknown>
}

export function createFrames(ctx: FramesCtx) {
  const { Logger, State, SPAWN_FRESH, PINNED_THREAD, winLabel } = ctx
  const {
    ArtifactsEngine, ChatEngine, ChatLoop, ChatState, ComposerConfig,
    FeedbackEngine, LocalShell, MentionMenu, MoonClient, MoonFace, Notifier,
    PoolEngine, ResultToasts, SecretPromptEngine, SmartBarEngine,
    SuggestedActionsEngine, SurveyEngine, ThreadCache, ThreadCreateState,
    ThreadDrawerEngine, VoiceEngine, WebSocketEngine,
  } = ctx.engines

  const MoonFrames = LunaWS.createFrameRegistry();

  // Queue + Steer tray above the composer. The host is looked up at render
  // time so this factory does not depend on DOM order.
  const QueueTray = createQueueTray({
    get host() { return document.getElementById('queue-tray'); },
    getActiveThreadId: () => State.activeThreadId,
    send: (f) => WebSocketEngine.send(f),
  });

  // New-chat suggestions (fork_thread) above the composer, and the switch to
  // a chat the agent created (create_thread). See src/chat/forkTray.ts.
  const ForkTray = createForkTray({
    get host() { return document.getElementById('fork-tray'); },
    getActiveThreadId: () => State.activeThreadId,
    send: (f) => WebSocketEngine.send(f),
    openThread: (threadId, title, reason) => {
      const now = Date.now();
      ThreadDrawerEngine.upsertThread({ id: threadId, title, createdAt: now, lastMessageAt: now });
      // A window pinned to one thread never changes thread: open the new
      // chat in its own window instead (only on an explicit click).
      if (State.pinnedThread) {
        if (reason === 'auto') return false;
        // Resolves the new window's label, or null on failure.
        return Promise.resolve(ThreadDrawerEngine.openInNewWindow(threadId))
          .then((label) => !!label, () => false);
      }
      // Never move a draft. A switch carries the composer text to the new
      // chat, so with text in the box (or, for an agent-created chat, when
      // this window is not focused) decline and let the tray show Open.
      const input = document.getElementById('message-input');
      const attachments = (window as unknown as { Attachments?: { hasAny?: () => boolean } }).Attachments;
      const hasDraft =
        !!(input && typeof input.value === 'string' && input.value.trim()) ||
        !!(attachments && typeof attachments.hasAny === 'function' && attachments.hasAny());
      if (reason !== 'open' && hasDraft) return false;
      if (reason === 'auto' && typeof document.hasFocus === 'function' && !document.hasFocus()) return false;
      ThreadDrawerEngine.onRowClick(threadId);
      ForkTray.render();
      return true;
    },
  });

  MoonFrames.register('fork-proposal-set', (frame) => ForkTray.applySet(frame));
  MoonFrames.register('fork-proposal-update', (frame) => ForkTray.applyUpdate(frame));

  // CHAT frame set only (Phase 4): skill-*/connector-*/vault-*/
  // register-op-token-status ride the settings PANELS' own connections, and
  // event/obs + widget-open stay with the HUB. This window ignores them.

  MoonFrames.register('hello', (frame) => {
    // authenticated successfully. The chat flow (syncThread →
    // list-threads/subscribe) is kicked off by the socket 'open'
    // handler, NOT here — so this version check is purely additive and
    // does not gate or regress the existing hello behavior.
    WebSocketEngine.checkProtocolVersion(frame);
    // Register this machine's shell ONCE PER CONNECTION, here, rather than
    // when a thread becomes active. The binding belongs to the client, not to
    // whichever thread the operator happens to be looking at, so registering on
    // hello is what makes this machine reachable from every thread — including
    // ones never opened in this window — and what makes it come back by itself
    // after a reconnect.
    void Promise.resolve(LocalShell.refreshPlatform()).then(() => {
      LocalShell.sendCapability();
    });
    // Additive: show the server's build short-SHA when advertised.
    WebSocketEngine.applyBuildSha(frame);
    // Additive: cache the advertised model ids for the settings.connection
    // panel (localStorage luna_available_models — the panel window has no
    // hello of its own at open time).
    WebSocketEngine.applyAvailableModels(frame);
    // Capability gates, normalized by vendor/moon-protocol.js (absent
    // flags coerce to false so older servers degrade instead of throwing).
    const caps = LunaProtocol.parseHelloCapabilities(frame);
    // Backend-advertised commands gate: clear any PREVIOUS server's catalog on EVERY
    // hello (a hello means a (re)connect or machine swap). A command-capable server
    // re-populates _backendCatalog from the capability-catalog frame that follows;
    // a server without the layer simply leaves it null. (Clearing only on the absent
    // flag would let server A's commands keep rendering after a swap to a different
    // command-capable server B until B's catalog arrives — or forever if it never does.)
    _backendCatalog = null;
    // version-skew: gate the grouped activity timeline on the server
    // advertising the `turn-complete` frame. An older server omits this
    // capability → fall back to per-turn timelines that collapse on
    // their own `assistant-done` (else the grouped timeline, which only
    // settles on turn-complete, would hang on "Working on it…").
    State.serverSupportsTurnComplete = caps.turnComplete;
    // PRD Part C W1: additive gating for the Artifacts panel.
    State.serverSupportsArtifacts = caps.artifacts;
    ArtifactsEngine.applyCapability(State.serverSupportsArtifacts);
    // PRD Part C W3: additive gating for the /workflows command (the
    // gallery itself is the 'workflows' system panel window).
    State.serverSupportsWorkflows = caps.workflows;
    // Model + effort switcher: server advertises effort selection support.
    // applyAvailableModels (called above) has already refreshed the model
    // list in ComposerConfig; now apply the effort capability gate.
    State.serverSupportsEffort = caps.effortSelection;
    ComposerConfig.applyCapability(State.serverSupportsEffort);
    // Point-at-the-UI feedback: server advertises a feedbackSink. When
    // absent/false the button stays hidden and no feedback-submit is sent.
    State.serverSupportsFeedback = caps.feedback;
    FeedbackEngine.applyCapability(State.serverSupportsFeedback);
    // Suggested actions: raw-fallback pattern (flag added after
    // parseHelloCapabilities was written; do not rely on caps.suggestedActions).
    const hasSuggestedActions = !!(frame && frame.capabilities && frame.capabilities.suggestedActions);
    SuggestedActionsEngine.applyCapability(hasSuggestedActions);
    // Agent sidebar S4: mention menu gate. Same raw-fallback pattern —
    // parseHelloCapabilities predates the `agents` flag. Guarded like
    // wiring.ts's own `if (SlashMenu)` checks: this is the CONNECT path,
    // and a missing engine must degrade to no-mentions, never throw.
    if (MentionMenu) {
      const hasAgents = !!(frame && frame.capabilities && frame.capabilities.agents);
      MentionMenu.applyCapability(hasAgents);
    }
    // Live subagents are LIVE state, so a new connection must not inherit
    // the old one's (codex review of #613, round 2). Only the thread that
    // gets a snapshot is re-queried, and an older server may not answer at
    // all — so a background thread mid-delegation at disconnect would show
    // phantom running agents forever, with no terminal frame ever coming to
    // retract them. Drop everything on hello and let the snapshot request
    // repopulate what is genuinely still running.
    State.subagentsByThread = Object.create(null);
    if (ThreadDrawerEngine) {
      try { ThreadDrawerEngine.render(); } catch (_) { /* drawer not booted */ }
    }
    // (skills/connectors/vault capability gating + the widget-directory
    // announce are HUB concerns — the launchers and panels live there.)
  });

  // Account switcher: server pushes `account-list` after hello (public
  // summaries only — never secrets). Populates the composer account pill.
  // Does NOT auto-select (null/Auto keeps broker failover). Preserves
  // luna_account across reconnects (ui-shared account-switcher contract).
  MoonFrames.register('account-list', (frame) => {
    ComposerConfig.applyAccounts(frame && frame.accounts);
  });

  // Agent sidebar S4: server pushes `agent-list` after hello (metadata only
  // — the ui-ws projection strips prompts/tool lists before the wire).
  // Populates the composer's @ mention menu; S5 sections read the same
  // State.agents.
  MoonFrames.register('agent-list', (frame) => {
    if (MentionMenu) MentionMenu.applyAgents(frame && frame.agents);
    // The roster rides its own fire-and-forget fiber and can land AFTER
    // thread-list painted the drawer (codex review finding 4) — without a
    // repaint, filed threads sit as orphan-styled sections (no descriptions,
    // no "+") until an unrelated render. The drag guard inside render()
    // safely defers this during an active pull-out.
    if (ThreadDrawerEngine) {
      try { ThreadDrawerEngine.render(); } catch (_) { /* drawer not booted */ }
    }
  });

  // Agent participation (PR2, codex review finding 4): the server records
  // involvement durably, but an already-open drawer would not learn about a
  // fresh delegation until its next list-threads. The subagent-tree
  // broadcast (which already fires on every delegation, for the Agents
  // panel) carries exactly the names needed — merge them into the local
  // row's involvedAgents so the click-an-agent lookup includes the thread
  // IMMEDIATELY. Roster-gated: only names the roster knows can be merged,
  // so the tree's "Agent" display fallback for untyped spawns never becomes
  // a lookup target. Local-only optimism that mirrors what the server
  // recorded; the next thread-list is still the authority.
  MoonFrames.register('subagent-tree', (frame) => {
    try {
      if (!frame || !frame.threadId || !Array.isArray(frame.agents)) return;

      // The live team, nested under the thread's own sidebar row (Mr. Cobb,
      // 2026-08-26 — a delegation used to pop a separate Agents window).
      // Stored BEFORE the involvedAgents merge below, which returns early on
      // several conditions that have nothing to do with this: the nesting
      // must work on a server with no agent roster at all, and for spawns
      // whose subagent_type the roster does not know.
      if (!State.subagentsByThread) State.subagentsByThread = Object.create(null);
      // A tree with nothing running renders nothing (liveAgentsForThread's
      // gate), so KEEPING it would only grow this map by one dead tree per
      // thread this window ever observes — every connection receives every
      // thread's broadcast (codex review of #613). Deleting on the terminal
      // frame bounds the map by "threads with work in flight right now".
      if (frame.agents.some((n) => n && n.status === 'running')) {
        State.subagentsByThread[frame.threadId] = frame.agents;
      } else {
        delete State.subagentsByThread[frame.threadId];
      }
      // Repaint ONLY when the drawer is actually on screen. These frames
      // arrive on every tool call of every subagent, and broadcasts reach
      // this client for threads it is not even looking at — rebuilding a
      // collapsed list of up to 500 rows for each one is pure churn (codex
      // review of #613, round 2). Opening the drawer renders on its own.
      if (ThreadDrawerEngine && State.threadDrawerOpen) {
        try { ThreadDrawerEngine.render(); } catch (_) { /* drawer not booted */ }
      }

      if (State.serverSupportsAgents !== true) return;
      const roster = Array.isArray(State.agents) ? State.agents : [];
      if (roster.length === 0) return;
      const known = new Set(roster.map((a) => a && a.name).filter(Boolean));
      const names = frame.agents
        .map((n) => n && n.name)
        .filter((n) => typeof n === 'string' && known.has(n));
      if (names.length === 0) return;
      const rows = Array.isArray(State.threads) ? State.threads : [];
      const row = rows.find((t) => t && t.id === frame.threadId);
      if (!row) return;
      const involved = Array.isArray(row.involvedAgents) ? row.involvedAgents.slice() : [];
      let changed = false;
      for (const n of names) {
        if (!involved.includes(n)) { involved.push(n); changed = true; }
      }
      if (!changed) return;
      row.involvedAgents = involved;
      if (ThreadDrawerEngine) ThreadDrawerEngine.render();
    } catch (_) { /* merge is best-effort; the next thread-list corrects */ }
  });







  // ── Backend-advertised capabilities ──────────────────────────────────
  // A CapabilityProvider (from @luna/capabilities) backed by the WS frame channel:
  // it decodes inbound `capability-catalog` frames (untrusted -> validated) into
  // _backendCatalog, and routes executor:'server' commands via `capability-execute`.
  let _backendCatalog = null;
  let _capProvider = null;
  if (window.LunaCapabilities && window.LunaCapabilities.createFrameCapabilityProvider) {
    _capProvider = window.LunaCapabilities.createFrameCapabilityProvider({
      send: (f) => WebSocketEngine.send(f),
      onFrame: (handler) => {
        MoonFrames.register('capability-catalog', handler);
        MoonFrames.register('capability-execute-result', handler);
        return () => {};
      },
    }, { context: () => (State.activeThreadId ? { threadId: State.activeThreadId } : {}) });
    _capProvider.subscribe((snap) => {
      _backendCatalog = snap.ok ? snap.catalog : null;
      if (snap.ok && snap.rejected && snap.rejected.length) {
        console.warn('[capabilities] rejected backend descriptors', snap.rejected);
      }
    });
  }

  MoonFrames.register('artifact-list', (frame) => {
    // Full replacement list of pinned artifacts from the server.
    ArtifactsEngine.applyPinned(frame.artifacts || []);
  });

  MoonFrames.register('artifact-update', (frame) => {
    // Single pinned artifact was created or updated.
    ArtifactsEngine.applyUpdate(frame.artifact);
  });

  MoonFrames.register('artifacts-extracted', (frame) => {
    // Ephemeral per-turn artifacts (code fences / tool writes).
    ArtifactsEngine.applySession(frame);
  });

  // (workflow-list / workflow-runs frames are consumed by the 'workflows'
  // and 'flow' panel windows, not the chat window — unregistered frame
  // types are ignored by MoonFrames.dispatch.)

  MoonFrames.register('thread-config', (frame) => {
    // Server ack for a set-thread-config client frame. Reconcile applied /
    // deferred / rejected fields in the composer config cluster.
    ComposerConfig.reconcileThreadConfig(frame);
  });

  MoonFrames.register('thread-list', (frame) => {
    const threads = frame.threads || [];

    // Record every thread's server-reported model/effort so the composer
    // can show the ACTIVE thread's truth when the operator switches around.
    for (const t of threads) {
      if (t) ComposerConfig.recordThreadConfig(t.id, t.model, t.effort);
    }

    // Feed the thread drawer FIRST — additive, and independent of the reattach
    // early-return below (this same frame is the drawer's only data source).
    // Guarded so a drawer error can never break reattach self-heal.
    try { ThreadDrawerEngine.applyList(threads); } catch (_) { /* drawer never blocks reattach */ }

    // Only a list explicitly requested for bootstrap/recovery may select a
    // thread. Sidebar refreshes can race with new-thread and are data-only.
    const shouldAutoSelect = State.threadListAutoSelectPending;
    State.threadListAutoSelectPending = false;
    if (!shouldAutoSelect) return;

    // ── Tombstone-advance: stall self-heal round ──────────────────────────
    // onReattachStalled() cleared activeThreadId and added the stalled id(s)
    // to stalledIdSet. Pick the first thread NOT in that set so we skip every
    // known-bad thread, not just the most-recent one. This handles the case of
    // multiple adjacent tombstones: [A(bad), B(bad), C(good)] converges to C
    // rather than oscillating between A and B.
    if (State.activeThreadId) {
      // Already subscribed — this is an informational list (e.g. thread-archived
      // refresh). Don't re-subscribe.
      return;
    }

    if (threads.length > 0) {
      // Find first thread not in the stalled set (skip all known tombstones).
      const target = threads.find((t) => !State.stalledIdSet.has(t.id)) || threads[threads.length - 1];
      if (State.stalledIdSet.size > 0) {
        Logger.info(`Tombstone-advance: skipping ${State.stalledIdSet.size} stalled id(s), subscribing to "${target.id}"`);
      }
      State.stalledThreadId = null;   // consumed
      State.activeThreadId = target.id;
      Logger.info(`No active thread; auto-subscribing to thread "${target.id}"`);
      WebSocketEngine.send({ type: 'subscribe', threadId: target.id });
      // Arm the snapshot watchdog for THIS subscribe, like every other
      // subscribe path. Without it the archived-thread recovery path hangs
      // forever if no snapshot arrives, and the stall-recovery path inherits
      // a deadline armed before the list round-trip, so a slow list can
      // false-stall a healthy thread. Re-arming starts a full window here.
      WebSocketEngine.startSubscribeTimeout();
      // Reflect the now-active thread's model/effort (recorded above).
      ComposerConfig.refreshComposer();
    } else {
      // No threads exist — mint a fresh one.
      State.stalledThreadId = null;
      Logger.info("No threads exist on the server; creating a brand new thread");
      WebSocketEngine.sendNewThread();
    }
  });

  MoonFrames.register('thread-archived', (frame) => {
    // Server archived a thread (e.g. auto-archive). If it was our active
    // thread, clear it and refresh so we pick up another.
    Logger.info(`Thread archived: ${frame.threadId}`);
    if (frame.threadId === State.activeThreadId) {
      State.threadListAutoSelectPending = true;
      WebSocketEngine.send({ type: 'list-threads' });
      State.activeThreadId = null;
    }
    // Refresh the sidebar list if it's open.
    try {
      if (State.threadDrawerOpen && frame.threadId !== State.activeThreadId) ThreadDrawerEngine.requestList();
    } catch (_) { /* sidebar refresh is best-effort */ }
  });

  // Attempt to deliver a message the composer stashed in
  // `State.pendingUserMessage` for a thread that didn't exist yet at
  // submit time (new-thread mint) or wasn't confirmed live yet (a
  // reconnect mid-mint).
  //
  // History: the old code nulled the stash and fired send after a blind
  // 100ms setTimeout - a drop inside that window silently lost the first
  // message (M41). Flush is now connection-gated and snapshot-retried.
  //
  // Binding (Devin review on #351): the stash carries an optional
  // `threadId` stamped when `thread-created` arrives. Flush only sends when
  // that target matches the caller's threadId so a reconnect that re-points
  // activeThreadId at an older thread cannot misdeliver the first message.
  // Unbound stashes (mint not yet acked) refuse snapshot flush entirely.
  //
  // Clear-after-send (Copilot review): the stash is only cleared once the
  // frame has been handed to an OPEN socket; if send fails, restore it.
  //
  // `opts.background`: deliver for a mint the user already navigated away
  // from. The minted thread is never made active (and the server hides it from
  // thread-list until it has a user message), so the viewed-thread gate below
  // would strand the message forever. The server's user-message handler sends
  // to the thread without a prior subscribe, and the thread then appears in
  // thread-list by itself once it has a message.
  function flushPendingUserMessage(threadId, opts?) {
    if (!State.pendingUserMessage) return;
    if (!threadId) return;
    const pending = State.pendingUserMessage;
    // Bound target: only deliver to that exact thread.
    if (pending.threadId && pending.threadId !== threadId) {
      Logger.warn(
        `flushPendingUserMessage: stash bound to "${pending.threadId}", not "${threadId}"; keeping queued`,
      );
      return;
    }
    // Unbound stash must not ride a random snapshot (reconnect last-thread).
    if (!pending.threadId) {
      Logger.warn(
        `flushPendingUserMessage: stash has no target thread yet; keeping queued until thread-created binds it`,
      );
      return;
    }
    // Still require the bound thread to be the viewed one (user didn't leave).
    if (!(opts && opts.background) && threadId !== State.activeThreadId) return;
    // ENGINE-AWARE ONLY (#500). This used to re-check `State.ws` on top of
    // the predicate, which PoolEngine never assigns - so under the default
    // engine the second clause was always false and a stashed message could
    // never drain, no matter how healthy the connection was.
    if (!WebSocketEngine.isConnected()) {
      Logger.warn(
        `flushPendingUserMessage: not connected yet for "${threadId}"; keeping queued for retry`,
      );
      return;
    }
    const frame = {
      type: 'user-message',
      threadId: pending.threadId,
      text: pending.text,
      client: MoonClient.CLIENT_INFO,
      ...(pending.attachments ? { attachments: pending.attachments } : {}),
    };
    try {
      // Through the ENGINE, not the raw socket: `State.ws` is null under
      // PoolEngine, so this line used to be an unreachable TypeError waiting
      // behind the guard above (#500).
      WebSocketEngine.send(frame);
    } catch (e) {
      Logger.error('flushPendingUserMessage: send failed; restoring stash', e);
      return;
    }
    // Only clear after a successful handoff to the live socket.
    State.pendingUserMessage = null;
  }

  /** Stamp the mint target onto a queued first message (if any). */
  function bindPendingUserMessage(threadId) {
    if (!threadId || !State.pendingUserMessage) return;
    if (!State.pendingUserMessage.threadId) {
      State.pendingUserMessage.threadId = threadId;
    }
  }

  MoonFrames.register('thread-created', (frame) => {
    // Record the summary's model/effort as the thread's truth (the server
    // clamps/normalizes at creation, so this is authoritative).
    if (frame.thread) {
      ComposerConfig.recordThreadConfig(frame.thread.id, frame.thread.model, frame.thread.effort);
    }
    // thread-created is the acknowledgement for this connection's one
    // in-flight create request. If the user selected another row after the
    // request, settle it without stealing that newer selection.
    const shouldAttach = ThreadCreateState.settle();
    if (shouldAttach) {
      const createdThreadId = frame.thread.id;
      State.activeThreadId = createdThreadId;
      Logger.info(`Auto-subscribing to newly created thread "${createdThreadId}"`);
      WebSocketEngine.send({ type: 'subscribe', threadId: createdThreadId });
      WebSocketEngine.startSubscribeTimeout();
      // Now that this thread is active, reflect ITS model/effort in the
      // composer (recorded above, before activeThreadId was set).
      ComposerConfig.refreshComposer();
      // Surface the brand-new thread in the drawer.
      //
      // This used to call requestList(), which could NEVER work: the server
      // hides threads with no top-level user message from `thread-list`
      // (chat-service's `hasUserMessage: true`), so the refetch provably came
      // back without the thread that had just been created, and applyList's
      // wholesale replace then left the drawer with no row for it at all.
      // Insert the summary the server just handed us instead - the same thing
      // the web client's reducer already does on this frame.
      //
      // Unconditional, NOT gated on threadDrawerOpen: the drawer must be
      // correct when it is next opened, not only while it happens to be open.
      // Only on the attach branch - a create the user already moved on from is
      // an abandoned empty probe, and letting it drop matches the server.
      try { ThreadDrawerEngine.upsertThread(frame.thread); } catch (_) { /* best-effort */ }

      // Bind the stash to THIS mint so a later snapshot for another thread
      // cannot steal it, then attempt an immediate flush.
      bindPendingUserMessage(createdThreadId);
      flushPendingUserMessage(createdThreadId);
    } else if (frame && frame.thread && frame.thread.id) {
      // User already moved on. Bind the stash to THIS mint and deliver it to
      // the minted thread directly: nothing can ever open that thread (it has
      // no message yet, so the server hides it from the drawer), so waiting for
      // a "later intentional open" would drop the message. If the socket is
      // down the stash stays bound to this thread (never misdelivered).
      bindPendingUserMessage(frame.thread.id);
      flushPendingUserMessage(frame.thread.id, { background: true });
    }
  });

  MoonFrames.register('thread-create-error', (frame) => {
    // The server already converted the full defect into a short safe message.
    // Do not run reattach recovery or list/select an old thread: creation and
    // subscription are distinct phases, and no thread id exists to recover.
    if (!ThreadCreateState.fail()) return;
    WebSocketEngine.clearTurnTimeout();
    State.activeTurnId = null;
    ChatState.dropPendingAssistant();
    MoonFace.setBusy(false);
    MoonFace.pulse('eclipse');
    ChatEngine.appendMessage(
      'assistant',
      `⚠️ ${frame && frame.message ? frame.message : 'Could not create the thread. Please try again.'}`
    );
  });

  MoonFrames.register('thread-snapshot', (frame) => {
    // A snapshot replaces the thread's state, queue included: the server
    // re-sends `queue-update` right after it when anything is waiting. The
    // redraw also swaps the tray to the newly active thread on a switch.
    QueueTray.clearThread(frame && frame.threadId);
    ForkTray.render();
    // Always refresh the per-thread cache — even a late snapshot for a
    // non-active thread keeps switch-back instant (and correct after a
    // background turn finished while we were elsewhere).
    // A re-paint snapshot is built while the live forwarder keeps streaming,
    // so it can be STALE relative to messages already appended to the cache
    // (a turn that finished after the snapshot was built). put() keeps those
    // newer messages; remember the staleness so the visible transcript below
    // is painted from the merged cache instead of wiped with the stale
    // snapshot.
    let staleSnapshot = false;
    if (frame && frame.threadId) {
      const cached = ThreadCache.get(frame.threadId);
      staleSnapshot =
        !!cached &&
        Number.isFinite(frame.throughSeq) &&
        cached.throughSeq > frame.throughSeq;
      ThreadCache.put(frame.threadId, frame.messages || [], frame.throughSeq);
      // Live subagents in the sidebar: ask for THIS thread's current tree.
      // The broadcast only fires on CHANGE, so a window that attaches
      // mid-turn would otherwise show nothing under the row until the next
      // spawn. This rides the snapshot rather than `hello` (codex review of
      // #613): at hello time activeThreadId is still null on a cold boot —
      // it is assigned later by syncThread — so a hello-time request asked
      // for nothing in exactly the reload case it was meant to cover. A
      // snapshot means "we are attached to this thread", which is true on a
      // cold boot, a reconnect AND a thread switch, so one call site covers
      // all three. Read-only: answered to this connection alone, and it
      // never subscribes, so the one-window-per-thread rule is intact.
      try {
        WebSocketEngine.send({ type: 'subagent-tree-request', threadId: frame.threadId });
      } catch (_) { /* transport not ready; the next delegation paints anyway */ }
    }
    // This connection may still have forwarders for previously viewed
    // threads. A late snapshot must never replace the transcript for the
    // newly selected/created thread (or the fresh surface while no id exists).
    if (frame && frame.threadId && frame.threadId !== State.activeThreadId) return;
    // A first-message send may have been deferred (thread-created arrived
    // while this connection wasn't open yet, or a reconnect happened
    // before the flush above fired). This is the next proof this
    // connection can deliver to `frame.threadId` -- retry any stashed
    // message now instead of relying on a timer.
    flushPendingUserMessage(frame.threadId);
    // Whole-history replay from the server. Build state from scratch and
    // flush a single render - MessageList.tsx reconciles the entire
    // chat-messages container against the chat model in one pass.
    WebSocketEngine.clearSubscribeTimeout();        // reattach SUCCEEDED — we're back on a thread
    // A stale re-paint snapshot must not wipe live messages newer than it:
    // paint from the merged cache (snapshot + preserved newer messages)
    // instead of loading the stale snapshot over the finished turn.
    // paint() reports false when the cache entry could not be loaded; fall
    // back to the snapshot itself rather than leaving the transcript blank.
    if (!staleSnapshot || !ThreadCache.paint(frame.threadId)) {
      ChatState.reset();
      ChatState.loadHistory(frame.messages || []);
    }
    if (ChatState.turns.length === 0) {
      ChatState.appendBanner('This thread is empty. Type a message below to start chatting!');
    }
    ChatLoop.flush();
    LocalShell.sendCapability();
    // Restart-survival: persist the thread we just landed on so reopening
    // the app resumes it. The snapshot proves this thread is valid
    // on the CURRENT server, so it's always safe to remember. Fire-and-
    // forget; never blocks or throws into the UI.
    // Only the MAIN line owns the restart-resume memory. A fresh-spawn side
    // panel (?thread=new) or a Phase 8 direct line (?thread=<id>) must NOT
    // overwrite it — otherwise reopening the app would resume the side/pinned
    // thread instead of the main conversation.
    if (window.__TAURI__ && State.activeThreadId && !SPAWN_FRESH && !PINNED_THREAD) {
      // Phase-2 last-thread: write per-panel/per-route slot (moon-session.json)
      // when this window has a panel label (Tauri context).  set_panel_last_thread
      // dual-writes the legacy file too, so set_last_thread_id is redundant when
      // the per-panel path succeeds — but we keep the legacy call as a safety net
      // for one release, and as the ONLY write when winLabel is unavailable.
      const _threadId = State.activeThreadId;
      if (typeof MoonSession !== 'undefined' && winLabel) {
        MoonSession.setPanelLastThread(winLabel, _threadId)
          .catch((e) => Logger.warn('setPanelLastThread failed (non-fatal):', e));
      } else {
        // No route context — fall back to the legacy global write only.
        window.__TAURI__.core.invoke('set_last_thread_id', { threadId: _threadId })
          .catch((e) => Logger.warn('set_last_thread_id failed (non-fatal):', e));
      }
    }
    WebSocketEngine.onReattached();   // clear the grace timer + retract the string (if it was out)
  });

  MoonFrames.register('local-shell-request', (frame) => {
    LocalShell.handleRequest(frame);
  });

  // The server answers every capability frame with a status. Until this
  // handler existed nothing listened for it, and unregistered frame types are
  // dropped by MoonFrames.dispatch — so a refused attach was invisible to the
  // operator AND to the agent, which then read "wrong machine" as "file does
  // not exist".
  MoonFrames.register('local-shell-status', (frame) => {
    if (!frame) return;
    if (frame.accepted) {
      Logger.info(
        `local-shell attach accepted (clientId=${frame.clientId}, enabled=${frame.enabled})`
      );
      return;
    }
    const reason = frame.message || 'the server gave no reason.';
    Logger.warn(`local-shell attach REFUSED (clientId=${frame.clientId}): ${reason}`);
    ChatEngine.appendMessage(
      'assistant',
      `⚠️ Machine access was refused for this thread: ${reason}`
    );
  });

  MoonFrames.register('assistant-delta', (frame) => {
    // Any thread with live deltas is "busy" for the sidebar pulse —
    // including background threads you switched away from.
    if (frame && frame.threadId) ThreadCache.markBusy(frame.threadId);
    // Thread isolation: drop deltas for any thread that isn't in view. A
    // mid-stream thread switch would otherwise stream the OLD thread's
    // tokens into the NEW thread until its snapshot lands.
    if (frame && frame.threadId && State.activeThreadId && frame.threadId !== State.activeThreadId) return;
    // Append delta to the active assistant turn. The reducer creates
    // a fresh text segment if the last segment is a closed text or a
    // tool card; otherwise it extends the in-progress text segment.
    // The renderer paints the result on the next animation frame.
    State.activeTurnId = frame.turnId;
    WebSocketEngine.startTurnTimeout();
    ChatState.applyDelta(frame.turnId, frame.text || '');
    ChatLoop.schedule();
    // Spoken replies: feed the (cumulative) delta to the voice
    // sentence pipeline. No-ops unless voice is on + speakReplies.
    VoiceEngine.onAssistantDelta(frame.turnId, frame.text || '');
  });

  MoonFrames.register('assistant-done', (frame) => {
    // Thread isolation: only finalize/flush into the thread in view. The
    // background-delivery case below still notifies for ANY thread, but
    // renders only when the delivered message belongs to the active thread.
    const sameThread = !frame.threadId || !State.activeThreadId || frame.threadId === State.activeThreadId;
    // #124: a background-delivered result arrives as a complete assistant-done
    // with NO preceding deltas (so there is no in-flight turn to finish).
    // Detect it by the delivery marker and push a complete turn directly.
    if (frame.message && frame.message.delivery) {
      if (frame.threadId) ThreadCache.clearBusy(frame.threadId);
      if (sameThread) {
        WebSocketEngine.clearTurnTimeout();
        State.activeTurnId = null;
        ChatState.appendDelivered(frame.message);
        // Keep the active thread's cache converged too: a switch-away and
        // back paints from this cache, and without the append it would show
        // a stale, shorter transcript until the re-subscribe snapshot lands.
        if (frame.threadId) ThreadCache.appendMessage(frame.threadId, frame.message);
        ChatLoop.flush();
        // A delivered background result IS a complete turn, so the face stops
        // here rather than waiting for a turn-complete that never comes.
        MoonFace.setBusy(false);
      } else if (frame.threadId && frame.message) {
        // Background delivery for a thread we're not viewing: keep its cache
        // converged so switching back paints the delivered result instantly
        // instead of a stale, shorter transcript.
        ThreadCache.appendMessage(frame.threadId, frame.message);
      }
      // Raise an OS notification even for a non-active thread: this result
      // arrived from a background/scheduled task, so the user is likely not
      // watching (and may be on a different thread entirely).
      Notifier.notifyDelivered(frame.message);
      return;
    }
    if (!sameThread) {
      // Streamed done for a background thread: the thread-isolation rule
      // means we don't render it, but the per-thread cache MUST stay
      // converged — otherwise switching back paints a stale ("slimmed down")
      // transcript until the re-subscribe snapshot lands.
      if (frame.threadId && frame.message) ThreadCache.appendMessage(frame.threadId, frame.message);
      return;
    }
    // Finalize the active turn. flush() forces an immediate render so a
    // still-pending rAF frame can't overwrite the closed state.
    // RE-ARM, do not clear. `assistant-done` fires once per intermediate step,
    // so the turn is still running; clearing here removed the only backstop and
    // left the face thinking forever if turn-complete never arrived. Re-arming
    // keeps a 90s guard alive and pushes it out on every sign of progress.
    WebSocketEngine.startTurnTimeout();
    const doneTurnId = frame.turnId || State.activeTurnId;
    State.activeTurnId = null;
    ChatState.finishTurn(
      doneTurnId,
      frame.message ? frame.message.text : null,
      frame.message ? frame.message.ts : undefined,
    );
    // Same cache-convergence rule as the background branches above: the
    // active thread's completed message enters the per-thread cache so an
    // instant paint on switch-back is converged. No-op when there is no
    // cached entry or no message. The re-subscribe snapshot's put() replaces
    // everything at or below its throughSeq and keeps only messages above it,
    // so this message cannot be duplicated by the next snapshot.
    if (frame.threadId && frame.message) ThreadCache.appendMessage(frame.threadId, frame.message);
    ChatLoop.flush();
    // Spoken replies: this message ended — flush its sentence
    // remainder (per message, so intermediate agentic steps speak too).
    VoiceEngine.onAssistantDone(doneTurnId);
  });

  MoonFrames.register('assistant-error', (frame) => {
    if (frame && frame.threadId) ThreadCache.clearBusy(frame.threadId);
    if (frame && frame.threadId && State.activeThreadId && frame.threadId !== State.activeThreadId) return;
    WebSocketEngine.clearTurnTimeout();
    const errTurnId = frame.turnId || State.activeTurnId;
    State.activeTurnId = null;
    ChatState.failTurn(errTurnId, frame.error && frame.error.message);
    ChatLoop.flush();
    MoonFace.setBusy(false);   // turn ended (error) → face stops thinking
    MoonFace.pulse('eclipse');
  });

  MoonFrames.register('turn-complete', (frame) => {
    // Whole agentic turn ended — clear busy for this thread whether or not
    // it is in view (background work finished).
    if (frame && frame.threadId) ThreadCache.clearBusy(frame.threadId);
    if (frame && frame.threadId && State.activeThreadId && frame.threadId !== State.activeThreadId) return;
    // The whole agentic turn ended (SDK `result`). Settle the trailing
    // assistant run so its grouped activity timeline auto-collapses to
    // the "Worked for N steps" pill. This is the ONLY end-of-turn
    // signal — per-message `assistant-done` fires once per intermediate
    // step and can't distinguish a tool step from the final answer.
    WebSocketEngine.clearTurnTimeout();
    ChatState.markRunSettled();
    ChatLoop.flush();
    MoonFace.setBusy(false);   // whole turn ended → face stops thinking
    // Spoken replies: safety flush — anything still buffered for any
    // message in this turn gets spoken now.
    VoiceEngine.onTurnComplete();
  });

  MoonFrames.register('smart-bar', (frame) => {
    // Server-pushed context item list. SmartBarEngine renders kind="info"
    // pills above the composer row and hides the bar when empty. The
    // server re-pushes this for EVERY subscribed thread on a ~20s
    // interval, so paint only the viewed thread's frame (a null
    // activeThreadId is the fresh-conversation surface, also not a
    // background thread's to paint). The model recording below is keyed
    // by threadId and still runs for background frames.
    if (!frame.threadId || frame.threadId === State.activeThreadId) {
      SmartBarEngine.applyFrame(frame);
    }
    // The model pill carries the thread's CURRENT model (server-side truth,
    // re-pushed after an applied set-thread-config). Feed it into the
    // composer's per-thread map so labels track live switches.
    const items = Array.isArray(frame.items) ? frame.items : [];
    const modelItem = items.find((it) => it && it.id === 'model');
    if (modelItem && typeof modelItem.value === 'string' && frame.threadId) {
      ComposerConfig.recordThreadConfig(frame.threadId, modelItem.value, null);
    }
  });

  MoonFrames.register('tool-call', (frame) => {
    if (frame && frame.threadId && State.activeThreadId && frame.threadId !== State.activeThreadId) return;
    // A TOOL STARTING IS PROGRESS. Without this the 90s watchdog can fire in the
    // middle of a live turn: `assistant-done` on an intermediate step drops the
    // pending placeholder, so when the watchdog wakes it clears busy and then
    // self-suppresses before saying anything - and nothing re-asserts busy,
    // because `setBusy(true)` exists only at send. Re-arming on every sign of
    // work means the watchdog only fires on genuine silence.
    WebSocketEngine.startTurnTimeout();
    // Tool the assistant is invoking. Reducer appends a tool segment
    // to the active turn (closing any open text segment first).
    // parentToolUseId is present when the activity occurred inside a subagent.
    ChatState.applyToolCall(frame.turnId, frame.toolCallId, frame.name, frame.input, frame.parentToolUseId);
    ChatLoop.schedule();
  });

  MoonFrames.register('tool-result', (frame) => {
    if (frame && frame.threadId && State.activeThreadId && frame.threadId !== State.activeThreadId) return;
    WebSocketEngine.startTurnTimeout();   // a tool finishing is progress too
    // Pair with the previously-emitted tool-call by toolCallId.
    ChatState.applyToolResult(
      frame.toolCallId,
      frame.status === 'ok',
      frame.output,
      frame.truncated
    );
    ChatLoop.schedule();
  });

  MoonFrames.register('survey-request', (frame) => {
    // Reaches the face at all for the first time: a survey is an explicit
    // "I need you", and the avatar used to show nothing for it.
    MoonFace.pulse('alert');
    // Phase 3 D3: alignment check-in pushed by the server. Hand to
    // SurveyEngine which paints the docked user-ask-panel; the user
    // submits with a Submit click (sends `survey-response`) or
    // dismisses (client-side no-op — resurfaces next connection).
    SurveyEngine.show(frame);
  });

  MoonFrames.register('queue-update', (frame) => {
    // Messages waiting behind the running turn (Queue + Steer).
    QueueTray.applyUpdate(frame);
  });

  // A user turn is the optimistic bubble for `message` when it matches the
  // accepted message's text and its ts is within wall-clock tolerance of
  // the server's persist ts. The optimistic turn carries only a
  // client-side ts (Date.now at send) while the frame carries the
  // server's — close, never equal — so an id comparison is impossible and
  // text+ts is the stable pairing. A non-finite ts on either side degrades
  // to text-only, conservatively preferring to skip a restore over
  // duplicating a bubble.
  function userBubbleMissing(message) {
    const text = message && typeof message.text === 'string' ? message.text : '';
    const ts = message ? Number(message.ts) : NaN;
    const turns = (ChatState && ChatState.turns) || [];
    for (const t of turns) {
      if (!t || t.role !== 'user') continue;
      const seg = t.segments && t.segments[0];
      const tText = seg && typeof seg.raw === 'string' ? seg.raw : '';
      if (tText !== text) continue;
      const tTs = Number(t.ts);
      if (!Number.isFinite(ts) || !Number.isFinite(tTs) || Math.abs(tTs - ts) < 30000) return false;
    }
    return true;
  }

  MoonFrames.register('user-accepted', (frame) => {
    // The server persisted a user message. Moon already drew the bubble
    // optimistically, so the only job here is the per-thread cache: without
    // this, a switch-away-and-back painted the reply (appended on
    // assistant-done) without the prompt that produced it until the
    // re-subscribe snapshot landed. appendMessage skips seqs the snapshot
    // already covers.
    if (frame && frame.threadId && frame.message) {
      ThreadCache.appendMessage(frame.threadId, frame.message);
      // Late-snapshot race: the re-subscribe snapshot is built at subscribe
      // time, so a message sent before it lands is not in it — the
      // snapshot's reset()+loadHistory wipes the optimistic bubble, and the
      // cache-only append above leaves the visible transcript without the
      // user's question until a switch-back repaints from the cache. When
      // the accepted message belongs to the active thread and its bubble is
      // missing from the visible transcript, restore it. Idempotent: the
      // normal case (bubble survived) matches on text+ts and skips, so no
      // duplicate bubble.
      if (frame.threadId === State.activeThreadId && userBubbleMissing(frame.message)) {
        const text = typeof frame.message.text === 'string' ? frame.message.text : '';
        const previews = historyPreviews(frame.message.attachments);
        const mts = Number(frame.message.ts);
        // Mirror load-history's skip rule: restore only what would render.
        if (text.trim() || (previews && previews.length > 0)) {
          ChatState.appendUser(text, previews, Number.isFinite(mts) ? mts : undefined);
        }
      }
    }
  });


  MoonFrames.register('secret-request', (frame) => {
    // The highest-stakes prompt in the app - the agent wants a credential -
    // and until now the face carried on as if nothing had happened.
    MoonFace.pulse('alert');
    // Agent-summoned secure secret entry. SecretPromptEngine paints the
    // docked secret-prompt-panel; the user submits (sends `secret-result`
    // with the secret) or cancels (sends `secret-result` cancelled:true).
    SecretPromptEngine.show(frame);
  });

  MoonFrames.register('secret-status', (frame) => {
    // Server ack for a submitted secret. Never carries the secret.
    SecretPromptEngine.handleStatus(frame);
  });

  MoonFrames.register('feedback-ack', (frame) => {
    // Server ack for a submitted feedback note (unicast, echoes requestId).
    FeedbackEngine.handleAck(frame);
  });

  MoonFrames.register('suggested-action-set', (frame) => {
    // Full replacement set for a thread. SuggestedActionsEngine stores per-
    // thread and only shows the chip when the active thread has proposed actions.
    SuggestedActionsEngine.applySet(frame);
  });

  MoonFrames.register('suggested-action-update', (frame) => {
    // Single action delta (status change or new action). Upsert into store.
    SuggestedActionsEngine.applyUpdate(frame);
  });

  // #124: background-result toast. A "Luna finished X" notification BROADCAST
  // to every window (not scoped to one thread's subscribers), so a finished
  // background/job result surfaces even when its thread is not on screen.
  // Self-contained: lazily mounts its own #result-toasts container, auto-
  // dismisses after ~6.5s, and click-to-dismiss. Exposed on __MoonInternals
  // for screenshot/agent-browser harnesses.
  // ResultToasts arrives through ctx.engines now (S20b). Its chat.html
  // forward-declaration came along inside this span and is gone: the handler
  // below no longer needs a late-bound global, because the instance is handed
  // to this factory before any frame can arrive.

  MoonFrames.register('result-delivered', (frame) => {
    ResultToasts.show(frame);
  });

  return {
    /** What the engines call for every inbound frame. */
    dispatch: (frame) => MoonFrames.dispatch(frame),
    /** SYNCHRONOUS snapshot of the backend catalog, for SlashMenu's per-keystroke
     *  buildCommands. Deliberately not the provider's async list(). */
    backendCapabilities: () => (_backendCatalog && _backendCatalog.capabilities) || [],
    executeCapability: (req) => (
      _capProvider
        ? _capProvider.execute(req)
        // Capability layer absent (no window.LunaCapabilities). The
        // CapabilityProvider port is async-total, so speak its vocabulary
        // rather than leak this conditional to callers as a null.
        : Promise.resolve({ ok: false, error: 'capability layer unavailable', reason: 'unavailable' })
    ),
    /** Test hook only. */
    MoonFrames,
    /** Test hook only. */
    QueueTray,
  }
}
