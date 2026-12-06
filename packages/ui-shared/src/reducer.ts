/**
 * Frame reducer: pure function from (state, frame) → next state.
 *
 * v2 adds chat. Each thread carries its own message list, an optional
 * in-flight assistant turn (turnId + cumulative text from delta frames),
 * and a `throughSeq` watermark so post-snapshot live frames with
 * `seq <= throughSeq` get deduped (covers reconnect-during-turn).
 *
 * Obs frames (event/drop/ping) keep working unchanged — chat is purely
 * additive and lives on a separate slice of state.
 */
import type {
  Artifact,
  ChatErrorKind,
  ChatMessage,
  ConnectorCatalogItem,
  ConnectorInstanceItem,
  ObsEvent,
  PinnedArtifactItem,
  ServerDescriptor,
  ServerFrame,
  SessionSummary,
  SkillCatalogItem,
  SmartBarItem,
  SuggestedActionWire,
  ForkProposalWire,
  VaultStorageWire,
  VaultSyncWire,
  VaultWireItem,
  WorkflowGalleryItem,
  WorkflowRunItem,
} from "./wire.js"

export interface InFlightTurn {
  readonly turnId: string
  readonly text: string
}

/** One pending (or just-settled) job-input-request answer card, keyed by
 *  requestId. `status` starts "pending" and transitions exactly once, driven
 *  either by a server `job-input-status` frame ("answered"/"rejected") or by
 *  the panel's own client-side timeout ("expired"); dismissal removes the
 *  entry outright rather than transitioning it. */
export interface PendingInputRequest {
  readonly requestId: string
  readonly runId: number
  readonly jobId: string
  readonly jobName: string
  readonly prompt: string
  readonly timeoutMs: number | undefined
  readonly status: "pending" | "answered" | "rejected" | "expired"
  readonly message: string | null
}

export interface ThreadView {
  readonly summary: SessionSummary
  readonly messages: ReadonlyArray<ChatMessage>
  readonly throughSeq: number
  /** Cumulative assistant text for the in-flight turn, if any. */
  readonly inFlight: InFlightTurn | null
  readonly lastError: {
    readonly kind: ChatErrorKind
    readonly message: string
  } | null
  /** Artifacts extracted from finalized assistant turns, oldest-first. */
  readonly artifacts: ReadonlyArray<Artifact>
}

export interface UIState {
  readonly events: ReadonlyArray<ObsEvent>
  readonly seenKinds: ReadonlyArray<string>
  readonly advertisedKinds: ReadonlyArray<string>
  readonly droppedTotal: number
  readonly lastDrop: { readonly n: number; readonly since: string } | null
  readonly lastPingAt: string | null
  readonly closeReason: string | null
  /**
   * Last `new-thread` failure message (server `thread-create-error` frame).
   * A new thread has no id yet, so this lives at the top level rather than on
   * a ThreadView. Cleared the moment a thread is successfully created. Without
   * this the client would wait forever for a `thread-created` that never comes.
   */
  readonly threadCreateError: string | null
  /** Server-advertised capabilities. `skills` is additive/optional —
   *  absent against older servers (the Skills section hides). */
  readonly capabilities: {
    readonly chat: boolean
    readonly streamingDeltas: boolean
    readonly setup: boolean
    readonly skills?: boolean
    readonly connectors?: boolean
    readonly artifacts?: boolean
    readonly workflows?: boolean
    /** Suggested Actions: inline chip + per-thread Actions panel available. */
    readonly suggestedActions?: boolean
    /** Luna Vault (V1): vault-list pushed after hello; vault mutations routed. */
    readonly vault?: boolean
    /** MCP Apps: server resolves ui:// resources + routes mcp-resource-read/
     *  mcp-tool-call, so kind="mcp-app" artifacts can render live. */
    readonly mcpApps?: boolean
    /**
     * Server accepts `set-thread-config` frames and computes the effort-validity
     * matrix per-model (advertised in `availableModels.efforts`). Clients hide
     * effort controls when absent/false. OPTIONAL/additive.
     */
    readonly effortSelection?: boolean
  }
  /**
   * Server-advertised model list (from the `hello` frame's `availableModels`
   * field). When null the server is older and did not send the field; the UI
   * falls back to its own hardcoded MODEL_OPTIONS list. When non-null (even
   * if empty) the server has explicitly taken ownership of the list.
   */
  readonly availableModels: ReadonlyArray<{
    readonly id: string
    readonly label: string
    /** Effort options valid for this model, server-computed. Absent = no effort
     *  param. Includes the "ultracode" pseudo-token (not a real SDK effort). */
    readonly efforts?: ReadonlyArray<"low" | "medium" | "high" | "xhigh" | "max" | "ultracode">
    /** Optional server default for a new thread with no persisted effort. */
    readonly defaultEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode"
  }> | null
  /** Sidebar projection — most-recently-active first (server orders). */
  readonly threadList: ReadonlyArray<SessionSummary>
  /** Per-thread state, keyed by threadId. */
  readonly threads: ReadonlyMap<string, ThreadView>
  /** Currently-selected thread (chat panel renders this). */
  readonly selectedThreadId: string | null
  /** Available accounts from the server (public info only — no secrets). */
  readonly accounts: ReadonlyArray<{
    readonly id: string
    readonly label: string
    readonly kind: string
    readonly health: string
  }>
  /** Currently-selected account id. null = use default broker rotation. */
  readonly selectedAccountId: string | null
  /**
   * Skill catalog from the server (PRD Part B) — metadata only, no bodies
   * by wire construction. Empty until a `skill-catalog` frame arrives;
   * the Skills settings section is additionally gated on
   * `capabilities.skills` so an old server shows nothing.
   */
  readonly skills: ReadonlyArray<SkillCatalogItem>
  /** Last skill-toggle failure (skill-status ok:false). Cleared by the
   *  next successful toggle or catalog refresh. */
  readonly skillError: string | null
  /** PRD Part A connector catalog + current instances (wire-safe — no
   *  tokens, no secret refs). Gated on capabilities.connectors. */
  readonly connectorCatalog: ReadonlyArray<ConnectorCatalogItem>
  readonly connectorInstances: ReadonlyArray<ConnectorInstanceItem>
  /** Last connector-status failure. Cleared on the next ok / list. */
  readonly connectorError: string | null
  /** PRD Part C (W1) — durable pinned artifacts (metadata + content,
   *  wire-safe). Most-recently-updated first. Gated on capabilities.artifacts. */
  readonly pinnedArtifacts: ReadonlyArray<PinnedArtifactItem>
  /** PRD Part C (W3) — the workflow gallery (read-only over the jobs store),
   *  + per-job run history fetched on demand. Gated on capabilities.workflows. */
  readonly workflows: ReadonlyArray<WorkflowGalleryItem>
  readonly workflowRuns: ReadonlyMap<string, ReadonlyArray<WorkflowRunItem>>
  /** PRD Part C (W3) - pending job-input-request answer cards for the "Now"
   *  rail, newest-first. A card survives workflow-list re-renders and only
   *  leaves this list via an explicit remove-input-request (dismiss, or the
   *  brief post-settle/expiry cleanup delay owned by the panel). */
  readonly pendingInputRequests: ReadonlyArray<PendingInputRequest>
  /** Suggested Actions — Luna's proposed actions, keyed by owning threadId
   *  (per-thread scope). The inline chip reads the active thread's latest
   *  `proposed` entry; the Actions panel renders the whole thread array.
   *  Gated on capabilities.suggestedActions. */
  readonly suggestedActions: ReadonlyMap<string, ReadonlyArray<SuggestedActionWire>>
  /** Conversation forking (#221) — pending fork markers keyed by parent thread. */
  readonly forkProposals: ReadonlyMap<string, ReadonlyArray<ForkProposalWire>>
  /** Luna Vault (V1) — credential registry (metadata + opaque pointers only;
   *  never credential values). Gated on capabilities.vault. */
  readonly vaultItems: ReadonlyArray<VaultWireItem>
  /** 1Password sync state (slice V3); null when not yet received. */
  readonly vaultSync: VaultSyncWire | null
  /** Tiered-storage status snapshot (W2); null when not yet received or when a
   *  pre-W2 server omits it from the vault-list frame. */
  readonly vaultStorage: VaultStorageWire | null
  /**
   * Smart Bar (v1) — server-assembled context item list for the active thread.
   * Empty until the first `smart-bar` frame arrives; hidden when empty.
   * Items are pre-sorted by the server (group then priority); clients render
   * them in order. `threadId` tracks which thread the list belongs to so a
   * stale frame after a thread switch is discarded.
   */
  readonly smartBarItems: ReadonlyArray<SmartBarItem>
  /** threadId of the last received smart-bar frame — used for stale-drop. */
  readonly smartBarThreadId: string | null
  /**
   * Server descriptor from the most recent `hello` frame. null until the
   * first hello arrives or when not connected. Additive — older servers omit
   * the field; this stays null when descriptor is absent from the frame.
   */
  readonly serverDescriptor: ServerDescriptor | null
}

export const initialState: UIState = {
  events: [],
  seenKinds: [],
  advertisedKinds: [],
  droppedTotal: 0,
  lastDrop: null,
  lastPingAt: null,
  closeReason: null,
  threadCreateError: null,
  capabilities: { chat: false, streamingDeltas: false, setup: false },
  // null = server hasn't sent availableModels yet (old server or not connected);
  // the UI falls back to its hardcoded MODEL_OPTIONS list in that case.
  availableModels: null,
  threadList: [],
  threads: new Map(),
  selectedThreadId: null,
  accounts: [],
  selectedAccountId: null,
  skills: [],
  skillError: null,
  connectorCatalog: [],
  connectorInstances: [],
  connectorError: null,
  pinnedArtifacts: [],
  workflows: [],
  workflowRuns: new Map(),
  pendingInputRequests: [],
  suggestedActions: new Map(),
  forkProposals: new Map(),
  vaultItems: [],
  vaultSync: null,
  vaultStorage: null,
  smartBarItems: [],
  smartBarThreadId: null,
  serverDescriptor: null,
}

const MAX_RETAINED = 500

/**
 * Tag marking hub-internal scratch threads (e.g. the inbox-sync projection)
 * that must never surface as user conversations or steal selection.
 * Single source of truth - producers (useLunaInbox) and filters
 * (studio-thread-projection, useLunaData) import this rather than
 * re-declaring the literal.
 */
export const SYSTEM_THREAD_TAG = "system"

const addKindIfNew = (
  list: ReadonlyArray<string>,
  kind: string,
): ReadonlyArray<string> => (list.includes(kind) ? list : [...list, kind])

const updateThread = (
  state: UIState,
  threadId: string,
  fn: (t: ThreadView) => ThreadView,
): UIState => {
  const cur = state.threads.get(threadId)
  if (!cur) return state
  const next = new Map(state.threads)
  next.set(threadId, fn(cur))
  return { ...state, threads: next }
}

const ensureSummary = (
  state: UIState,
  threadId: string,
): SessionSummary | null => {
  const t = state.threads.get(threadId)
  if (t) return t.summary
  // The thread might be in the list but not yet expanded.
  return state.threadList.find((s) => s.id === threadId) ?? null
}

/** Reduce a `UserMessage` ClientFrame's local optimistic state — used by
 *  the App when it sends a user-message before the server's user-accepted
 *  echo lands. We just pre-extend the in-flight turn with no text yet. */
export type ChatLocalAction =
  | { readonly tag: "select-thread"; readonly threadId: string | null }
  | { readonly tag: "select-account"; readonly accountId: string | null }
  | { readonly tag: "init-thread"; readonly summary: SessionSummary }
  | {
      readonly tag: "optimistic-user"
      readonly threadId: string
      readonly text: string
    }
  /** Client-side timeout elapsed for a still-pending job-input-request
   *  (no-op if it already settled/was removed). */
  | { readonly tag: "expire-input-request"; readonly requestId: string }
  /** Drop a job-input-request card outright - an explicit dismiss, or the
   *  panel's brief post-settle/expiry cleanup delay. */
  | { readonly tag: "remove-input-request"; readonly requestId: string }

export type Action = ServerFrame | ChatLocalAction

const isServerFrame = (a: Action): a is ServerFrame =>
  "type" in (a as Record<string, unknown>) &&
  typeof (a as { type: unknown }).type === "string"

export const reduce = (state: UIState, action: Action): UIState => {
  if (!isServerFrame(action)) {
    switch (action.tag) {
      case "select-thread":
        return { ...state, selectedThreadId: action.threadId }
      case "select-account":
        return { ...state, selectedAccountId: action.accountId }
      case "init-thread": {
        // Insert a placeholder ThreadView for a freshly-created thread
        // so the chat panel can render immediately even before the
        // first thread-snapshot arrives.
        if (state.threads.has(action.summary.id)) return state
        const next = new Map(state.threads)
        next.set(action.summary.id, {
          summary: action.summary,
          messages: [],
          throughSeq: -1,
          inFlight: null,
          lastError: null,
          artifacts: [],
        })
        const list = [
          action.summary,
          ...state.threadList.filter((s) => s.id !== action.summary.id),
        ]
        return { ...state, threads: next, threadList: list }
      }
      case "optimistic-user":
        // No-op visual marker for now — real "user-accepted" frame will
        // append the actual ChatMessage. Future: pending bubble.
        return state
      case "expire-input-request": {
        const cur = state.pendingInputRequests.find((r) => r.requestId === action.requestId)
        if (!cur || cur.status !== "pending") return state
        return {
          ...state,
          pendingInputRequests: state.pendingInputRequests.map((r) =>
            r.requestId === action.requestId ? { ...r, status: "expired" } : r,
          ),
        }
      }
      case "remove-input-request":
        if (!state.pendingInputRequests.some((r) => r.requestId === action.requestId)) return state
        return {
          ...state,
          pendingInputRequests: state.pendingInputRequests.filter(
            (r) => r.requestId !== action.requestId,
          ),
        }
    }
  }

  const frame = action
  switch (frame.type) {
    case "hello":
      return {
        ...state,
        advertisedKinds: frame.kinds,
        capabilities: frame.capabilities,
        // Capture server-advertised models when present. null means the server
        // is older and omitted the field; the UI falls back to its hardcoded
        // list. undefined → null so UIState's type stays non-nullable-optional.
        availableModels: frame.availableModels ?? null,
        // Capture the additive server descriptor when present. null means the
        // server is older and omitted the field. Older clients ignore it.
        serverDescriptor: frame.descriptor ?? null,
        closeReason: null,
      }
    case "event": {
      const next = [frame.event, ...state.events].slice(0, MAX_RETAINED)
      return {
        ...state,
        events: next,
        seenKinds: addKindIfNew(state.seenKinds, frame.event.kind),
      }
    }
    case "drop":
      return {
        ...state,
        droppedTotal: state.droppedTotal + frame.n,
        lastDrop: { n: frame.n, since: frame.since },
      }
    case "ping":
      return { ...state, lastPingAt: frame.ts }
    case "bye":
      return { ...state, closeReason: frame.reason }
    case "thread-list":
      return { ...state, threadList: frame.threads }
    case "thread-created": {
      // Server auto-subscribes; we'll get a thread-snapshot next.
      const next = new Map(state.threads)
      next.set(frame.thread.id, {
        summary: frame.thread,
        messages: [],
        throughSeq: -1,
        inFlight: null,
        lastError: null,
        artifacts: [],
      })
      const list = [
        frame.thread,
        ...state.threadList.filter((s) => s.id !== frame.thread.id),
      ]
      // System-tagged threads (e.g. dream/survey scratch threads the server
      // mints in the background) must never hijack the user's selection.
      // Only a thread the user actually opened should become "selected".
      const isSystemThread = frame.thread.tags.includes(SYSTEM_THREAD_TAG)
      return {
        ...state,
        threads: next,
        threadList: list,
        selectedThreadId: isSystemThread
          ? state.selectedThreadId
          : frame.thread.id,
        // A thread was created successfully — clear any prior create error.
        threadCreateError: null,
      }
    }
    case "thread-snapshot": {
      const summary = ensureSummary(state, frame.threadId)
      const placeholder: SessionSummary = summary ?? {
        id: frame.threadId,
        parentId: null,
        title: null,
        tags: [],
        createdAt: 0,
        endedAt: null,
        model: "",
        status: "active",
        lastMessageAt: null,
        lastMessagePreview: null,
      }
      const next = new Map(state.threads)
      const cur = state.threads.get(frame.threadId)
      // A re-paint snapshot can be STALE: the server builds it while the live
      // forwarder keeps streaming (ui-ws awaits the snapshot without the
      // subscribe mutex), so a message appended after the snapshot was built
      // is newer than the snapshot's throughSeq. Keep such messages (seq
      // above the snapshot's mark) instead of dropping them: they cannot
      // duplicate anything the snapshot holds, since every snapshot message
      // sits at or below its throughSeq by construction.
      const newer = (cur?.messages ?? []).filter((m) => m.seq > frame.throughSeq)
      next.set(frame.threadId, {
        summary: cur?.summary ?? placeholder,
        messages: [...frame.messages, ...newer],
        throughSeq: Math.max(frame.throughSeq, ...newer.map((m) => m.seq)),
        inFlight: cur?.inFlight ?? null,
        lastError: cur?.lastError ?? null,
        artifacts: cur?.artifacts ?? [],
      })
      return { ...state, threads: next }
    }
    case "user-accepted":
      return updateThread(state, frame.threadId, (t) => {
        if (frame.seq <= t.throughSeq) return t // dedupe
        return {
          ...t,
          messages: [...t.messages, frame.message],
          throughSeq: Math.max(t.throughSeq, frame.seq),
          lastError: null,
        }
      })
    case "assistant-delta":
      return updateThread(state, frame.threadId, (t) => ({
        ...t,
        inFlight: { turnId: frame.turnId, text: frame.text },
      }))
    case "assistant-done":
      return updateThread(state, frame.threadId, (t) => {
        if (frame.seq <= t.throughSeq) {
          return { ...t, inFlight: null }
        }
        return {
          ...t,
          messages: [...t.messages, frame.message],
          throughSeq: Math.max(t.throughSeq, frame.seq),
          inFlight: null,
        }
      })
    case "assistant-error":
      return updateThread(state, frame.threadId, (t) => ({
        ...t,
        inFlight: null,
        lastError: frame.error,
      }))
    case "artifacts-extracted":
      return updateThread(state, frame.threadId, (t) => {
        // Replace any prior artifacts for this messageId (idempotent
        // under reconnect-during-extraction) and append new ones.
        const filtered = t.artifacts.filter(
          (a) => !a.id.startsWith(frame.messageId + ":"),
        )
        return { ...t, artifacts: [...filtered, ...frame.artifacts] }
      })
    case "account-list": {
      return {
        ...state,
        accounts: frame.accounts,
        // selectedAccountId intentionally NOT changed here.
        // null = "Auto" (broker picks). User must explicitly select an account.
        // On reconnect, user's prior selection is preserved as-is.
      }
    }
    case "account-status":
      // Mutation ack — consumed by Settings Accounts pending-request tracker.
      return state
    case "skill-catalog":
      // Server-authored catalog replaces wholesale (sent after hello and
      // re-sent after each successful toggle) — same idiom as account-list.
      return { ...state, skills: frame.skills, skillError: null }
    case "skill-status": {
      // ok:true → reflect the confirmed state on the matching row (the
      // refreshed catalog usually follows, but this keeps the UI correct
      // even if that frame is dropped) and clear any stale error.
      // ok:false → keep rows untouched (no optimistic flip to revert) and
      // surface the short server-provided reason.
      if (!frame.ok) {
        return { ...state, skillError: frame.message ?? "skill toggle failed" }
      }
      return {
        ...state,
        skillError: null,
        skills: state.skills.map((s) =>
          s.id === frame.id ? { ...s, enabled: frame.enabled } : s,
        ),
      }
    }
    case "connector-catalog":
      return { ...state, connectorCatalog: frame.connectors }
    case "connector-list":
      // Server-authored, broadcast on every change — replace wholesale and
      // clear any stale error (a successful op produced this list).
      return { ...state, connectorInstances: frame.instances, connectorError: null }
    case "connector-status":
      return frame.ok
        ? { ...state, connectorError: null }
        : { ...state, connectorError: frame.message ?? "connector request failed" }
    case "artifact-list":
      // Server-authored, broadcast on every pin/unpin/update — replace
      // wholesale (most-recently-updated first, ordered server-side).
      return { ...state, pinnedArtifacts: frame.artifacts }
    case "artifact-update": {
      // A single artifact gained a new version. Replace it in place if
      // present, else prepend (a pin we hadn't yet seen). Keep newest first.
      const others = state.pinnedArtifacts.filter(
        (a) => a.id !== frame.artifact.id,
      )
      return { ...state, pinnedArtifacts: [frame.artifact, ...others] }
    }
    case "workflow-list":
      // Server-authored, read-only gallery — replace wholesale.
      return { ...state, workflows: frame.workflows }
    case "workflow-runs": {
      // Run history for one job — keyed by jobId, replaced on each fetch.
      const next = new Map(state.workflowRuns)
      next.set(frame.jobId, frame.runs)
      return { ...state, workflowRuns: next }
    }
    case "job-input-request": {
      // Ignore a duplicate requestId (already pinned) rather than double-add.
      if (state.pendingInputRequests.some((r) => r.requestId === frame.requestId)) return state
      const card: PendingInputRequest = {
        requestId: frame.requestId,
        runId: frame.runId,
        jobId: frame.jobId,
        jobName: frame.jobName,
        prompt: frame.prompt,
        timeoutMs: frame.timeoutMs,
        status: "pending",
        message: null,
      }
      // Newest-on-top: prepend.
      return { ...state, pendingInputRequests: [card, ...state.pendingInputRequests] }
    }
    case "job-input-status": {
      const cur = state.pendingInputRequests.find((r) => r.requestId === frame.requestId)
      // Unknown requestId (already removed/never seen) or already settled -
      // a late/duplicate status ack must not resurrect or re-settle a card.
      if (!cur || cur.status !== "pending") return state
      return {
        ...state,
        pendingInputRequests: state.pendingInputRequests.map((r) =>
          r.requestId === frame.requestId
            ? { ...r, status: frame.ok ? "answered" : "rejected", message: frame.message ?? null }
            : r,
        ),
      }
    }
    case "suggested-action-set": {
      // Server-authored full set for one thread (initial paint + replay-on-open
      // + re-sent wholesale on change) — replace that thread's slice. Other
      // threads untouched (per-thread scope).
      const next = new Map(state.suggestedActions)
      next.set(frame.threadId, frame.actions)
      return { ...state, suggestedActions: next }
    }
    case "suggested-action-update": {
      // One action changed (status/execution delta). Replace it in the thread's
      // array by id, or append if not yet seen (a live action arriving before
      // any set). Server status is authoritative.
      const next = new Map(state.suggestedActions)
      const cur = next.get(frame.threadId) ?? []
      const seen = cur.some((a) => a.id === frame.action.id)
      next.set(
        frame.threadId,
        seen
          ? cur.map((a) => (a.id === frame.action.id ? frame.action : a))
          : [...cur, frame.action],
      )
      return { ...state, suggestedActions: next }
    }
    case "fork-proposal-set": {
      const next = new Map(state.forkProposals)
      next.set(frame.threadId, frame.proposals)
      return { ...state, forkProposals: next }
    }
    case "fork-proposal-update": {
      const next = new Map(state.forkProposals)
      const cur = next.get(frame.threadId) ?? []
      const seen = cur.some((p) => p.id === frame.proposal.id)
      const updated = seen
        ? cur.map((p) => (p.id === frame.proposal.id ? frame.proposal : p))
        : [...cur, frame.proposal]
      // Drop non-pending proposals so the marker disappears after claim/accept
      // or dismiss (seed never lives client-side).
      next.set(
        frame.threadId,
        updated.filter((p) => p.status === "pending"),
      )
      return { ...state, forkProposals: next }
    }
    case "pty-output":
      // pty output is consumed by the setup terminal directly off the
      // transport (streamy frame), not folded into store state.
      return state
    case "turn-complete":
      // End-of-agentic-turn marker. seq-keyed clients render from finalized
      // messages, so the "whole turn is over" signal carries no new state for
      // them — only the moon's grouped activity timeline needs it. No-op here.
      return state
    case "connector-oauth-redirect":
      // The consent URL is consumed by the Moon directly off the transport
      // (it opens the browser + binds the loopback); the web client can't
      // bind a loopback, so this frame carries no store state here.
      return state
    case "vault-list":
      // Server-authoritative registry (metadata + pointers only; no values).
      // Sent after hello + after every successful mutation — replace wholesale.
      // `storage` is additive (W2): a pre-W2 server omits it, so fall back to
      // null and leave the rest of the frame handling unchanged.
      return {
        ...state,
        vaultItems: frame.items,
        vaultSync: frame.sync ?? null,
        vaultStorage: frame.storage ?? null,
      }
    case "vault-status":
      // Mutation ack — consumed by the UI's pending-request tracker, not
      // folded into persistent store state (the fresh vault-list that follows
      // a successful mutation already updates the list).
      return state
    case "model-routing-list":
      // Server-authoritative model-routing config (metadata + opaque refs only;
      // no secret values). Consumed directly by the settings-models panel via
      // its own WS registry; the shared store does not need to cache it.
      return state
    case "model-routing-status":
      // Save-ack consumed by the settings-models panel pending-request tracker.
      // No shared store state to update.
      return state
    case "thread-config":
      // Ack for set-thread-config. The store has no model/effort state today
      // (that lives in cfg().model/cfg().effort in App.tsx). The UI layer
      // reads applied/deferred/rejected from this frame directly. No-op here.
      return state
    case "widget-open":
    case "open-artifact-widget":
      // Imperative "open a panel" commands from the agent. They drive the board
      // (summon a panel / select an artifact) as a SIDE EFFECT, handled in the
      // App.tsx onFrame interceptor — they carry no persistent store state.
      return state
    case "mcp-resource-result":
    case "mcp-tool-result":
      // MCP Apps relay replies. Correlated by requestId to a pending promise in
      // the App.tsx onFrame interceptor (the mcp-app iframe host awaits them);
      // no persistent store state. Still dispatched for exhaustiveness.
      return state
    case "result-delivered":
      // #124: a background/job result landed in a thread. Transient toast —
      // surfaced as a side effect in the App.tsx onFrame interceptor (like
      // widget-open), not persistent store state. The result message itself
      // arrives via assistant-done and IS folded into the thread's messages.
      return state
    case "smart-bar":
      // Server-assembled context item list for the active thread. Replace
      // wholesale — the server re-pushes the full list on every context
      // change. Guard against stale frames that arrive after a thread switch
      // (the server may re-push for a thread we already navigated away from).
      return {
        ...state,
        smartBarItems: frame.items,
        smartBarThreadId: frame.threadId,
      }
    case "thread-archived":
    case "thread-unarchived":
      // Phase 3 archive/unarchive ack frames. The thread list is refreshed
      // by the UI re-querying list-threads after these acks — no persistent
      // store state to fold here (same pattern as vault-status).
      return state
    case "thread-archive-error":
      // Phase 3: operation failed (thread not found / registry unavailable).
      // No persistent state to update; the UI layer handles the refresh.
      return state
    case "queue-update":
      // Queue + Steer: the waiting-message tray is drawn by clients that
      // offer a Steer button (Moon). This store has no queue view yet.
      return state
    case "thread-create-error":
      // A `new-thread` request failed before a thread row existed. Surface the
      // reason at the top level so the UI can stop its "creating…" spinner and
      // show the error instead of waiting forever for a `thread-created`.
      return { ...state, threadCreateError: frame.message }
    default: {
      // Exhaustiveness guard: when every ServerFrame member has a matching
      // case arm, TypeScript narrows `frame` to `never` here. Adding a new
      // ServerFrame member WITHOUT a matching case becomes a compile-time
      // error on the assignment below. The `return state` keeps runtime
      // forward-compat: a newer server CAN send unknown frame types and the
      // store stays intact. The `void` suppresses "variable unused" lints.
      const _exhaustive: never = frame satisfies never
      void _exhaustive
      return state
    }
  }
}

export const filterEvents = (
  events: ReadonlyArray<ObsEvent>,
  selectedKinds: ReadonlySet<string>,
): ReadonlyArray<ObsEvent> => {
  if (selectedKinds.size === 0) return events
  return events.filter((e) => selectedKinds.has(e.kind))
}
