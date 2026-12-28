/**
 * UIWebSocketServer — exposes UIService.subscribe over a WebSocket.
 *
 * Design (per advisor pre-flight):
 *   - Native `node:http` + `ws@8` (matches gateway/adapters/http.ts precedent;
 *     no Hono dep).
 *   - Bind `127.0.0.1` by default — never expose this to the network.
 *     Cross-machine UI runs over an SSH tunnel or reverse-proxy with TLS.
 *   - Bearer token auth: `Authorization: Bearer <token>` on the upgrade
 *     request. Token loaded out-of-band (env / 1Password) by the caller.
 *   - Per-connection bounded buffer with **drop-oldest** semantics. The shared
 *     UIService PubSub fan-out is unbounded → if we back-pressured one slow
 *     consumer it would back-pressure ALL consumers. Dropping per-connection
 *     keeps the rest healthy.
 *   - On overflow, emit a `{type:"drop", n, since}` frame so the client knows
 *     it missed events and can re-fetch from a durable source if needed.
 *   - Lifetime: server is a Layer.effect resource; on Scope close it
 *     gracefully closes the http server + every active WebSocket + the per-
 *     connection forwarder fibers.
 *   - Each connection forks into the SERVER's scope (not the request's) so
 *     graceful shutdown can interrupt them deterministically.
 *
 * Errors:
 *   - HTTP 401 on missing/invalid bearer.
 *   - HTTP 426 on non-WS requests to the WS path.
 *   - HTTP 200 on `/healthz` (no auth — for liveness).
 *   - Anything else → HTTP 404.
 */
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Ref,
  Schedule,
  Semaphore,
  Stream,
} from "effect"
import type * as Scope from "effect/Scope"
import * as http from "node:http"
import { randomUUID } from "node:crypto"
import { WebSocketServer, type WebSocket } from "ws"
import { UIService } from "@luna/core"
import {
  ALLOWED_ATTACHMENT_MEDIA_TYPES as ALLOWED_ATTACH_MEDIA_TYPES,
  MAX_IMAGE_RAW_BYTES,
  MAX_PDF_RAW_BYTES,
  MAX_TURN_RAW_BYTES,
  MAX_ATTACHMENTS_PER_TURN,
} from "@luna/core"
import type {
  ChatService,
  ChatFrame,
  DeliveryNotification,
} from "@luna/chat-service"
import type { LocalShellBridge } from "./local-shell-bridge.js"
import {
  JOURNAL_PATH,
  JournalInFlight,
  JournalRateLimiter,
  handleJournalRequest,
  resolveJournalToken,
  type JournalSink,
} from "./journal-route.js"
import type { SecretRequestBridge } from "./secret-request-bridge.js"
import {
  UI_WS_PROTOCOL_VERSION,
  type ClientFrame,
  type ServerFrame,
  type PtyOutputFrame,
} from "./protocol.js"
import { projectLunaDescriptor } from "./descriptor.js"
import {
  createSmartBarContextModule,
  type SmartBarContext,
} from "./smart-bar-context.js"
import type { SurveyItem, SurveyVerdict } from "@luna/core"

/**
 * Resolved Survey handle for the WS server (Phase 3 D3). Passed as a plain
 * handle (NOT a Tag) so the server's environment doesn't grow a Survey
 * dependency — mirrors the accountBroker pattern exactly.
 *
 * When provided:
 *   - After `hello`, the server fire-and-forgets a `pendingSurvey(now)` call;
 *     if due it pushes a `survey-request` frame.
 *   - Inbound `survey-response` frames are routed to `submitVerdicts`, which
 *     pins every verdict's `at` to `frame.issuedAt` before calling
 *     processVerdict (D-LOCK-5 idempotency — a re-delivered answer cannot
 *     double-move the EWMA because survey.ts keys on (ref, signalKind, at)).
 *
 * NO snooze handle (Execution Correction #1): dismiss is a client-side no-op.
 */
export interface SurveyWsHandle {
  /**
   * Check whether a survey is due at `now` and return its items + issuedAt,
   * or null if not due.
   *
   * Called by the server at two moments:
   *   1. once at connection-time (right after `hello`), and
   *   2. periodically thereafter for the lifetime of the connection
   *      (default cadence: every 60s; configurable via
   *      UIWebSocketServerConfig.surveyPollIntervalMs).
   *
   * The recurring re-check exists for long-lived clients (e.g. the Moon
   * desktop app, which stays connected for hours/days): without it a
   * survey that becomes due mid-session — typically after the nightly
   * dream-cron proposes new beliefs — would never reach the operator.
   * Fire-and-forget at the call site, so backend failures here never tear
   * down the connection.
   */
  readonly pendingSurvey: (
    now: number,
  ) => import("effect").Effect.Effect<
    { readonly issuedAt: number; readonly items: ReadonlyArray<SurveyItem> } | null,
    unknown
  >
  /**
   * Process all verdicts from a single survey response. The server PINS
   * each verdict's `at` to `issuedAt` before calling this (D-LOCK-5), so
   * re-delivering the same `survey-response` frame is a no-op server-side.
   *
   * `surveyId` — the wire-level survey instance id (from SurveyResponseFrame).
   * `issuedAt` — the stable survey timestamp (from the SurveyRequestFrame);
   *   this is the idempotency anchor used by survey.ts (ref, signalKind, at).
   * `verdicts` — already-pinned: each `v.at` has been set to `issuedAt`.
   */
  readonly submitVerdicts: (
    surveyId: string,
    issuedAt: number,
    verdicts: ReadonlyArray<SurveyVerdict>,
  ) => import("effect").Effect.Effect<void, unknown>
}

export interface UIWebSocketServerConfig {
  /** TCP port. Default: 4753 (UISE). */
  readonly port?: number
  /**
   * Bind address. Default: "127.0.0.1" — DO NOT change without TLS + auth
   * hardening. The bearer token is the only auth layer.
   */
  readonly host?: string
  /**
   * Bearer token required on the upgrade `Authorization` header.
   * If unset, the server REFUSES TO START — fail-closed beats fail-open.
   */
  readonly token: string
  /**
   * Per-connection bounded buffer size (in events). Default: 256.
   * Slow consumers exceeding this see drop-oldest + a `drop` frame.
   */
  readonly perConnectionCapacity?: number
  /**
   * WS path. Default: "/ui".
   */
  readonly path?: string
  /**
   * Keep-alive ping interval (ms). 0 disables. Default: 30_000.
   */
  readonly pingIntervalMs?: number
  /**
   * Per-connection survey re-check cadence (ms). 0 disables the recurring
   * poller (the connection-time check still runs). Default: 60_000.
   *
   * Lower values reduce the latency between a survey becoming due and a
   * `survey-request` frame reaching a long-lived client (e.g. Moon), at
   * the cost of one extra alignment-store read per connection per tick.
   * Tests use a very small value (e.g. 50ms) so the poller is observable
   * within a vitest's time budget.
   */
  readonly surveyPollIntervalMs?: number
  /**
   * Kinds advertised in the `hello` frame. Should match the kind
   * whitelist configured on `UIService.makeLayer`. The server itself
   * does not filter — UIService already filtered upstream — this is
   * purely informational so clients know what to expect.
   * Default: empty.
   */
  readonly advertisedKinds?: ReadonlyArray<string>
  /**
   * Git short-SHA of the running server build. When provided, it is echoed
   * in the `hello` frame's `buildSha` field and in `/readyz` JSON so any
   * surface can tell which commit is running. Additive — absent = field
   * omitted from both (older clients/consumers ignore it).
   */
  readonly buildSha?: string
  /**
   * Semver of the running server release (e.g. "0.1.0"). When provided, it
   * is echoed in the `hello` frame's `serverVersion` field and in `/readyz`
   * JSON. Source: `LUNA_BUILD_VERSION` env → `git describe --tags --match
   * 'server-v*'` → graceful fallback (resolved in chat-server.ts and
   * threaded in here). Additive — absent = field omitted; older clients and
   * older consumers ignore it.
   */
  readonly serverVersion?: string
  /**
   * Optional live JobTicker health for `/readyz.scheduler` (additive).
   * When provided, /readyz includes a `scheduler` object. Absent → field
   * omitted (setup-mode and older boots). Default: report-only — overall
   * status stays `ok` even if scheduler is degraded unless
   * `LUNA_SCHEDULER_STRICT_READY=1` (read by the caller that supplies this
   * getter, or by server when `strictSchedulerReady` is true).
   */
  readonly getSchedulerHealth?: () => {
    readonly status: "ok" | "degraded" | "initializing"
    readonly lastTickAt: number | null
    readonly lastTickAgeMs: number | null
    readonly inFlight: number
    readonly tickIntervalMs: number
    readonly lastTick: {
      readonly considered: number
      readonly claimed: number
      readonly forked: number
      readonly skippedInFlight: number
      readonly skippedNoCapacity: number
      readonly failedInline: number
    }
  } | null
  /**
   * When true AND getSchedulerHealth().status === "degraded", /readyz top-level
   * `status` becomes `"degraded"` (HTTP still 200). Default false — chat stays
   * ready when only the scheduler is unhealthy.
   */
  readonly strictSchedulerReady?: boolean
  /**
   * Human-readable name for this server instance. Echoed in the hello frame's
   * `descriptor.identity.name` field. Additive — absent = defaults to "luna".
   */
  readonly serverName?: string
  /**
   * Operator-configured model list for the UI model-switcher dropdown.
   * When provided, the array is echoed verbatim in the `hello` frame's
   * `availableModels` field. Additive — absent = field omitted; clients
   * fall back to their own hardcoded list (graceful degradation). The FIRST
   * entry is treated by clients as the recommended default. Built by
   * `buildAvailableModels()` in chat-server.ts, which merges
   * `LUNA_UI_MODELS` overrides with the built-in base list.
   */
  readonly availableModels?: ReadonlyArray<{
    readonly id: string
    readonly label: string
    /**
     * Effort options valid for THIS model, server-computed. Absent on older
     * servers; empty array = model takes no effort param. Clients never
     * compute this matrix - always defer to this field. May include the
     * "ultracode" pseudo-token for xhigh-capable models (see
     * HelloFrame.availableModels in protocol.ts).
     */
    readonly efforts?: ReadonlyArray<"low" | "medium" | "high" | "xhigh" | "max" | "ultracode">
    /**
     * Effort a fresh thread should DEFAULT to for this model when the client
     * persists none - server-computed via defaultEffortForModel(). Absent on
     * models with no opinion; clients then fall back to the weakest level.
     */
    readonly defaultEffort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultracode"
  }>
  /**
   * Optional ChatService binding. When provided, the server:
   *   - flips `capabilities.chat` and `capabilities.streamingDeltas` to
   *     `true` in the hello frame
   *   - parses inbound ClientFrames and routes chat ops (subscribe /
   *     unsubscribe / list-threads / new-thread / user-message /
   *     interrupt) to the supplied ChatService
   *   - per connection, forks one forwarder fiber per subscribed thread,
   *     translating ChatFrame → ServerFrame on the wire
   *
   * The base obs path (event/drop/ping) keeps working unchanged when
   * this is unset. Pass the resolved service handle (not the
   * `Context.Service` key) so the server's environment doesn't grow a
   * `ChatService` dependency.
   * Pass `null` explicitly in setup-mode (same as absent — server
   * advertises `setup:true, chat:false`).
   */
  readonly chatService?: Context.Service.Shape<typeof ChatService> | null
  /**
   * Optional AccountBroker handle. When provided, the server sends an
   * `account-list` frame to each client immediately after the `hello`
   * frame, populated with all "anthropic"-kind accounts. If absent, no
   * `account-list` is sent (graceful degradation).
   * Pass `null` explicitly in setup-mode (same as absent).
   *
   * Mutations are NOT on this handle — AccountBroker is load-once-at-boot.
   * See `accountManageService` (SQL write + scheduleRestart).
   */
  readonly accountBroker?: {
    readonly list: (kindFilter?: string) => import("effect").Effect.Effect<ReadonlyArray<{
      readonly id: string
      readonly label: string
      readonly kind: string
      readonly health: string
    }>>
  } | null
  /**
   * Optional account-manage service (Moon Settings Accounts). When provided:
   *   - advertises `capabilities.accountManage: true`
   *   - routes inbound `account-add` / `account-rm` → SQLite write →
   *     `account-status` ack → refreshed `account-list` → `scheduleRestart`
   *       (AccountBroker is load-once-at-boot; restart rebuilds the Layer)
   *
   * Structural type — mirrors modelRoutingService. Pass `null`/absent to
   * disable (frames ignored; clients hide the Accounts settings tab).
   */
  readonly accountManageService?: {
    readonly list: () => ReadonlyArray<{
      readonly id: string
      readonly label: string
      readonly kind: string
      readonly health: string
    }>
    readonly add: (input: {
      readonly id: string
      readonly label: string
      readonly kind: string
      readonly secretRef: string
    }) => { readonly ok: boolean; readonly message: string }
    readonly remove: (input: {
      readonly id: string
    }) => { readonly ok: boolean; readonly message: string }
    readonly scheduleRestart?: () => void
  } | null
  /**
   * Optional agent-roster handle (agent sidebar S1). When provided, the
   * server advertises `capabilities.agents: true` and sends an `agent-list`
   * frame after `hello` (fire-and-forget, like account-list).
   *
   * The handle's list() MUST already be wire-safe (metadata only — name +
   * description, never prompts/tools/mcpServers): the chat-server adapter
   * projects via projectAgentRoster BEFORE this package ever sees the
   * definitions, so a logging or serialization bug here cannot leak prompt
   * content. Structural type keeps the dependency surface narrow — mirrors
   * accountBroker exactly. Pass `null` explicitly in setup-mode (same as
   * absent).
   */
  readonly agentRoster?: {
    readonly list: () => import("effect").Effect.Effect<ReadonlyArray<{
      readonly name: string
      readonly description: string
    }>>
  } | null
  /**
   * Optional skill-catalog handle (PRD Part B). When provided, the server:
   *   - advertises `capabilities.skills: true`
   *   - sends a `skill-catalog` frame after `hello` (fire-and-forget, like
   *     account-list) so the Skills settings tab renders on connect
   *   - routes inbound `skill-toggle` frames → setEnabled, acking with
   *     `skill-status` + a refreshed `skill-catalog` to the toggling client
   *
   * The handle's catalog() MUST already be wire-safe (metadata only, no
   * skill bodies) — the chat-server adapter strips bodies BEFORE this
   * package ever sees them, so a logging or serialization bug here cannot
   * leak prompt content. Structural type (not the core Tag) keeps this
   * package's dependency surface narrow — mirrors accountBroker exactly.
   * Pass `null` explicitly in setup-mode (same as absent).
   */
  readonly skillRegistry?: {
    readonly catalog: () => import("effect").Effect.Effect<
      ReadonlyArray<import("./protocol.js").SkillCatalogItem>
    >
    readonly setEnabled: (
      id: string,
      enabled: boolean,
    ) => import("effect").Effect.Effect<void, unknown>
    /**
     * Optional change-notification registration: the server passes a
     * `notify` callback; the provider calls it whenever the catalog
     * changes OUTSIDE a client toggle (the ~30s user-skills hot-load).
     * On notify, the server broadcasts a fresh `skill-catalog` to every
     * connected client — without it, a hot-loaded/removed user skill is
     * invisible to long-lived clients (the Moon) until reconnect.
     */
    readonly changes?: (notify: () => void) => void
  } | null
  /**
   * Optional capability handle (capability layer — backend-advertised
   * commands). When provided, the server:
   *   - advertises `capabilities.commands: true`
   *   - sends a `capability-catalog` frame after `hello` (fire-and-forget,
   *     like skill-catalog) so clients render advertised commands on connect
   *   - routes inbound `capability-execute` frames → execute, UNICASTing a
   *     `capability-execute-result` back to the requesting socket ONLY
   *
   * v1 is a STATIC catalog (no `changes` hook). The handle's catalog() MUST
   * already be wire-safe (metadata only — the chat-server adapter builds the
   * descriptors literally). Structural type (not the core Tag) keeps this
   * package's dependency surface narrow — mirrors skillRegistry exactly. Pass
   * `null` explicitly in setup-mode (same as absent).
   */
  readonly capabilityRegistry?: {
    readonly catalog: () => import("effect").Effect.Effect<
      import("./protocol.js").WireCapabilityCatalog
    >
    readonly execute: (req: {
      kind: string
      id: string
      args?: Record<string, unknown>
    }) => import("effect").Effect.Effect<{ ok: boolean; message?: string }>
  } | null
  /**
   * Optional thread-archive notifier (14-day auto-archive policy). The server
   * passes a `notify` callback; the provider (chat-server's runAutoArchive
   * loop) calls it with the ids it archived OUTSIDE any client request. On
   * notify, the server broadcasts a `thread-archived` frame for each id to
   * every connected client, so an actively-viewed thread that gets
   * auto-archived recovers gracefully (the client clears + re-lists). Without
   * it, server-side auto-archive is invisible to live clients until reconnect.
   * Mirrors skillRegistry.changes. Pass `null`/absent in setup-mode.
   */
  readonly threadArchiveNotifier?: {
    readonly changes: (
      notify: (threadIds: ReadonlyArray<string>) => void,
    ) => void
  } | null
  /**
   * Optional connector handle (PRD Part A §18). When provided, the server
   * advertises `capabilities.connectors`, sends `connector-catalog` +
   * `connector-list` after hello, and routes the client-brokered OAuth
   * handshake + connect/disconnect. The handle's outputs MUST already be
   * wire-safe (the chat-server adapter projects instances to status +
   * metadata; no secretRef, no tokens). Structural type — mirrors
   * accountBroker/skillRegistry. Pass `null` explicitly in setup-mode.
   */
  readonly connectorService?: {
    readonly catalog: () => import("effect").Effect.Effect<
      ReadonlyArray<import("./protocol.js").ConnectorCatalogItem>
    >
    readonly list: () => import("effect").Effect.Effect<
      ReadonlyArray<import("./protocol.js").ConnectorInstanceItem>
    >
    readonly beginAuth: (input: {
      readonly definitionId: string
      readonly label: string
      readonly capabilityIds?: ReadonlyArray<string>
      readonly loopbackPort: number
    }) => import("effect").Effect.Effect<
      { readonly pendingId: string; readonly authUrl: string },
      unknown
    >
    readonly completeAuth: (input: {
      readonly pendingId: string
      readonly code: string
      readonly state: string
    }) => import("effect").Effect.Effect<
      import("./protocol.js").ConnectorInstanceItem,
      unknown
    >
    readonly connect: (input: {
      readonly definitionId: string
      readonly label: string
      readonly secretRef?: string
      readonly capabilityIds?: ReadonlyArray<string>
    }) => import("effect").Effect.Effect<
      import("./protocol.js").ConnectorInstanceItem,
      unknown
    >
    readonly disconnect: (
      instanceId: string,
    ) => import("effect").Effect.Effect<boolean, unknown>
    /** PRD §23 (M2.6): persist the operator's per-operator OAuth client
     *  credentials so the consent flow runs without hand-editing ~/.luna/.env.
     *  Values are written server-side and never echoed. */
    readonly setClientCredentials: (input: {
      readonly definitionId: string
      readonly clientId: string
      readonly clientSecret?: string
    }) => import("effect").Effect.Effect<void, unknown>
  } | null
  /**
   * Optional pinned-artifact store handle (PRD Part C/W1 §18). When provided,
   * the server advertises `capabilities.artifacts`, sends an `artifact-list`
   * after hello, routes `artifact-pin`/`artifact-unpin`, and broadcasts a
   * fresh `artifact-list` to every client on any change. The handle's outputs
   * are already wire-safe (PinnedArtifactItem — metadata + content, no
   * secrets). Structural type — mirrors connectorService. `changes` lets
   * out-of-band edits (an agent patching an artifact, W4) re-broadcast.
   * Pass `null` explicitly in setup-mode.
   */
  readonly artifactStore?: {
    readonly list: () => import("effect").Effect.Effect<
      ReadonlyArray<import("./protocol.js").PinnedArtifactItem>
    >
    readonly pin: (input: {
      readonly id: string
      readonly title: string
      readonly content: string
      readonly lang?: string | null
      readonly kind?: import("./protocol.js").ArtifactKind
      readonly origin?: string | null
    }) => import("effect").Effect.Effect<
      import("./protocol.js").PinnedArtifactItem,
      unknown
    >
    readonly unpin: (
      id: string,
    ) => import("effect").Effect.Effect<boolean, unknown>
    /** Append a new version to an existing artifact (preserves the ledger +
     *  leaves bridgeCaps untouched). Returns null when the id isn't pinned. */
    readonly update?: (
      id: string,
      content: string,
    ) => import("effect").Effect.Effect<
      import("./protocol.js").PinnedArtifactItem | null,
      unknown
    >
    readonly changes?: (notify: () => void) => void
  } | null
  /**
   * Optional workflow-gallery handle (PRD Part C / W3). A READ-ONLY, wire-safe
   * view over the persisted jobs store: `list` returns every job projected to a
   * gallery tile (no secrets, no large output), `runs` returns one job's run
   * history. When provided, the server advertises `capabilities.workflows`,
   * sends `workflow-list` after hello, and routes `workflow-runs-request` +
   * `workflow-refresh`. Structural type — mirrors artifactStore. Pass `null`
   * in setup-mode.
   */
  readonly workflowGallery?: {
    readonly list: () => import("effect").Effect.Effect<
      ReadonlyArray<import("./protocol.js").WorkflowGalleryItem>
    >
    readonly runs: (
      jobId: string,
      limit?: number,
    ) => import("effect").Effect.Effect<
      ReadonlyArray<import("./protocol.js").WorkflowRunItem>
    >
  } | null
  /**
   * Optional Suggested Actions handle. When provided, the server advertises
   * `capabilities.suggestedActions` and routes `suggested-action-respond` to
   * `respond` (accept → auto-execute, dismiss). The resulting status/list
   * frames reach the client over the normal chat subscribe stream (the service
   * publishes onto the thread's pubsub), so this handle only needs `respond`.
   * Errors are swallowed by the adapter — `respond` never fails the caller.
   * Pass `null` in setup-mode. Structural type — mirrors workflowGallery.
   */
  readonly suggestedActions?: {
    readonly respond: (input: {
      readonly threadId: string
      readonly actionId: string
      readonly decision: "accept" | "dismiss"
    }) => import("effect").Effect.Effect<void>
  } | null
  /**
   * Optional conversation-forking handle (#221). When provided, the server
   * advertises `capabilities.threadForks`, routes `fork-proposal-respond`,
   * replays pending proposals on subscribe, and fans out live
   * `fork-proposal-update` frames from `changes`. Accept creates the sibling
   * thread (resume-fork), seeds it, and opens a chat widget for the accepting
   * connection.
   */
  readonly threadForks?: {
    readonly listPending: (
      threadId: string,
    ) => import("effect").Effect.Effect<
      ReadonlyArray<import("./protocol.js").ForkProposalWire>
    >
    readonly respond: (input: {
      readonly threadId: string
      readonly proposalId: string
      readonly decision: "accept" | "dismiss"
    }) => import("effect").Effect.Effect<{
      readonly ok: boolean
      readonly childThreadId?: string
      readonly message?: string
    }>
    readonly changes: import("effect").Stream.Stream<
      import("./protocol.js").ForkProposalWire
    >
  } | null
  /**
   * Optional local-shell bridge. When provided, clients may advertise
   * terminal execution capability and receive local-shell request frames
   * from MCP tools bound to the same thread.
   * Pass `null` explicitly in setup-mode (same as absent).
   */
  readonly localShellBridge?: LocalShellBridge | null
  /**
   * Optional Survey handle (Phase 3 D3). When provided, the server:
   *   - Pushes a `survey-request` frame after `hello` if a survey is due
   *     (connection-time due-check — fire-and-forget, like account-list).
   *   - Routes inbound `survey-response` frames → submitVerdicts, with
   *     every verdict's `at` pinned to `frame.issuedAt` server-side (D-LOCK-5).
   *
   * Pass the RESOLVED handle (not the Tag) so the server's env stays narrow.
   * Absent = no survey push, no routing (graceful degradation).
   * Pass `null` explicitly in setup-mode (same as absent).
   *
   * NO snooze/dismiss config (Execution Correction #1): dismiss is a client
   * no-op; only answered surveys advance the schedule via getLastSurveyAt.
   */
  readonly survey?: SurveyWsHandle | null
  /**
   * Optional point-at-the-UI feedback sink. When provided, the server:
   *   - Advertises `capabilities.feedback` in the hello frame (Moon shows the
   *     feedback button only when this is true).
   *   - Routes inbound `feedback-submit` frames → `submit`, then unicasts a
   *     `feedback-ack { requestId, ok, message? }` echoing the client's
   *     requestId (mirrors capability-execute-result).
   *
   * Pass the RESOLVED handle (not a Tag) so the server's env stays narrow —
   * mirrors `suggestedActions`. `submit` returns `{ ok, message? }`, which maps
   * straight onto the ack. Absent/`null` = no feedback button, no routing.
   */
  readonly feedbackSink?: {
    readonly submit: (input: {
      readonly note: string
      readonly target?: unknown
      readonly page?: string
      readonly threadId?: string
      readonly appVersion?: string
      readonly appearance?: string
      readonly clientTs?: number
      /** Best-effort base64 PNG (no `data:` prefix) — see FeedbackSubmitFrame.screenshot. */
      readonly screenshot?: string
      /** Client-side capture failure reason when no screenshot could be taken.
       *  Mutually exclusive with `screenshot` — only present when capture failed. */
      readonly screenshotCaptureError?: string
    }) => import("effect").Effect.Effect<{ readonly ok: boolean; readonly message?: string }>
  } | null
  /**
   * Optional sink for `POST /v1/journal` (luna-journal Claude Code mod). The
   * route answers 503 unless BOTH this and `journalToken` are set. Pass it
   * only to the normal-mode server.
   */
  readonly journalSink?: JournalSink | null
  /**
   * Dedicated bearer for `/v1/journal` (LUNA_JOURNAL_TOKEN), at least 32
   * chars; shorter values disable the route. Never the main ui-ws token.
   */
  readonly journalToken?: string | null
  /** Test hook: overrides the 15 s absolute deadline per journal request. */
  readonly journalDeadlineMs?: number
  /**
   * Optional setup-mode pty factory. When provided:
   *   - The server registers an inbound message handler even when chat /
   *     localShellBridge / survey are all null (setup-mode), so the client can
   *     send pty-input and pty-resize frames.
   *   - Per connection, `onConnect` is called with a `send` callback that
   *     pushes `pty-output` frames to the client. The returned handles are used
   *     to forward inbound `pty-input` (→ write) and `pty-resize` (→ resize).
   *   - On ws close, the returned `close` handle is called to tear down the pty.
   *
   * Pass `null` explicitly when not in setup-mode.
   */
  readonly setupPty?: {
    onConnect: (send: (frame: PtyOutputFrame) => void) => {
      write: (utf8: string) => void
      resize: (cols: number, rows: number) => void
      close: () => void
    }
  } | null
  /**
   * Optional Vault service handle (Luna Vault V1). When provided, the server:
   *   - advertises `capabilities.vault: true`
   *   - pushes a `vault-list` frame after `hello` (same fire-and-forget pattern
   *     as `connector-catalog`) so the Vault settings section renders on connect
   *   - routes inbound `vault-put` / `vault-delete` / `vault-sync-config` /
   *     `vault-import` frames; after each mutation sends a `vault-status`
   *     (requestId-correlated) THEN a fresh `vault-list` to the requesting client
   *
   * The handle's `list()` output MUST be wire-safe (VaultWireItem — metadata +
   * opaque pointer refs, never credential values). Structural type — mirrors
   * connectorService / artifactStore. Pass `null` explicitly in setup-mode.
   *
   * SENSITIVE FRAME CONTRACT: `vault-put` and `vault-import` carry credential
   * values. This package NEVER logs the frame payload for those types — only
   * `frame.type` + `frame.requestId` are safe to log. The handle methods receive
   * the full frame for dispatch but are responsible for not leaking values into
   * their returned `message` strings.
   */
  readonly vaultService?: {
    readonly list: () => Promise<ReadonlyArray<import("./protocol.js").VaultWireItem>>
    readonly syncState: () => Promise<import("./protocol.js").VaultSyncWire | null>
    /**
     * Optional tiered-storage status snapshot (W2). A boot-time capability
     * summary (mode/writeTier/probes/envResidue count) attached to every
     * `vault-list` frame so the UI can render one "where secrets land" line.
     * METADATA ONLY - never a name or value. Absent on pre-W2 handles; the
     * server omits the frame field when this returns null.
     */
    readonly storage?: () => import("./protocol.js").VaultStorageWire | null
    readonly put: (
      f: import("./protocol.js").VaultPutFrame,
    ) => Promise<{ readonly ok: boolean; readonly message: string }>
    readonly remove: (
      f: import("./protocol.js").VaultDeleteFrame,
    ) => Promise<{ readonly ok: boolean; readonly message: string }>
    readonly setSyncConfig: (
      f: import("./protocol.js").VaultSyncConfigFrame,
    ) => Promise<{ readonly ok: boolean; readonly message: string }>
    readonly importItems: (
      f: import("./protocol.js").VaultImportFrame,
    ) => Promise<{ readonly ok: boolean; readonly message: string }>
    /**
     * Optional out-of-band change subscription (same contract as
     * skillRegistry.changes): the server registers a `notify` callback and,
     * on each notify, broadcasts a fresh `vault-list` to every connected
     * client. Covers registry changes no client initiated — e.g. the
     * 1Password sync poll loop adopting/removing rows.
     */
    readonly changes?: (notify: () => void) => void
  } | null
  /**
   * Optional handler for the Moon secure-entry `register-op-token` frame.
   * When provided, an inbound `register-op-token` is routed here; the handler
   * validates + persists the 1Password service-account token and resolves to a
   * status the server relays as a `register-op-token-status` frame.
   *
   * The `token` is SENSITIVE: the handler MUST NOT log it or include it in the
   * returned `message`. This package never logs the frame (the unknown-frame
   * path logs only `frame.type`). The handler should never reject — catch
   * internally and resolve `{ok:false, message}`.
   *
   * Resolving `{ok:true}` typically triggers a server restart (so token
   * discovery re-runs); that lifecycle decision belongs to the handler/
   * chat-server, NOT this package. Sequencing is safe: the server sends the
   * status frame from the resolved value, so schedule any restart with a small
   * delay after resolving. Pass `null`/absent to disable (frame ignored).
   */
  readonly registerOpToken?:
    | ((input: {
        readonly label: string
        readonly token: string
      }) => Promise<{ readonly ok: boolean; readonly message: string }>)
    | null
  /**
   * Optional bridge for the Moon agent-summoned secure-secret-entry flow. When
   * provided, the server registers each subscribing client's send-handle (so
   * the `request_secret` tool can reach it), routes inbound `secret-result`
   * frames to `acceptResult`, and signals `notifyTurnComplete` on each
   * `turn-complete` (so the bridge can fire its deferred activation). The
   * secret VALUE never passes through this package's logging — `secret-result`
   * is handed straight to the bridge. Pass `null`/absent to disable.
   */
  readonly secretBridge?: SecretRequestBridge | null
  /**
   * Optional summon-by-name bridge (widget-system.md). When provided, an
   * inbound `widget-directory` frame announces this connection as the
   * widget host; the agent's open_widget tool sends `widget-open` frames
   * back through it. Pass `null`/absent to disable (frames ignored).
   */
  readonly widgetSummoner?: import("./widget-summon-bridge.js").WidgetSummonBridge | null
  /**
   * Optional live subagent-tree bridge (S4 "Agents" panel). When provided
   * alongside `widgetSummoner`, the server folds each thread's
   * `parentToolUseId`-tagged tool frames into a tree, BROADCASTS `subagent-tree`
   * frames to every connection (the read-only Agents panel reads them without
   * subscribing the thread), summons the Agents panel on the first delegation,
   * and answers `subagent-tree-request`. Pass `null`/absent to disable.
   */
  readonly subagentTree?: import("./subagent-tree-bridge.js").SubagentTreeBridge | null
  /**
   * Optional bridge for job-summoned operator input (widget-system.md
   * Phase 5). When provided, the server registers EVERY connection's
   * send-handle with the bridge (broadcast model — a job has no owning
   * thread, so any connected surface may answer) and routes inbound
   * `job-input-result` frames to `acceptResult` with that connection's
   * send-handle as the reply target. The answer value is operator input,
   * not a secret, but it is still never logged by this package — the frame
   * is handed straight to the bridge. Pass `null`/absent to disable.
   */
  readonly jobInputBridge?: import("./job-input-bridge.js").JobInputBridge | null
  /**
   * Optional MCP Apps host (widget-system.md Phase 7, SEP-1865 v1). When
   * provided, the server advertises `capabilities.mcpApps` and routes the two
   * inbound relay frames through it, replying on the SAME connection:
   *   - `mcp-resource-read` → handleResourceRead → `mcp-resource-result`
   *   - `mcp-tool-call`     → handleToolCall     → `mcp-tool-result`
   * Pure request/response (requestId-correlated) — no per-connection
   * registration. The host contract: NEVER rejects; every failure is an
   * `ok:false` reply frame. Tool results are app data and are never logged
   * by this package. Pass `null`/absent to disable (frames ignored).
   */
  readonly mcpAppHost?: import("./mcp-app-host.js").McpAppHost | null
  /**
   * Optional model-routing settings service (PR 1). When provided, the server:
   *   - advertises `capabilities.modelRouting: true`
   *   - sends `model-routing-list` after `hello` with current settings
   *   - routes inbound `model-routing-save`, validates via the store's
   *     validateAndPrepare, persists on success, acks with `model-routing-status`,
   *     and re-broadcasts a fresh `model-routing-list` to all clients.
   *
   * Credential values NEVER cross the wire — only opaque refs. The same
   * scheduleRestart hook is called on save (activation requires restart so
   * the resolver feeds the broker). Structural type — mirrors vaultService.
   * Pass `null`/absent to disable (frames ignored).
   */
  readonly modelRoutingService?: {
    readonly list: () => import("./protocol.js").ModelRoutingListFrame
    readonly save: (input: {
      readonly providers: ReadonlyArray<import("./protocol.js").ProviderSettingsItem>
      readonly roleBindings: ReadonlyArray<import("./protocol.js").RoleBindingItem>
      /** Absent = keep the stored memory reranker choice. */
      readonly memoryReranker?: import("./protocol.js").MemoryRerankerSettingsItem
      /** Absent = keep the stored classifier engine choice. */
      readonly classifierEngine?: import("./protocol.js").ClassifierEngineSettingsItem
    }) => { readonly ok: boolean; readonly message: string }
    /** Called after a successful save so activation (restart) is scheduled. */
    readonly scheduleRestart?: () => void
    /**
     * Out-of-band list changes (e.g. the laya sidecar probe flipping
     * up/down) — the implementation registers `notify`, then the server
     * broadcasts a fresh `model-routing-list` on each call. Absent on
     * older/mocked services.
     */
    readonly changes?: (notify: () => void) => void
  } | null
}

export interface UIWebSocketServerHandle {
  /** Resolved listening port (useful when port: 0). */
  readonly port: number
  /** Bound host. */
  readonly host: string
}

/**
 * Defence-in-depth for the skill catalog: pick EXACTLY the wire fields.
 * The chat-server adapter already strips `body`, but the config slot's
 * structural type cannot prevent a future caller wiring the raw core
 * registry (extra fields are structurally assignable) — so this package
 * re-projects every entry before serialization. A skill body can only
 * reach a client if BOTH layers regress.
 */
const toWireSkill = (
  s: import("./protocol.js").SkillCatalogItem,
): import("./protocol.js").SkillCatalogItem => ({
  id: s.id,
  name: s.name,
  description: s.description,
  whenToUse: s.whenToUse,
  category: s.category,
  tags: s.tags,
  source: s.source,
  enabled: s.enabled,
})

/**
 * Short, non-sensitive failure text for status acks. Prefers the typed
 * failure's `.message`; defects collapse to a generic line (a stack trace
 * is not a UI message, and must never leak internals to clients).
 */
const failureMessage = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.findErrorOption(cause)
  if (Option.isSome(failure)) {
    const f = failure.value
    if (typeof f === "object" && f !== null && "message" in f) {
      const m = (f as { message?: unknown }).message
      if (typeof m === "string" && m.length > 0) return m
    }
    if (typeof f === "string") return f
  }
  return "request failed"
}

const send = (ws: WebSocket, frame: ServerFrame): void => {
  if (ws.readyState !== ws.OPEN) return
  try {
    ws.send(JSON.stringify(frame))
  } catch {
    // Best-effort send — connection will close via the error/close handler.
  }
}

/**
 * Validate inbound user-message attachments. The wire types narrow `mediaType`
 * to a literal union, but a malicious client can send arbitrary strings — TS
 * types don't run at runtime. Reject anything that isn't an allow-listed
 * image type, oversized payload, or non-string data. Returns a human-readable
 * error message on failure, or null on success.
 *
 * Limits live in @luna/core attachment-limits.ts — the single source of truth
 * shared with every other inbound surface (e.g. the Telegram channel adapter).
 */
const validateAttachments = (
  atts: ReadonlyArray<{ readonly mediaType?: unknown; readonly data?: unknown }> | undefined,
): string | null => {
  // Malformed-frame guard: attachments is attacker-controlled JSON — a
  // non-array (number, plain object) has an undefined .length, so the loop
  // below never runs and the value reaches buildUserMessage's `for...of`,
  // which throws "not iterable" and kills the handler fiber with no reply.
  if (atts !== undefined && !Array.isArray(atts)) {
    return "attachments must be an array"
  }
  if (!atts || atts.length === 0) return null
  if (atts.length > MAX_ATTACHMENTS_PER_TURN) {
    return `too many attachments: ${atts.length} (max ${MAX_ATTACHMENTS_PER_TURN})`
  }
  let totalBytes = 0
  for (let i = 0; i < atts.length; i++) {
    const a = atts[i]!
    // A null/non-object entry dereferences below and throws a TypeError
    // defect that kills the handler fiber with no reply (client hangs).
    if (a === null || typeof a !== "object") {
      return `attachment[${i}]: must be an object`
    }
    if (typeof a.mediaType !== "string" || !ALLOWED_ATTACH_MEDIA_TYPES.has(a.mediaType)) {
      return `attachment[${i}]: unsupported mediaType: ${String(a.mediaType)}`
    }
    if (typeof a.data !== "string" || a.data.length === 0) {
      return `attachment[${i}]: missing or invalid data`
    }
    // base64 decoded size ≈ length * 3/4. Use a fast bound check rather
    // than actually decoding (avoids allocating the buffer just to size it).
    const approxBytes = Math.floor(a.data.length * 3 / 4)
    const cap = a.mediaType === "application/pdf" ? MAX_PDF_RAW_BYTES : MAX_IMAGE_RAW_BYTES
    if (approxBytes > cap) {
      return `attachment[${i}]: too large (${approxBytes} bytes; max ${cap})`
    }
    totalBytes += approxBytes
  }
  if (totalBytes > MAX_TURN_RAW_BYTES) {
    return `attachments total too large (${totalBytes} bytes; max ${MAX_TURN_RAW_BYTES})`
  }
  return null
}

/**
 * Validate inbound user-message client identity. The wire type narrows
 * `client` to ClientInfo, but a malicious client can send arbitrary JSON —
 * TS types don't run at runtime. applyClientMarker does `client.name.replace`
 * with no typeof check, so a non-object client, or a non-string name /
 * version / platform, throws a TypeError defect inside chat.send (typed
 * `never`), killing the handler fiber with no reply. Returns a
 * human-readable error message on failure, or null on success.
 */
const validateClient = (client: unknown): string | null => {
  if (client === undefined) return null
  if (client === null || typeof client !== "object" || Array.isArray(client)) {
    return "client must be an object with a string name"
  }
  const c = client as {
    readonly name?: unknown
    readonly version?: unknown
    readonly platform?: unknown
  }
  if (typeof c.name !== "string") {
    return "client.name must be a string"
  }
  if (c.version !== undefined && typeof c.version !== "string") {
    return "client.version must be a string"
  }
  if (c.platform !== undefined && typeof c.platform !== "string") {
    return "client.platform must be a string"
  }
  return null
}

/**
 * Start a UIWebSocketServer. Returns a handle inside a Scope.
 *
 * The server forks all per-connection forwarders into THIS server's scope,
 * so closing the scope closes every connection deterministically.
 */
export const startUIWebSocketServer = (
  config: UIWebSocketServerConfig,
): Effect.Effect<UIWebSocketServerHandle, Error, Scope.Scope | UIService> =>
  Effect.gen(function* () {
    if (!config.token || config.token.length < 16) {
      return yield* Effect.fail(
        new Error(
          "ui-ws: refusing to start — token must be set and ≥ 16 chars",
        ),
      )
    }

    const ui = yield* UIService
    const host = config.host ?? "127.0.0.1"
    const port = config.port ?? 4753
    const path = config.path ?? "/ui"
    const cap = config.perConnectionCapacity ?? 256
    const pingMs = config.pingIntervalMs ?? 30_000
    const kindsList: ReadonlyArray<string> = config.advertisedKinds ?? []
    const chat = config.chatService ?? null
    const localShellBridge = config.localShellBridge ?? null
    const survey = config.survey ?? null
    const setupPty = config.setupPty ?? null
    const registerOpToken = config.registerOpToken ?? null
    const widgetSummoner = config.widgetSummoner ?? null
    const subagentTree = config.subagentTree ?? null
    const secretBridge = config.secretBridge ?? null
    const jobInputBridge = config.jobInputBridge ?? null
    const mcpAppHost = config.mcpAppHost ?? null
    const skillRegistry = config.skillRegistry ?? null
    const agentRoster = config.agentRoster ?? null
    const accountBroker = config.accountBroker ?? null
    const accountManageService = config.accountManageService ?? null
    const capabilityRegistry = config.capabilityRegistry ?? null
    const threadArchiveNotifier = config.threadArchiveNotifier ?? null
    const connectorService = config.connectorService ?? null
    const artifactStore = config.artifactStore ?? null
    const workflowGallery = config.workflowGallery ?? null
    const suggestedActions = config.suggestedActions ?? null
    const threadForks = config.threadForks ?? null
    const vaultService = config.vaultService ?? null
    const modelRoutingService = config.modelRoutingService ?? null
    const feedbackSink = config.feedbackSink ?? null
    const buildSha = config.buildSha
    const serverVersion = config.serverVersion
    const availableModels = config.availableModels
    const getSchedulerHealth = config.getSchedulerHealth
    const strictSchedulerReady = config.strictSchedulerReady === true
    // One server-owned Module shares Git work across every connection/thread.
    // Its Interface hides async process execution, freshness, single-flight,
    // and graceful degradation from the WebSocket routing Implementation.
    const smartBarContext = createSmartBarContextModule()

    // Constant-time string compare for the auth check. The token is short
    // (≥16 chars) and the listener is 127.0.0.1-bound, so timing-attack
    // exposure is small — but free to add and avoids the early-exit `===`
    // pattern in case of future remote-binding mistakes.
    const tokenEq = (a: string, b: string): boolean => {
      if (a.length !== b.length) return false
      let diff = 0
      for (let i = 0; i < a.length; i++) {
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
      }
      return diff === 0
    }

    const journalSink = config.journalSink ?? null
    const journalToken = resolveJournalToken(config.journalToken)
    const journalRateLimiter = new JournalRateLimiter()
    const journalInFlight = new JournalInFlight()

    const httpServer = http.createServer((req, res) => {
      // Match on the pathname only — req.url includes the query string, so an
      // exact `=== "/healthz"` would miss `/healthz?x`.
      const reqPath = (req.url ?? "/").split("?")[0]
      if (reqPath === "/healthz") {
        res.writeHead(200, { "content-type": "text/plain" })
        res.end("ok")
        return
      }
      if (reqPath === "/readyz") {
        // Deeper-than-liveness readiness (#28): distinguishes a NORMAL chat server
        // from a SETUP-mode server (which also answers /healthz 200). The mode is
        // derived from the boot config — chat-server starts setup-mode with
        // `setupPty` set + `chatService: null`, and normal-mode with `chatService`
        // set. credentialOk tracks normal mode (only reached past the boot-time
        // credential gate). Additive: /healthz keeps returning "ok" for liveness
        // consumers; this endpoint is what luna-update-server's gate inspects.
        const mode = setupPty != null ? "setup" : "normal"
        let scheduler: ReturnType<NonNullable<typeof getSchedulerHealth>> | undefined
        if (getSchedulerHealth) {
          try {
            const snap = getSchedulerHealth()
            if (snap != null) scheduler = snap
          } catch {
            // Health probe must never take down /readyz — omit field on throw.
          }
        }
        // Report-only by default: top-level status stays "ok" so deploy gates
        // and chat readiness are not flapped by a degraded scheduler. Opt-in
        // strictSchedulerReady flips top-level status to "degraded" (HTTP 200).
        const topStatus =
          strictSchedulerReady && scheduler?.status === "degraded"
            ? "degraded"
            : "ok"
        res.writeHead(200, { "content-type": "application/json" })
        // `buildSha` / `serverVersion` / `scheduler` are additive: included only
        // when the caller threaded them in. Absent → field omitted.
        res.end(
          JSON.stringify({
            status: topStatus,
            mode,
            credentialOk: mode === "normal",
            ...(buildSha !== undefined ? { buildSha } : {}),
            ...(serverVersion !== undefined ? { serverVersion } : {}),
            ...(scheduler !== undefined ? { scheduler } : {}),
          }),
        )
        return
      }
      if (reqPath === path) {
        // GET on the WS path without upgrade headers → 426.
        res.writeHead(426, { "content-type": "text/plain" })
        res.end("upgrade required")
        return
      }
      if (reqPath === JOURNAL_PATH) {
        void handleJournalRequest(req, res, {
          token: journalToken,
          sink: journalSink,
          tokenEq,
          rateLimiter: journalRateLimiter,
          inFlight: journalInFlight,
          ...(config.journalDeadlineMs !== undefined ? { deadlineMs: config.journalDeadlineMs } : {}),
        }).catch(() => {
          if (!res.headersSent) res.writeHead(500)
          res.end()
        })
        return
      }
      res.writeHead(404)
      res.end()
    })

    // Cap inbound message size. Base-limit was 64KB for text-only frames.
    // Images downscale client-side, but PDFs ride through whole — a turn can
    // carry up to ~20MB decoded (≈27MB base64) plus JSON, so we raise to 32MB
    // (matching the Anthropic 32MB request ceiling; validateAttachments is the
    // real gate). Still below the ws default (100MB). Oversize frames close
    // with 1009; the UI validates pre-flight so hitting this is exceptional.
    const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 })

    // Auth + upgrade gate.
    // Browsers can't set custom headers on WebSocket upgrades, so we accept
    // EITHER `Authorization: Bearer <token>` (Node clients) OR a `?token=`
    // query-string parameter (browser clients). Same token, both forms.
    //
    // Audit hardening: log failed auth attempts (source IP + no token material)
    // so ops can detect brute-force or misconfigured clients. Also emit a
    // one-time-per-source console.log on the FIRST successful connect from each
    // unique IP (de-duplication avoids log spam from long-lived Moon reconnects).
    const _firstConnectSeen = new Set<string>()

    httpServer.on("upgrade", (req, socket, head) => {
      const rawUrl = req.url ?? ""
      // Strip query string for path match.
      const qIdx = rawUrl.indexOf("?")
      const pathOnly = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
      if (pathOnly !== path) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n")
        socket.destroy()
        return
      }
      // Try header first (Node clients).
      const auth = req.headers["authorization"]
      let ok = typeof auth === "string" && auth.startsWith("Bearer ") &&
        tokenEq(auth.slice(7), config.token)
      if (!ok) {
        // Fall back to query-string token (browser clients).
        try {
          const u = new URL(rawUrl, "http://placeholder")
          const qToken = u.searchParams.get("token")
          if (qToken !== null && tokenEq(qToken, config.token)) {
            ok = true
          }
        } catch {
          // ignore — invalid URL → fail closed
        }
      }
      if (!ok) {
        // Audit finding: log failed auth — IP only, no token material.
        const srcIp = (socket as { remoteAddress?: string }).remoteAddress ?? "unknown"
        console.warn(`[ui-ws] auth failed — 401 sent to ${srcIp}`)
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n")
        socket.destroy()
        return
      }
      // First-successful-connect notice per source IP (one-time, de-duped).
      const connIp = (socket as { remoteAddress?: string }).remoteAddress ?? "unknown"
      if (!_firstConnectSeen.has(connIp)) {
        _firstConnectSeen.add(connIp)
        console.log(`[ui-ws] first connect from ${connIp}`)
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req)
      })
    })

    // Track active sockets so we can close them on shutdown.
    const activeFibers = yield* Ref.make<ReadonlyArray<Fiber.Fiber<unknown, unknown>>>([])
    const activeSockets = yield* Ref.make<ReadonlyArray<WebSocket>>([])

    // Capture the surrounding runtime — connection handlers run via this
    // runtime so they share the UIService PubSub etc.
    const runtime = yield* Effect.context<UIService>()

    // PRD Part B: out-of-band catalog changes (user-skills hot-load) →
    // broadcast a fresh skill-catalog to every connected client. The toggle
    // path broadcasts inline; this hook covers changes no client initiated.
    if (skillRegistry !== null && skillRegistry.changes !== undefined) {
      const reg = skillRegistry
      const registerChanges = skillRegistry.changes
      registerChanges(() => {
        Effect.runForkWith(runtime)(
          Effect.gen(function* () {
            const skills = yield* reg.catalog()
            const wire = skills.map(toWireSkill)
            const sockets = yield* Ref.get(activeSockets)
            for (const sock of sockets) {
              send(sock, { type: "skill-catalog", skills: wire })
            }
          }).pipe(Effect.catchCause(() => Effect.void)),
        )
      })
    }

    // 14-day auto-archive (server-side policy, no client request) → broadcast a
    // `thread-archived` frame for each auto-archived id to every connected
    // client. The client's thread-archived handler clears + re-lists if the
    // archived thread was the one on screen, so an actively-viewed thread
    // recovers gracefully instead of silently going stale. Mirrors the
    // skill-catalog/artifact changes hooks above.
    if (
      threadArchiveNotifier !== null &&
      threadArchiveNotifier.changes !== undefined
    ) {
      const registerArchiveChanges = threadArchiveNotifier.changes
      registerArchiveChanges((threadIds) => {
        Effect.runForkWith(runtime)(
          Effect.gen(function* () {
            const sockets = yield* Ref.get(activeSockets)
            for (const sock of sockets) {
              for (const threadId of threadIds) {
                send(sock, { type: "thread-archived", threadId })
              }
            }
          }).pipe(Effect.catchCause(() => Effect.void)),
        )
      })
    }

    // PRD Part C/W1: out-of-band artifact changes (an agent edits a pinned
    // artifact — W4) → broadcast a fresh artifact-list to every client. The
    // pin/unpin paths broadcast inline; this hook covers agent-side edits.
    if (artifactStore !== null && artifactStore.changes !== undefined) {
      const store = artifactStore
      const registerArtifactChanges = artifactStore.changes
      registerArtifactChanges(() => {
        Effect.runForkWith(runtime)(
          Effect.gen(function* () {
            const artifacts = yield* store.list()
            const sockets = yield* Ref.get(activeSockets)
            for (const sock of sockets) {
              send(sock, { type: "artifact-list", artifacts })
            }
          }).pipe(Effect.catchCause(() => Effect.void)),
        )
      })
    }

    // Luna Vault V3: out-of-band registry changes (the 1Password sync poll
    // loop adopting/refreshing/removing rows) → broadcast a fresh vault-list
    // to every client. The mutation paths broadcast inline; this hook covers
    // changes no client initiated. Wire-safe by construction — `list()` is
    // the same metadata/pointer projection the inline path uses.
    if (vaultService !== null && vaultService.changes !== undefined) {
      const vsvc = vaultService
      const registerVaultChanges = vaultService.changes
      registerVaultChanges(() => {
        Effect.runForkWith(runtime)(
          Effect.gen(function* () {
            const items = yield* Effect.promise(() => vsvc.list())
            const sync = yield* Effect.promise(() => vsvc.syncState())
            const storage = vsvc.storage?.() ?? null
            const sockets = yield* Ref.get(activeSockets)
            for (const sock of sockets) {
              send(sock, {
                type: "vault-list",
                items,
                ...(sync !== null ? { sync } : {}),
                ...(storage !== null ? { storage } : {}),
              })
            }
          }).pipe(Effect.catchCause(() => Effect.void)),
        )
      })
    }

    // Laya sidecar probe flips (chat-server's /health poll) → broadcast a
    // fresh model-routing-list so the Models panel's install indicator
    // updates live without a reconnect or save. Same changes-hook pattern
    // as the skill-catalog / vault-list broadcasts above; `list()` is the
    // same wire-safe projection the hello and post-save paths send.
    if (
      modelRoutingService !== null &&
      modelRoutingService !== undefined &&
      modelRoutingService.changes !== undefined
    ) {
      const mrSvc = modelRoutingService
      const registerMrChanges = modelRoutingService.changes
      registerMrChanges(() => {
        Effect.runForkWith(runtime)(
          Effect.gen(function* () {
            const frame = mrSvc.list()
            const sockets = yield* Ref.get(activeSockets)
            for (const sock of sockets) {
              send(sock, frame)
            }
          }).pipe(Effect.catchCause(() => Effect.void)),
        )
      })
    }

    // #124: background-delivery notifications → broadcast a "Luna finished X"
    // toast to EVERY connected client. Unlike the per-thread chat frames
    // (which reach only that thread's subscribers via subscribe), this rides
    // ChatService.deliveries so the result surfaces even when its thread is not
    // the one on screen. The result message itself still lands in the thread
    // via the normal assistant-done path (carrying ChatMessage.delivery).
    // Forked into the SERVER SCOPE (not detached) so the consumer is
    // interrupted deterministically on server teardown — mirroring the
    // connector-refresh loop's `Effect.forkScoped`. (The nearby `.changes`
    // hooks use Effect.runForkWith because they run inside synchronous notify
    // callbacks; this one is a long-lived runForEach in the gen body.)
    if (chat !== null) {
      yield* Effect.forkScoped(
        chat.deliveries.pipe(
          Stream.runForEach((n: DeliveryNotification) =>
            Effect.gen(function* () {
              const sockets = yield* Ref.get(activeSockets)
              for (const sock of sockets) {
                send(sock, {
                  type: "result-delivered",
                  threadId: n.threadId,
                  source: n.source,
                  label: n.label,
                  preview: n.preview,
                  ts: n.ts,
                })
              }
            }),
          ),
          Effect.catchCause(() => Effect.void),
        ),
      )
    }

    // #221: live fork-proposal updates → every connected client. Clients
    // filter by the thread they have open. Seed never crosses the wire.
    if (threadForks !== null) {
      yield* Effect.forkScoped(
        threadForks.changes.pipe(
          Stream.runForEach((proposal) =>
            Effect.gen(function* () {
              const sockets = yield* Ref.get(activeSockets)
              for (const sock of sockets) {
                send(sock, {
                  type: "fork-proposal-update",
                  threadId: proposal.parentThreadId,
                  proposal,
                })
              }
            }),
          ),
          Effect.catchCause(() => Effect.void),
        ),
      )
    }

    // The connection-handler effect: it OWNS its own scope (so we can use
    // addFinalizer for queue cleanup) but lives until the ws closes —
    // which we signal via a Deferred resolved from the ws "close" handler.
    const handleConnection = (
      ws: WebSocket,
    ): Effect.Effect<void, never, UIService | Scope.Scope> =>
      Effect.gen(function* () {
        const closed = yield* Deferred.make<void>()
        // Capture the connection scope so chat-router fibers can be
        // forked into it (NOT the per-message handler's transient
        // scope). When the connection closes, the connection scope
        // closes, and every chat forwarder fiber is interrupted with it.
        const connectionScope = yield* Effect.scope

        // Track for shutdown.
        yield* Ref.update(activeSockets, (xs) => [...xs, ws])
        yield* Effect.addFinalizer(() =>
          Ref.update(activeSockets, (xs) => xs.filter((x) => x !== ws)),
        )

        // ORDER IS PROTOCOL-CRITICAL: subscribe BEFORE sending hello. The
        // eager, queue-backed subscribe means hello-receipt guarantees the
        // client's event queue exists, so an event emitted after a client
        // sees hello can never be dropped. Tests (and any well-behaved
        // client) use hello as the "safe to emit" barrier; reordering these
        // two steps reintroduces a silent connect-time event-loss race.
        const stream = yield* ui.subscribe

        send(ws, {
          type: "hello",
          protocolVersion: UI_WS_PROTOCOL_VERSION,
          kinds: kindsList,
          // Additive build identity (no protocol bump). Conditional-spread so
          // an absent buildSha leaves the field off entirely — older clients
          // ignore it; newer clients against an old server simply see nothing.
          ...(buildSha !== undefined ? { buildSha } : {}),
          // Additive server semver (no protocol bump). Same pattern as buildSha:
          // threaded in from chat-server.ts; absent on older/setup-mode servers.
          ...(serverVersion !== undefined ? { serverVersion } : {}),
          // Additive model list (no protocol bump). When provided, the client
          // uses this list for its model-switcher dropdown instead of its own
          // hardcoded default. Absent on older/setup-mode servers — clients
          // fall back gracefully (see HelloFrame.availableModels in protocol.ts).
          ...(availableModels !== undefined ? { availableModels } : {}),
          // Additive server descriptor (no protocol bump). Built fresh per connection
          // so issuedAt and generation are always current. Mirrors the serverVersion
          // additive pattern — conditional-spread so it's omitted on older/setup paths
          // that don't provide the inputs. Older clients ignore it entirely.
          ...((() => {
            // NOTE: `isLoopback` and `timerAllowed` are intentionally NOT passed here.
            // The `administer` capability therefore remains conservatively denied for all
            // connections — which is the correct and safe default. Raw socket-loopback
            // cannot be used as the operator-identity signal: this server runs inside an
            // incus container, so all external connections arrive via the incusd :4753 proxy
            // and would appear loopback to the process, wrongly granting administer.
            // Wire these fields only as part of Phase-2 C9 (trust/token authz work).
            const descriptor = projectLunaDescriptor({
              ...(config.serverName !== undefined ? { serverName: config.serverName } : {}),
              ...(serverVersion !== undefined || buildSha !== undefined ? { version: serverVersion ?? buildSha } : {}),
              port,
              credentialOk: setupPty == null,
              setupMode: setupPty != null,
              caps: {
                chat: chat !== null,
                localShell: localShellBridge !== null,
                skills: skillRegistry !== null,
                connectors: connectorService !== null,
                artifacts: artifactStore !== null,
                workflows: workflowGallery !== null,
                suggestedActions: suggestedActions !== null,
                threadForks: threadForks !== null,
                vault: vaultService !== null,
                mcpApps: mcpAppHost !== null,
                effortSelection: chat !== null,
                subagents: chat !== null,
                modelRouting: modelRoutingService !== null,
              },
            })
            return { descriptor }
          })()),
          // Capabilities reflect what was bound at startup. When a
          // ChatService is passed in `config.chatService`, the inbound
          // router below handles subscribe/send/interrupt and translates
          // ChatFrame → ServerFrame. Without it, the server is obs-only.
          capabilities: {
            chat: chat !== null,
            streamingDeltas: chat !== null,
            localShell: localShellBridge !== null,
            // setup-mode = started without a chat service
            setup: chat === null,
            // Emits `turn-complete` on the SDK `result` whenever chat is bound.
            // Lets grouping clients (the moon timeline) detect this server can
            // signal end-of-agentic-turn and enable the grouped/settling view.
            turnComplete: chat !== null,
            // PRD Part B: skill catalog + toggle routing available. Clients
            // gate the Skills settings tab on this flag (absent on older
            // servers → tab hidden, no errors).
            skills: skillRegistry !== null,
            // PRD Part A: connector catalog + the client-brokered OAuth
            // handshake available. Same additive gating as skills.
            connectors: connectorService !== null,
            // Agent sidebar S1: mentionable-agent roster bound — an
            // `agent-list` frame follows hello. Same additive gating.
            agents: agentRoster !== null,
            // PRD Part C/W1: pinned-artifact persistence + pin/unpin routing.
            // Clients gate the panel's "Pinned" section on this flag.
            artifacts: artifactStore !== null,
            // PRD Part C/W3: read-only workflow gallery over the jobs store.
            workflows: workflowGallery !== null,
            suggestedActions: suggestedActions !== null,
            // Conversation forking (#221): fork markers + click-to-enter.
            threadForks: threadForks !== null,
            // Luna Vault (V1): credential registry + put/delete/sync routing.
            // Clients hide the Vault section when absent/false.
            vault: vaultService !== null,
            // MCP Apps host relay (widget-system.md Phase 7): ui:// resource
            // reads + same-app tool calls route through the bound McpAppHost.
            mcpApps: mcpAppHost !== null,
            // Model+effort switcher: server accepts set-thread-config and has
            // pre-computed the effort-validity matrix in availableModels.efforts.
            // Clients hide effort controls when absent/false.
            effortSelection: chat !== null,
            // Subagents: chat threads can spawn SDK Task subagents; tool
            // frames carry the additive parentToolUseId linkage (this is the
            // cap's documented meaning, independent of the live Agents panel).
            // In this server chat is always co-wired with the subagentTree
            // bridge, so the Agents panel's broadcasts are always available when
            // this cap is true; a hypothetical chat-without-bridge embedding is
            // not a code path here.
            subagents: chat !== null,
            // Model-routing settings (PR 1): operator-configured provider/model
            // preferences. Clients gate the Models settings tab on this flag.
            modelRouting: modelRoutingService !== null,
            // Account manage (Moon Settings Accounts): SQL write + restart.
            // Clients gate the Accounts settings tab on this flag.
            accountManage: accountManageService !== null,
            // Capability layer: backend-advertised commands available — the
            // server sends a capability-catalog after hello and routes
            // capability-execute. Clients fall back to built-in commands when
            // absent/false.
            commands: capabilityRegistry !== null,
            // Point-at-the-UI feedback: a feedbackSink is bound — the server
            // accepts `feedback-submit` and replies `feedback-ack`. Clients
            // hide the feedback button when absent/false so no frame is sent.
            feedback: feedbackSink !== null,
          },
        })

        // Send account-list immediately after hello so the client can
        // populate the account-switcher dropdown on connect. Fire-and-
        // forget via runFork — connection setup must not block on OP
        // resolution.
        if (accountBroker) {
          const broker = accountBroker
          Effect.runFork(
            Effect.flatMap(broker.list("anthropic"), (accounts) =>
              Effect.sync(() => {
                send(ws, { type: "account-list", accounts })
              }),
            ),
          )
        }

        // Agent sidebar S1: send agent-list immediately after hello so the
        // mention menu and the grouped sidebar can populate on connect.
        // Same fire-and-forget pattern as account-list; a roster failure
        // must not block connection setup. The handle is wire-safe by
        // contract (metadata only — see UIWebSocketServerConfig.agentRoster).
        if (agentRoster !== null) {
          const roster = agentRoster
          Effect.runFork(
            Effect.flatMap(roster.list(), (agents) =>
              Effect.sync(() => {
                // LAST-LINE WIRE-SAFETY (codex review finding 1): the handle
                // is structurally typed, so a caller passing full agent
                // definitions would still typecheck and send() would
                // serialize prompts/tool lists to every client. Rebuild
                // field-by-field HERE, immediately before serialization, so
                // no upstream refactor can widen the frame.
                send(ws, {
                  type: "agent-list",
                  agents: agents.map((a) => ({
                    name: a.name,
                    description: a.description,
                  })),
                })
              }),
            ),
          )
        }

        // Send skill-catalog immediately after hello so the Skills settings
        // tab can render on connect. Same fire-and-forget pattern as
        // account-list; a catalog failure must not block connection setup.
        if (skillRegistry !== null) {
          const reg = skillRegistry
          Effect.runFork(
            Effect.flatMap(reg.catalog(), (skills) =>
              Effect.sync(() => {
                send(ws, { type: "skill-catalog", skills: skills.map(toWireSkill) })
              }),
            ),
          )
        }

        // Send capability-catalog immediately after hello so the client can
        // render backend-advertised commands on connect. Pushed to the NEW
        // socket only — same fire-and-forget pattern as skill-catalog; a
        // catalog failure must not block connection setup.
        if (capabilityRegistry !== null) {
          const capReg = capabilityRegistry
          Effect.runFork(
            Effect.flatMap(capReg.catalog(), (catalog) =>
              Effect.sync(() => {
                send(ws, { type: "capability-catalog", catalog })
              }),
            ).pipe(
              // A swallowed defect here leaves the client believing the server supports
              // commands (hello said so) while no catalog ever arrives. Log it like the
              // per-message handler backstop instead of failing silently.
              Effect.tapCause((c) =>
                Effect.sync(() => console.error("[ui-ws] capability-catalog send defect:", Cause.pretty(c))),
              ),
            ),
          )
        }

        // Connector catalog + current instances, same pattern (PRD A §18).
        if (connectorService !== null) {
          const svc = connectorService
          Effect.runFork(
            Effect.gen(function* () {
              const connectors = yield* svc.catalog()
              const instances = yield* svc.list()
              send(ws, { type: "connector-catalog", connectors })
              send(ws, { type: "connector-list", instances })
            }).pipe(Effect.catchCause(() => Effect.void)),
          )
        }

        // Pinned artifacts, same fire-and-forget pattern (PRD C/W1 §18) — the
        // artifact panel's "Pinned" section renders from this on connect.
        if (artifactStore !== null) {
          const store = artifactStore
          Effect.runFork(
            Effect.flatMap(store.list(), (artifacts) =>
              Effect.sync(() => {
                send(ws, { type: "artifact-list", artifacts })
              }),
            ).pipe(Effect.catchCause(() => Effect.void)),
          )
        }

        // Workflow gallery, same fire-and-forget pattern (PRD C/W3) — the
        // "Workflows" view renders from this on connect.
        if (workflowGallery !== null) {
          const gallery = workflowGallery
          Effect.runFork(
            Effect.flatMap(gallery.list(), (workflows) =>
              Effect.sync(() => {
                send(ws, { type: "workflow-list", workflows })
              }),
            ).pipe(Effect.catchCause(() => Effect.void)),
          )
        }

        // Model-routing settings, same fire-and-forget pattern (PR 1) — the
        // Models settings tab renders from this on connect. Contains metadata +
        // opaque refs only; no credential values cross the wire.
        if (modelRoutingService !== null) {
          const mrSvc = modelRoutingService
          Effect.runFork(
            Effect.sync(() => {
              const listFrame = mrSvc.list()
              send(ws, listFrame)
            }).pipe(Effect.catchCause(() => Effect.void)),
          )
        }

        // Vault registry, same fire-and-forget pattern (Luna Vault V1) — the
        // Vault settings section renders from this on connect. Contains
        // metadata + opaque pointers only; no credential values cross the wire.
        if (vaultService !== null) {
          const vsvc = vaultService
          Effect.runFork(
            Effect.promise(async () => {
              const items = await vsvc.list()
              const sync = await vsvc.syncState()
              const storage = vsvc.storage?.() ?? null
              send(ws, {
                type: "vault-list",
                items,
                ...(sync !== null ? { sync } : {}),
                ...(storage !== null ? { storage } : {}),
              })
            }).pipe(Effect.catchCause(() => Effect.void)),
          )
        }

        // Phase 3 D3 (D-LOCK-1) + long-lived-client survey poller.
        //
        // At connect time, push a survey check-in if one is due (the original
        // Phase 3 D3 behavior). THEN keep checking every
        // `surveyPollIntervalMs` (default 60s) for the lifetime of this
        // connection, so a survey that becomes due MID-SESSION still reaches
        // the operator without a reconnect.
        //
        // Why this matters: the TUI works fine without a poller because every
        // `luna chat` invocation creates a fresh connection (the connect-time
        // check fires every time). The Moon desktop client, by contrast,
        // stays connected for hours/days — without the poller, anything the
        // nightly dream-cron proposes is invisible until the operator
        // restarts Moon. See the dream/survey feedback-loop notes in the
        // luna workspace's processes.
        //
        // Dedup: `lastSentIssuedAt` is per-connection state. We only push
        // when `pending.issuedAt` differs from the last value we sent — so
        // the operator does not see the same panel rebuild on every tick
        // while they're still answering the current one. The client treats
        // the panel as idempotent on issuedAt anyway (PR #36's
        // SurveyEngine.show replaces the active panel only if the new
        // issuedAt differs).
        //
        // Scope: both fibers are forked into the connection scope via
        // Effect.forkChild, so closing the connection interrupts them. No
        // detached `Effect.runFork` here — that would let the poller
        // outlive its ws.
        //
        // Errors: pendingSurvey failures (alignment-store IO, etc.) collapse
        // to Effect.void via catchCause. A transient backend hiccup must
        // never tear down the connection or stop future ticks.
        if (survey !== null) {
          const s = survey
          let lastSentIssuedAt = 0

          const checkAndPush = Effect.gen(function* () {
            const pending = yield* s.pendingSurvey(Date.now())
            if (pending !== null && pending.issuedAt !== lastSentIssuedAt) {
              send(ws, {
                type: "survey-request",
                surveyId: `survey-${pending.issuedAt}`,
                issuedAt: pending.issuedAt,
                items: pending.items,
              })
              lastSentIssuedAt = pending.issuedAt
            }
          }).pipe(Effect.catchCause(() => Effect.void))

          // 1. Immediate connect-time check (preserves Phase 3 D3 latency).
          yield* Effect.forkChild(checkAndPush)

          // 2. Recurring re-check. 0 disables the poller (tests / setup-mode
          //    use this); otherwise we re-check on a fixed cadence for the
          //    lifetime of the connection scope. `Schedule.spaced` waits
          //    the interval BEFORE the first repeat, so the recurring fiber
          //    never duplicates the immediate check above on the same tick.
          const surveyPollMs = config.surveyPollIntervalMs ?? 60_000
          if (surveyPollMs > 0) {
            yield* Effect.forkChild(
              checkAndPush.pipe(
                Effect.repeat(Schedule.spaced(Duration.millis(surveyPollMs))),
              ),
            )
          }
        }

        // Setup-mode pty: start the pty for this connection when configured.
        // The factory hands us write/resize/close handles; we give it a send
        // callback so it can stream pty-output frames to this client.
        // setupHandle is kept in the per-connection closure so the inbound
        // message handler (pty-input / pty-resize) and the teardown finalizer
        // can reach it without any shared mutable state outside the connection.
        let setupHandle:
          | {
              write: (utf8: string) => void
              resize: (cols: number, rows: number) => void
              close: () => void
            }
          | undefined
        if (setupPty != null) {
          try {
            setupHandle = setupPty.onConnect((frame) => send(ws, frame))
          } catch (e) {
            console.error("[setup-pty] failed to start:", e)
          }
        }
        // Tear the pty down via a connection-scope finalizer (mirrors the
        // localShellBridge finalizer below). This covers ALL teardown paths —
        // normal ws close, server-shutdown scope interrupt, and defects —
        // without manual ws.on("close"/"error") handling. close() is idempotent.
        if (setupHandle != null) {
          yield* Effect.addFinalizer(() => Effect.sync(() => setupHandle?.close()))
        }

        // Per-connection chat state.
        //   - `chatFibers`: forwarder fibers, one per subscribed threadId.
        //     Interrupting the fiber releases the underlying PubSub
        //     subscription via Stream.unwrap (chat-service.ts:444).
        //   - The connection's Effect.scoped wrapper owns these fibers,
        //     and we install a finalizer that interrupts the lot on
        //     close — belt-and-suspenders against any case where an
        //     individual fiber misses its cancel signal.
        const chatFibers = yield* Ref.make<
          ReadonlyMap<string, Fiber.Fiber<unknown, unknown>>
        >(new Map())
        // Per-connection mutex for subscribeChatThread AND unsubscribeChatThread.
        // The map check + fiber fork + Ref.update is NOT atomic against a
        // `Ref<Map<...>>`; without serialization, two concurrent
        // subscribeChatThread(t) calls (e.g.
        // server auto-subscribe from `new-thread` racing with the client's
        // explicit `subscribe` frame fired from its `thread-created`
        // handler) can BOTH pass the `m.has(threadId)` check, BOTH fork a
        // PubSub-forwarding fiber, and BOTH overwrite each other in the
        // map. From then on every assistant-delta / user-accepted /
        // assistant-done is sent to the wire TWICE — the user-reported
        // "messages being processed multiple times" bug. The semaphore
        // makes check-and-stake atomic at the connection level.
        const subscribeMutex = yield* Semaphore.make(1)
        if (chat !== null) {
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              const m = yield* Ref.get(chatFibers)
              yield* Fiber.interruptAll(Array.from(m.values()))
            }),
          )
        }

        // Per-connection thread model cache. Populated when we see thread-created
        // or thread-list so the smart bar can show the current model.
        const threadModelCache = new Map<string, string>()

        // Build a SmartBarContext for the given thread using per-connection state.
        const makeSmartBarCtx = (threadId: string): SmartBarContext => ({
          threadId,
          model: threadModelCache.get(threadId) ?? undefined,
          accountLabel: undefined,
          workspaceSlug: undefined,
          localShellBridge,
        })
        const smartBarGeneration = new Map<string, number>()

        // Push a fresh SmartBarFrame for `threadId` to this connection.
        // Uses a 250ms delay so smart-bar frames arrive well after the
        // synchronous chat frame burst they're triggered by (snapshot,
        // turn-complete, etc.). This keeps tests that check exact frame
        // sequences from seeing unexpected smart-bar frames mid-sequence.
        // In production the delay is imperceptible.
        // Fire-and-forget: errors must never tear down the connection.
        const sendSmartBarFor = (threadId: string): void => {
          const generation = (smartBarGeneration.get(threadId) ?? 0) + 1
          smartBarGeneration.set(threadId, generation)
          setTimeout(() => {
            const context = makeSmartBarCtx(threadId)
            void smartBarContext.getItems(context).then((items) => {
              // Git sampling is asynchronous. A cwd/model change can request a
              // newer frame while an older sample is still running; only the
              // latest requested generation may publish.
              if (smartBarGeneration.get(threadId) !== generation) return
              if (ws.readyState !== ws.OPEN) return
              send(ws, {
                type: "smart-bar",
                threadId,
                version: 1,
                items,
              })
            }).catch(() => {
              // Smart Bar context is best-effort and must never affect chat delivery.
            })
          }, 250)
        }

        // Smart-bar interval: re-push for all subscribed threads every ~20s so
        // branch / dirty status stays fresh between natural triggers. Interval is
        // kept low-frequency (20s) to avoid hammering git. Forked into the
        // connection scope so it stops when the socket closes.
        const smartBarIntervalMs = 20_000
        yield* Effect.forkChild(
          Effect.forever(
            Effect.gen(function* () {
              yield* Effect.sleep(`${smartBarIntervalMs} millis`)
              const m = yield* Ref.get(chatFibers)
              for (const threadId of m.keys()) {
                sendSmartBarFor(threadId)
              }
            }),
          ),
        )

        // Per-connection owner id, shared by the secret bridge, the widget
        // summoner, and the local-shell bridge: a stale connection closing
        // after a reconnect must not wipe the live connection's registrations.
        const secretConnId = randomUUID()

        // The shell clientIds THIS connection registered, with the owner id
        // they were registered under. Keyed by client, not by thread: a
        // client's shell scope is a property of the client, so one
        // registration serves every thread on the connection. On teardown we
        // drop exactly those clients — but only while this connection still
        // owns the registration (the bridge compares `connId`), so a stale
        // connection closing after a reconnect can't wipe the live one.
        // Nothing is "released" back to anyone — registrations coexist now,
        // so there is no handoff to restore.
        const localShellClientIds = yield* Ref.make<ReadonlyMap<string, string>>(
          new Map(),
        )
        if (localShellBridge !== null) {
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              const owned = yield* Ref.get(localShellClientIds)
              for (const [clientId, connId] of owned) {
                localShellBridge.removeClient(clientId, connId)
              }
            }),
          )
        }

        // Threads this connection registered as the secret-entry target. On
        // teardown we unregister them — but only if THIS connection is still the
        // active registration (the bridge compares `secretConnId`), so a stale
        // connection closing after a reconnect can't wipe the live one.
        const secretThreads = new Set<string>()
        const registerSecretClient = (threadId: string): void => {
          if (secretBridge === null) return
          // Message handlers run detached from the connection scope, so a
          // handler that awaited (e.g. new-thread's createThread) can reach
          // here after the socket closed and the teardown finalizer above
          // already ran. Registering then would leave a dead connection as
          // the thread's secret-entry target with nothing left to unregister
          // it (and, last-writer-wins, it can overwrite a live reconnected
          // client's registration): request_secret would prompt a dead
          // socket and hang to timeout. Only a live socket may register.
          if (ws.readyState !== ws.OPEN) return
          secretThreads.add(threadId)
          secretBridge.registerClient(threadId, secretConnId, (out) =>
            send(ws, out),
          )
        }
        if (secretBridge !== null) {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const threadId of secretThreads) {
                secretBridge.unregisterClient(threadId, secretConnId)
              }
            }),
          )
        }

        // Summon-by-name: this connection may announce a widget directory.
        // Reuses the secret connection id for identity; the finalizer only
        // clears the bridge when THIS connection is still the active host.
        if (widgetSummoner !== null) {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              widgetSummoner.unregisterClient(secretConnId)
            }),
          )
        }

        // Job-summoned operator input (widget-system.md Phase 5): EVERY
        // connection registers with the broadcast bridge at setup (no
        // subscribe step — a job has no owning thread, so any surface may
        // answer a job-input-request). Reuses the secret connection id for
        // identity; the finalizer drops exactly this handle on teardown.
        if (jobInputBridge !== null) {
          jobInputBridge.registerClient(secretConnId, (out) => send(ws, out))
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              jobInputBridge.unregisterClient(secretConnId)
            }),
          )
        }

        // Live subagent tree (S4): EVERY connection registers at setup so it
        // can receive `subagent-tree` broadcasts for whatever thread its Agents
        // panel is watching — the panel filters by threadId and NEVER
        // subscribes the thread (so it can't steal interactive bindings).
        if (subagentTree !== null) {
          subagentTree.registerClient(secretConnId, (out) => send(ws, out))
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              subagentTree.unregisterClient(secretConnId)
            }),
          )
        }

        // Single-fiber forwarder. The pattern is: take ONE event from the
        // UIService stream, send it to the ws synchronously, repeat. ws.send
        // is fire-and-forget at the protocol level (the underlying socket
        // has its own OS-level send buffer), so we never block the upstream
        // stream more than briefly.
        //
        // Drop semantics: if ws.send fails because the socket buffer is full
        // (`ws.bufferedAmount > maxBufferedBytes`), we count the drop in a
        // local counter and skip the send. The next successful send carries
        // a leading `drop` frame. Because there's a single fiber doing both
        // accounting and sending, the count is exact — no race.
        const maxBufferedBytes = cap * 4096 // ~4KB/event budget
        let droppedSinceLast = 0
        let firstDropTs: string | null = null

        const forwarder = stream.pipe(
          Stream.runForEach((ev) =>
            Effect.sync(() => {
              if (ws.readyState !== ws.OPEN) return
              if (ws.bufferedAmount > maxBufferedBytes) {
                droppedSinceLast += 1
                if (firstDropTs === null) firstDropTs = ev.ts
                return
              }
              if (droppedSinceLast > 0 && firstDropTs !== null) {
                send(ws, {
                  type: "drop",
                  n: droppedSinceLast,
                  since: firstDropTs,
                })
                droppedSinceLast = 0
                firstDropTs = null
              }
              send(ws, { type: "event", event: ev })
            }),
          ),
        )

        // Protocol-level heartbeat (RFC 6455 ping/pong) to reap HALF-OPEN
        // connections. A laptop that sleeps or a network that drops without a
        // TCP FIN leaves the socket open server-side; its per-connection
        // forwarder + thread subscriptions then linger indefinitely holding
        // memory (a primary source of the chat-server's slow growth → OOM).
        // Browsers and WKWebView answer protocol pings AUTOMATICALLY, so this
        // is a universal liveness check — unlike the app-level {type:"ping"}
        // JSON frame below, which only the moon client auto-pongs (the web
        // client merely displays lastPingAt). If a full ping interval passes
        // with no pong, the socket is dead: terminate it so 'close' fires and
        // the connection scope tears down its subscriber queues + buffers.
        let isAlive = true
        ws.on("pong", () => {
          isAlive = true
        })
        const pinger =
          pingMs > 0
            ? Effect.forever(
                Effect.gen(function* () {
                  yield* Effect.sleep(`${pingMs} millis`)
                  if (!isAlive) {
                    try {
                      ws.terminate()
                    } catch {
                      // already gone
                    }
                    // 'close' will fire and resolve the `closed` deferred,
                    // closing the connection scope. Park until this fiber is
                    // interrupted by that teardown rather than pinging a dead
                    // socket on the next tick.
                    yield* Effect.never
                  }
                  isAlive = false
                  try {
                    ws.ping()
                  } catch {
                    // socket already closing — let the close path tear down
                  }
                  // App-level ping too. Browser/WKWebView JS cannot observe
                  // RFC 6455 ping/pong frames, so this JSON heartbeat is the
                  // ONLY liveness signal a client-side watchdog can see. The
                  // web client renders it as lastPingAt; the moon chat window
                  // feeds it to its liveness watchdog (wire.ts
                  // noteInboundActivity) so a quiet-but-alive turn is never
                  // mistaken for a dead server.
                  send(ws, { type: "ping", ts: new Date().toISOString() })
                }),
              )
            : Effect.never

        // ── chat router ────────────────────────────────────────────────
        // Translate one ChatFrame to its ServerFrame wire shape. The only
        // rename is `snapshot` → `thread-snapshot` (advisor flagged the
        // mismatch); all other types are 1:1.
        const chatFrameToWire = (f: ChatFrame): ServerFrame => {
          if (f.type === "snapshot") {
            return {
              type: "thread-snapshot",
              threadId: f.threadId,
              throughSeq: f.throughSeq,
              messages: f.messages,
            }
          }
          return f
        }

        // Fork a forwarder fiber that subscribes to a thread and sends
        // every ChatFrame as a ServerFrame.
        //
        // Re-subscribe (same threadId already has a live fiber) re-emits a
        // one-shot snapshot without dual-forking the live stream. Moon
        // switches threads by clearing the local transcript and sending
        // subscribe again; without the re-snapshot, re-entering a previously
        // viewed thread leaves the UI empty forever (the fiber map still
        // holds the old forwarder, so a pure no-op never re-paints).
        //
        // Snapshot frames bypass the obs drop budget intentionally:
        // they're one fat JSON blob (per advisor §E1), not a stream of
        // events, and dropping the snapshot leaves the client with
        // deltas against an empty transcript. We trust the OS-level
        // socket buffer for snapshots and accept that on a saturated
        // link a snapshot may take a moment to flush.
        const subscribeChatThread = (
          threadId: string,
        ): Effect.Effect<void, never> =>
          Effect.gen(function* () {
            if (chat === null) return
            // Check-and-stake the forwarder under the mutex. The mutex is
            // NOT held across the re-paint snapshot await below: an
            // unsubscribe must be able to land (and be honored) while a
            // snapshot is in flight, or the client gets a stale snapshot
            // for a thread it left (the liveness re-check before sending
            // covers that).
            const alreadyForwarding = yield* subscribeMutex.withPermits(1)(
              Effect.gen(function* () {
                const m = yield* Ref.get(chatFibers)
                if (m.has(threadId)) return true

              const stream = chat.subscribe(threadId)
              // Fork into the CONNECTION scope (not the per-message handler
              // scope) so the forwarder lives until the ws closes.
              const fiber = yield* stream.pipe(
                Stream.runForEach((f) =>
                  Effect.sync(() => {
                    // A `turn-complete` marks the true end of an agentic turn —
                    // the safe moment to fire any deferred secret activation for
                    // this thread (so a restart never kills the calling turn).
                    // Fire regardless of ws state; it's a server-side signal.
                    if (f.type === "turn-complete" && secretBridge !== null) {
                      secretBridge.notifyTurnComplete(f.threadId)
                    }
                    // Smart bar: re-push on turn-complete (branch/dirty may have
                    // changed during the turn). Fire regardless of ws state —
                    // pushSmartBar checks readyState internally.
                    if (f.type === "turn-complete") {
                      sendSmartBarFor(f.threadId)
                    }
                    // Live Agents view (S4): fold this frame into the subagent
                    // tree, which broadcasts to every client on change.
                    // Server-side + ws-state-independent: the broadcast targets
                    // OTHER connections too, so it must run even if this socket
                    // is mid-flush. observe() is idempotent per toolCallId.
                    //
                    // THE AUTO-SUMMON IS DELIBERATELY GONE (Mr. Cobb,
                    // 2026-08-26). The first delegation in a thread used to
                    // `widgetSummoner.open("agents", ...)`, throwing a separate
                    // window on screen for something the operator had not asked
                    // to see. The live team now nests under that thread's own
                    // sidebar row from this same broadcast (threadStrip
                    // .buildAgentRow), so nothing needs summoning. `observe`
                    // still returns `autoOpen` and the panel is still
                    // registered — "view ↗" on an Agent tool card opens it on
                    // purpose — but no server path opens a window unbidden.
                    if (subagentTree !== null) {
                      subagentTree.observe(
                        f.threadId,
                        f as unknown as import("./subagent-tree-bridge.js").ObservableThreadFrame,
                      )
                    }
                    // Smart bar: push when a snapshot arrives — context just
                    // (re)established for this thread.
                    if (f.type === "snapshot") {
                      sendSmartBarFor(f.threadId)
                    }
                    if (ws.readyState !== ws.OPEN) return
                    send(ws, chatFrameToWire(f))
                  }),
                ),
                Effect.catchCause(() => Effect.void),
                Effect.forkIn(connectionScope),
              )
              yield* Ref.update(chatFibers, (mm) => {
                const next = new Map(mm)
                next.set(threadId, fiber as Fiber.Fiber<unknown, unknown>)
                return next
              })
              // When the fiber finishes naturally (e.g. ChatService.subscribe
              // returned Stream.empty for an unknown thread), drop it from
              // the map so future subscribe attempts re-fork. CAS by fiber
              // identity: the observer for fiber A might fire AFTER the client
              // unsubscribed and re-subscribed under the same threadId,
              // installing a new fiber B. Without the identity check, A's
              // observer would evict B and leave it orphaned (still alive in
              // the connection scope, but unreachable from the map and from
              // unsubscribe()).
              fiber.addObserver(() => {
                Effect.runFork(
                  Ref.update(chatFibers, (mm) => {
                    if (mm.get(threadId) !== fiber) return mm
                    const next = new Map(mm)
                    next.delete(threadId)
                    return next
                  }),
                )
              })
                return false
              }),
            )
            if (!alreadyForwarding) return
            // Already forwarding live frames — re-paint only. The snapshot
            // await runs WITHOUT the mutex so unsubscribeChatThread can
            // interleave; liveness is re-checked under the mutex before
            // sending, so a client that left mid-snapshot gets nothing.
            const frames = yield* chat.snapshot(threadId)
            yield* subscribeMutex.withPermits(1)(
              Effect.gen(function* () {
                const live = yield* Ref.get(chatFibers)
                if (!live.has(threadId)) return
                if (ws.readyState === ws.OPEN) {
                  for (const f of frames) {
                    send(ws, chatFrameToWire(f))
                  }
                }
              }),
            )
          })

        const unsubscribeChatThread = (
          threadId: string,
        ): Effect.Effect<void, never> =>
          // Takes subscribeMutex: the fork-then-register sequence in
          // subscribeChatThread is atomic under it, so an unsubscribe can
          // no longer slip into the window between the fork and the map
          // insert, miss the lookup, and get silently dropped — leaving a
          // forwarder fiber pushing frames for a thread the client left.
          subscribeMutex.withPermits(1)(
            Effect.gen(function* () {
              const m = yield* Ref.get(chatFibers)
              const fiber = m.get(threadId)
              if (fiber === undefined) return
              yield* Ref.update(chatFibers, (mm) => {
                const next = new Map(mm)
                next.delete(threadId)
                return next
              })
              yield* Fiber.interrupt(fiber)
            }),
          )

        // Inbound message handler. Runs as a sync ws callback; we
        // runFork into the captured runtime so Effect ops don't block
        // the event loop.
        //
        // Bad JSON / unknown frame types are LOGGED server-side and
        // ignored — no error frame is sent (we don't have a generic
        // malformed-client-frame type, and replying could DoS-amplify
        // a buggy client). Pong is an explicit no-op so the unknown-
        // frame branch doesn't spam future protocol bumps.
        if (chat !== null || localShellBridge !== null || survey !== null || setupPty != null || registerOpToken !== null || secretBridge !== null || jobInputBridge !== null || skillRegistry !== null || capabilityRegistry !== null || connectorService !== null || artifactStore !== null || workflowGallery !== null || suggestedActions !== null || threadForks !== null || vaultService !== null || mcpAppHost !== null || subagentTree !== null || widgetSummoner !== null || modelRoutingService !== null || accountManageService !== null || feedbackSink !== null) {
          ws.on("message", (raw) => {
            let frame: ClientFrame
            try {
              const parsed = JSON.parse(raw.toString())
              if (
                typeof parsed !== "object" ||
                parsed === null ||
                typeof (parsed as { type?: unknown }).type !== "string"
              ) {
                return
              }
              frame = parsed as ClientFrame
            } catch {
              return
            }

            // pushVaultList: broadcast a fresh vault-list to a set of
            // target sockets (all active sockets on mutation; only the
            // new connection on hello). Extracted so every vault mutation
            // case can broadcast without duplicating the list/syncState
            // fetch. Refresh errors are silently swallowed (isolated
            // catchCause) so they cannot produce a second vault-status
            // for the same requestId (finding 6).
            const pushVaultList = (
              vsvc: NonNullable<typeof vaultService>,
              targets: ReadonlyArray<WebSocket>,
            ): Effect.Effect<void, never> =>
              Effect.promise(async () => {
                const items = await vsvc.list()
                const sync = await vsvc.syncState()
                const storage = vsvc.storage?.() ?? null
                for (const sock of targets) {
                  send(sock, {
                    type: "vault-list",
                    items,
                    ...(sync !== null ? { sync } : {}),
                    ...(storage !== null ? { storage } : {}),
                  })
                }
              }).pipe(Effect.catchCause(() => Effect.void))

            const handle = (): Effect.Effect<void, never> =>
              Effect.gen(function* () {
                switch (frame.type) {
                  case "widget-directory": {
                    if (widgetSummoner !== null) {
                      const widgets = (frame as import("./protocol.js").WidgetDirectoryFrame).widgets
                      widgetSummoner.registerClient(secretConnId, (out) => send(ws, out), widgets)
                      console.log(
                        `[ui-ws] widget host announced ${widgetSummoner.directory().length} summonable widget(s)`,
                      )
                    }
                    break
                  }
                  case "subagent-tree-request": {
                    // The Agents panel asks for a thread's current tree on open
                    // (so a panel summoned mid-turn paints at once). Reply to
                    // THIS connection only — no broadcast, no thread subscribe.
                    if (subagentTree !== null) {
                      const tr = frame as import("./protocol.js").SubagentTreeRequestFrame
                      if (typeof tr.threadId === "string" && tr.threadId.length > 0) {
                        send(ws, {
                          type: "subagent-tree",
                          threadId: tr.threadId,
                          agents: subagentTree.treeFor(tr.threadId),
                        })
                      }
                    }
                    break
                  }
                  case "pong":
                  case "bye":
                    return
                  case "local-shell-capability": {
                    if (localShellBridge === null) return
                    // Trust boundary: `sandbox` is true ONLY for the server's
                    // own in-process container sandbox (registered via
                    // attachSandboxLocalShell, never over the wire — see the
                    // protocol.ts doc on LocalShellCapabilityFrame.sandbox).
                    // A WS client asserting sandbox:true would pass the
                    // unattended-thread gate in the bridge's eligibleFor and
                    // become reachable from forked/channel/agent-created
                    // threads, an injection surface. The transport vouches
                    // for identity, never the frame (cf. acceptResult's
                    // fromClientId contract), so pin it false here. The
                    // in-process sandbox registers directly on the bridge
                    // and is unaffected.
                    // The sandbox's well-known clientId ("server_sandbox",
                    // the attachSandboxLocalShell default in apps/server) is
                    // reserved: the bridge keys registrations by clientId, so
                    // a wire frame claiming it would overwrite the sandbox's
                    // registration (or delete it with enabled:false), and the
                    // disconnect cleanup would then remove the entry with no
                    // re-register — unattended threads would lose their only
                    // shell. Reject such frames outright, before setCapability
                    // and before the localShellClientIds bookkeeping below.
                    if (frame.clientId === "server_sandbox") {
                      console.log(
                        `[ui-ws] rejected local-shell-capability claiming reserved clientId "${frame.clientId}"`,
                      )
                      send(ws, {
                        type: "local-shell-status",
                        clientId: frame.clientId,
                        enabled: false,
                        accepted: false,
                        message:
                          'clientId "server_sandbox" is reserved for the server sandbox',
                      })
                      return
                    }
                    // Malformed-frame guard: capability fields are
                    // attacker-controlled JSON (parsed with a bare cast, no
                    // schema validation). The bridge stores the frame
                    // verbatim, so a non-string label reaches
                    // dedupeByLabel's localeCompare sort and throws,
                    // breaking listTargets() — and with it
                    // local_shell_list_roots, local_shell_run's resolve, and
                    // the smart-bar git-cwd lookup — for every thread until
                    // the bad registration goes away (two clients attached
                    // is enough: a one-element sort never calls the
                    // comparator). A truthy non-boolean fullAccess (e.g. the
                    // string "false") would likewise read as full access.
                    // Reject junk before setCapability and before the
                    // localShellClientIds bookkeeping below.
                    if (
                      typeof frame.clientId !== "string" ||
                      frame.clientId.trim().length === 0 ||
                      typeof frame.label !== "string" ||
                      frame.label.trim().length === 0 ||
                      typeof frame.platform !== "string" ||
                      typeof frame.cwd !== "string" ||
                      typeof frame.enabled !== "boolean" ||
                      typeof frame.fullAccess !== "boolean" ||
                      (frame.approvalMode !== "prompt" &&
                        frame.approvalMode !== "auto") ||
                      !Array.isArray(frame.roots) ||
                      frame.roots.some((r) => typeof r !== "string")
                    ) {
                      send(ws, {
                        type: "local-shell-status",
                        clientId:
                          typeof frame.clientId === "string"
                            ? frame.clientId
                            : "",
                        enabled: false,
                        accepted: false,
                        message: "malformed local-shell-capability frame",
                      })
                      return
                    }
                    const status = localShellBridge.setCapability(
                      { ...frame, sandbox: false },
                      (out) => {
                        send(ws, out)
                      },
                      secretConnId,
                    )
                    send(ws, status)
                    yield* Ref.update(localShellClientIds, (owned) => {
                      const next = new Map(owned)
                      if (frame.enabled) next.set(frame.clientId, secretConnId)
                      else next.delete(frame.clientId)
                      return next
                    })
                    return
                  }
                  case "local-shell-result": {
                    if (localShellBridge !== null) {
                      // Identity the TRANSPORT vouches for. A frame naming a
                      // clientId this connection never registered is dropped:
                      // with several machines attached, that is one of them
                      // trying to answer another's pending command.
                      const owned = yield* Ref.get(localShellClientIds)
                      if (!owned.has(frame.clientId)) return
                      localShellBridge.acceptResult(frame, frame.clientId)
                    }
                    return
                  }
                  case "secret-result": {
                    // Moon secure-entry answer. Hand the frame straight to the
                    // bridge — the secret value is never logged or echoed here.
                    if (secretBridge !== null) {
                      secretBridge.acceptResult(frame)
                    }
                    return
                  }
                  case "job-input-result": {
                    // Operator's answer to a job-input-request. Hand the frame
                    // straight to the bridge with THIS connection's send-handle
                    // as the reply target (win / already-answered ack). The
                    // answer value is never logged or echoed here.
                    if (jobInputBridge !== null) {
                      jobInputBridge.acceptResult(frame, (out) => send(ws, out))
                    }
                    return
                  }
                  case "suggested-action-respond": {
                    // Accept (auto-execute) or dismiss a suggested action. The
                    // resulting status/list update reaches the client over the
                    // chat subscribe stream (the service publishes onto the
                    // thread's pubsub), so we only route the decision here.
                    // Malformed-frame guard: the downstream handler is
                    // `if (decision === "dismiss") {...} // else accept`, so a
                    // junk decision ("dismissed", "reject", missing) would
                    // fall through to accept and auto-execute an action the
                    // operator meant to dismiss. Reject anything that is not
                    // exactly "accept" or "dismiss" before routing.
                    if (
                      typeof frame.threadId !== "string" ||
                      frame.threadId.length === 0 ||
                      typeof frame.actionId !== "string" ||
                      frame.actionId.length === 0 ||
                      (frame.decision !== "accept" &&
                        frame.decision !== "dismiss")
                    ) {
                      console.error(
                        "[ui-ws] ignoring malformed suggested-action-respond frame",
                      )
                      return
                    }
                    if (suggestedActions !== null) {
                      yield* suggestedActions
                        .respond({
                          threadId: frame.threadId,
                          actionId: frame.actionId,
                          decision: frame.decision,
                        })
                        .pipe(Effect.catchCause(() => Effect.void))
                    }
                    return
                  }
                  case "fork-proposal-respond": {
                    // Accept (create sibling + open chat) or dismiss a fork
                    // marker. Live updates fan out via threadForks.changes.
                    // Malformed-frame guard: same else-accept shape as
                    // suggested-action-respond above — a junk decision would
                    // claim the proposal, create the child thread, and seed
                    // it with a live agent turn. Only exact "accept" /
                    // "dismiss" may reach the handler.
                    if (
                      typeof frame.threadId !== "string" ||
                      frame.threadId.length === 0 ||
                      typeof frame.proposalId !== "string" ||
                      frame.proposalId.length === 0 ||
                      (frame.decision !== "accept" &&
                        frame.decision !== "dismiss")
                    ) {
                      console.error(
                        "[ui-ws] ignoring malformed fork-proposal-respond frame",
                      )
                      return
                    }
                    if (threadForks !== null) {
                      const result = yield* threadForks
                        .respond({
                          threadId: frame.threadId,
                          proposalId: frame.proposalId,
                          decision: frame.decision,
                        })
                        .pipe(
                          Effect.catchCause(() =>
                            Effect.succeed({
                              ok: false as const,
                              message: "fork respond failed",
                            }),
                          ),
                        )
                      if (
                        result.ok &&
                        frame.decision === "accept" &&
                        result.childThreadId
                      ) {
                        send(ws, {
                          type: "widget-open",
                          kind: "chat",
                          params: { thread: result.childThreadId },
                        })
                      }
                    }
                    return
                  }
                  case "subscribe": {
                    if (chat === null) return
                    yield* subscribeChatThread(frame.threadId)
                    // Make this connection the secret-entry target for the
                    // thread, so the agent's `request_secret` tool can reach it.
                    registerSecretClient(frame.threadId)
                    // Replay pending fork proposals for this thread (not part
                    // of the chat snapshot stream).
                    if (threadForks !== null) {
                      const proposals = yield* threadForks
                        .listPending(frame.threadId)
                        .pipe(Effect.catchCause(() => Effect.succeed([])))
                      send(ws, {
                        type: "fork-proposal-set",
                        threadId: frame.threadId,
                        proposals,
                      })
                    }
                    // Smart bar: the snapshot frame (sent by the forwarder fiber
                    // after subscribe completes) triggers a push — no need to
                    // push here too, as it would add an extra frame before the
                    // snapshot and break tests that expect exact frame counts.
                    return
                  }
                  case "unsubscribe": {
                    if (chat === null) return
                    yield* unsubscribeChatThread(frame.threadId)
                    return
                  }
                  case "list-threads": {
                    if (chat === null) return
                    // Clamp to a sane positive bound, mirroring
                    // workflow-runs-request below: the limit reaches the
                    // SessionStore SQL verbatim, where LIMIT -1 means
                    // "unlimited" (every session row + title derivation in
                    // one frame) and a fractional/non-finite limit throws
                    // a datatype-mismatch defect with no thread-list reply.
                    const limit =
                      typeof frame.limit === "number" &&
                      Number.isInteger(frame.limit) &&
                      frame.limit > 0
                        ? Math.min(frame.limit, 200)
                        : 50
                    const threads = yield* chat.listThreads(limit, frame.status)
                    send(ws, { type: "thread-list", threads })
                    // Cache model for each thread so smart bar can show the model.
                    for (const t of threads) {
                      if (t.model) threadModelCache.set(t.id, t.model)
                    }
                    return
                  }
                  case "archive-thread": {
                    if (chat === null) return
                    const archiveOk = yield* chat.archiveThread(frame.threadId)
                    if (archiveOk) {
                      send(ws, { type: "thread-archived", threadId: frame.threadId })
                    } else {
                      send(ws, {
                        type: "thread-archive-error",
                        threadId: frame.threadId,
                        reason: "not-found",
                      })
                    }
                    return
                  }
                  case "unarchive-thread": {
                    if (chat === null) return
                    const unarchiveOk = yield* chat.unarchiveThread(frame.threadId)
                    if (unarchiveOk) {
                      send(ws, { type: "thread-unarchived", threadId: frame.threadId })
                    } else {
                      send(ws, {
                        type: "thread-archive-error",
                        threadId: frame.threadId,
                        reason: "not-found",
                      })
                    }
                    return
                  }
                  case "memory-search-request": {
                    if (chat === null) return
                    const result = yield* chat.searchMemory({
                      queryText: frame.queryText,
                      ...(frame.topK !== undefined ? { topK: frame.topK } : {}),
                    })
                    if ("error" in result) {
                      send(ws, {
                        type: "memory-search-error",
                        queryText: frame.queryText,
                        message: result.error.message,
                        kind: result.error.kind,
                      })
                    } else {
                      send(ws, {
                        type: "memory-search-result",
                        queryText: frame.queryText,
                        hits: result.hits,
                      })
                    }
                    return
                  }
                  case "new-thread": {
                    if (chat === null) return
                    // createThread is typed `never` in its error channel, but
                    // it can DIE (Effect.orDie on a session-store failure — e.g.
                    // a non-serializable options blob). A dying fiber here used
                    // to be swallowed by the handler's runFork, so the client
                    // hung forever waiting for `thread-created`. Catch the whole
                    // cause (defects included) and send a `thread-create-error`
                    // frame so the client can recover. The cause is also logged
                    // by the terminal defect logger at the runFork below.
                    yield* Effect.gen(function* () {
                      // Agent sidebar S2: validate the requested section
                      // against the live roster before filing. Fail-closed:
                      // no roster bound, or a name the roster doesn't carry,
                      // degrades to the general section rather than trusting
                      // client input or failing the create.
                      let agentName: string | undefined
                      if (frame.agent !== undefined && agentRoster !== null) {
                        const roster = yield* agentRoster
                          .list()
                          .pipe(Effect.catchCause(() => Effect.succeed([])))
                        if (roster.some((a) => a.name === frame.agent)) {
                          agentName = frame.agent
                        }
                      }
                      const summary = yield* chat.createThread({
                        model: frame.model,
                        // effort is forwarded verbatim — chat-service clamps it
                        // per-model inside createThread (buildSessionOptions),
                        // so an invalid combo never reaches the SDK options.
                        ...(frame.effort !== undefined ? { effort: frame.effort } : {}),
                        ...(frame.title !== undefined ? { title: frame.title } : {}),
                        ...(frame.tags !== undefined ? { tags: frame.tags } : {}),
                        ...(frame.systemPrompt !== undefined
                          ? { systemPrompt: frame.systemPrompt }
                          : {}),
                        ...(frame.accountId !== undefined
                          ? { boundAccountId: frame.accountId }
                          : {}),
                        ...(agentName !== undefined ? { agentName } : {}),
                      })
                      send(ws, { type: "thread-created", thread: summary })
                      // Cache the model so the smart bar can show it.
                      if (summary.model) threadModelCache.set(summary.id, summary.model)
                      // Auto-subscribe so the client doesn't need a
                      // subscribe round-trip before sending the first
                      // user-message — a common ChatGPT-style pattern. Register
                      // the secret-entry client here too (not just on explicit
                      // `subscribe`), so a client that trusts auto-subscribe can
                      // still receive a `request_secret` prompt on this thread.
                      yield* subscribeChatThread(summary.id)
                      registerSecretClient(summary.id)
                      // Smart bar will be pushed when the snapshot frame arrives
                      // in the forwarder fiber — no extra push needed here.
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.sync(() => {
                          console.error(
                            "[ui-ws] new-thread failed:",
                            Cause.pretty(cause),
                          )
                          send(ws, {
                            type: "thread-create-error",
                            message:
                              "Could not create the thread. Please try again.",
                          })
                        }),
                      ),
                    )
                    return
                  }
                  case "user-message": {
                    if (chat === null) return
                    // Re-assert this connection as the secret-entry target for
                    // the thread on EVERY message — not just on `subscribe`/
                    // `new-thread`. A long-lived session whose WebSocket dropped
                    // and reconnected may keep chatting (user-messages route
                    // fine) WITHOUT re-subscribing; the old connection's teardown
                    // cleared the secret registration, so `request_secret` would
                    // report "no connected Moon client" even though chat works.
                    // Registering here makes any actively-chatting thread a valid
                    // secret target. Idempotent (last writer wins); cheap.
                    registerSecretClient(frame.threadId)
                    // Malformed-frame guard: frame.client is attacker-controlled
                    // JSON (parsed with a bare cast, no schema validation).
                    // A non-object client, or a non-string name/version/
                    // platform, reaches applyClientMarker's `s.replace` and
                    // throws a TypeError defect, killing this handler fiber
                    // with no reply — the client hangs waiting for a turn
                    // that never starts. Reject it with a typed error
                    // instead, mirroring the text/attachments guards.
                    const clientErr = validateClient(frame.client)
                    if (clientErr !== null) {
                      send(ws, {
                        type: "assistant-error",
                        threadId: frame.threadId,
                        turnId: null,
                        error: { kind: "sdk", message: clientErr },
                      })
                      return
                    }
                    // TS types are erased at runtime — clients can send
                    // arbitrary mediaType strings or oversized data. Validate
                    // before forwarding to the SDK so a clean error surfaces
                    // instead of a generic Anthropic-API failure.
                    const attachErr = validateAttachments(frame.attachments)
                    if (attachErr !== null) {
                      send(ws, {
                        type: "assistant-error",
                        threadId: frame.threadId,
                        turnId: null,
                        error: { kind: "sdk", message: attachErr },
                      })
                      return
                    }
                    // Malformed-frame guard: frame.text is attacker-controlled
                    // JSON (parsed with a bare cast, no schema validation).
                    // A null/non-string text reaches buildUserMessage's
                    // `text.length` and throws a TypeError defect, killing
                    // this handler fiber with no reply — the client hangs
                    // waiting for a turn that never starts. Reject it with a
                    // typed error instead, mirroring the guards on
                    // survey-response / skill-toggle / capability-execute.
                    if (typeof frame.text !== "string") {
                      send(ws, {
                        type: "assistant-error",
                        threadId: frame.threadId,
                        turnId: null,
                        error: { kind: "sdk", message: "user-message text must be a string" },
                      })
                      return
                    }
                    const result = yield* chat.send(
                      frame.threadId,
                      frame.text,
                      frame.attachments,
                      frame.client,
                    )
                    if (Option.isNone(result)) {
                      // Unknown thread — surface explicitly so the
                      // client doesn't sit waiting for a delta that
                      // will never come.
                      send(ws, {
                        type: "assistant-error",
                        threadId: frame.threadId,
                        turnId: null,
                        error: {
                          kind: "unknown-thread",
                          message: `unknown thread: ${frame.threadId}`,
                        },
                      })
                    }
                    return
                  }
                  case "interrupt": {
                    if (chat === null) return
                    yield* chat.interrupt(frame.threadId)
                    return
                  }
                  case "steer": {
                    if (chat === null) return
                    if (
                      typeof frame.threadId !== "string" ||
                      typeof frame.userMessageId !== "string"
                    ) return
                    // The queue-update this publishes is the ack; a false
                    // result means the message already runs on its own.
                    yield* chat.steer(frame.threadId, frame.userMessageId)
                    return
                  }
                  case "set-thread-config": {
                    // Model + effort switcher. Gated on chat being bound (which
                    // implies effortSelection: true in capabilities). The ack
                    // is sent only to the requesting connection — broadcast is
                    // optional per §1.D (comment left intentionally). Both
                    // fields are forwarded verbatim — chat-service clamps the
                    // effort against the thread's reference model and reports
                    // invalid combos in the ack's `rejected` list.
                    if (chat === null) return
                    const threadId = typeof frame.threadId === "string"
                      ? frame.threadId : ""
                    if (!threadId) return
                    const result = yield* chat.setThreadConfig({
                      threadId,
                      ...(frame.model !== undefined ? { model: frame.model } : {}),
                      ...(frame.effort !== undefined ? { effort: frame.effort } : {}),
                    })
                    send(ws, { type: "thread-config", ...result })
                    // An APPLIED model switch must reach the visible model
                    // indicator: refresh this connection's cache and re-push
                    // the smart bar. Without this the pill keeps showing the
                    // pre-switch model until the next list-threads — the
                    // "changing the model doesn't work" symptom.
                    if (
                      result.applied.includes("model") &&
                      typeof frame.model === "string" &&
                      frame.model.trim() !== ""
                    ) {
                      threadModelCache.set(threadId, frame.model)
                      sendSmartBarFor(threadId)
                    }
                    return
                  }
                  case "survey-response": {
                    if (survey === null) return
                    // Malformed-frame guard: surveyId/issuedAt/verdicts are
                    // attacker-controlled JSON — reject junk before touching
                    // survey state. A missing/non-array `verdicts` would throw
                    // a TypeError here (defect, log-only), and a non-number
                    // `issuedAt` would pin verdicts to `at: undefined`, which
                    // makes processVerdict fall back to the live clock and
                    // defeats the D-LOCK-5 idempotency keying below.
                    if (
                      typeof frame.surveyId !== "string" ||
                      frame.surveyId.length === 0 ||
                      typeof frame.issuedAt !== "number" ||
                      !Number.isFinite(frame.issuedAt) ||
                      !Array.isArray(frame.verdicts)
                    ) {
                      console.error(
                        "[ui-ws] ignoring malformed survey-response frame",
                      )
                      return
                    }
                    // Phase 3 D3 — D-LOCK-5 idempotency: pin EVERY verdict's `at`
                    // to the survey's `issuedAt` SERVER-SIDE. The client SHOULD
                    // already echo issuedAt, but the server overwrites it so a
                    // buggy or replaying client cannot double-move the EWMA.
                    // survey.ts keys idempotency on (ref, signalKind, at) —
                    // re-delivering the same frame with the same issuedAt is a no-op.
                    const pinnedVerdicts = frame.verdicts.map((v) => ({
                      ...v,
                      at: frame.issuedAt,
                    }))
                    yield* survey.submitVerdicts(frame.surveyId, frame.issuedAt, pinnedVerdicts).pipe(
                      Effect.catchCause(() => Effect.void),
                    )
                    return
                  }
                  case "skill-toggle": {
                    // PRD Part B §12. Persist + flip via the injected handle;
                    // ack the toggling client with skill-status, then
                    // BROADCAST the refreshed catalog to every connected
                    // client (review finding: unicast left a second open
                    // client — Moon + web is a normal setup — rendering
                    // stale enabled bits, and its stale-state toggle could
                    // re-flip the skill back). Failures (unknown id,
                    // registry defect) ack ok:false with a non-sensitive
                    // message and must never tear down the connection.
                    if (skillRegistry === null) return
                    // Malformed-frame guard: id/enabled types are attacker-
                    // controlled JSON — reject junk before touching state.
                    if (
                      typeof frame.id !== "string" ||
                      frame.id.length === 0 ||
                      typeof frame.enabled !== "boolean"
                    ) {
                      send(ws, {
                        type: "skill-status",
                        id: String((frame as { id?: unknown }).id ?? ""),
                        enabled: false,
                        ok: false,
                        message: "malformed skill-toggle frame",
                      })
                      return
                    }
                    const reg = skillRegistry
                    yield* reg.setEnabled(frame.id, frame.enabled).pipe(
                      Effect.flatMap(() => reg.catalog()),
                      Effect.flatMap((skills) =>
                        Effect.gen(function* () {
                          send(ws, {
                            type: "skill-status",
                            id: frame.id,
                            enabled: frame.enabled,
                            ok: true,
                          })
                          const wire = skills.map(toWireSkill)
                          const sockets = yield* Ref.get(activeSockets)
                          for (const sock of sockets) {
                            send(sock, { type: "skill-catalog", skills: wire })
                          }
                        }),
                      ),
                      Effect.catchCause((cause) =>
                        Effect.sync(() => {
                          send(ws, {
                            type: "skill-status",
                            id: frame.id,
                            enabled: frame.enabled,
                            ok: false,
                            message: failureMessage(cause),
                          })
                        }),
                      ),
                    )
                    return
                  }
                  case "feedback-submit": {
                    // Point-at-the-UI feedback. Persist via the injected sink,
                    // then UNICAST a feedback-ack echoing requestId (mirrors
                    // capability-execute-result). A sink defect acks ok:false
                    // and must never tear down the connection.
                    if (feedbackSink === null) return
                    // Malformed-frame guard: requestId/note/target are
                    // attacker-controlled JSON — reject junk before persisting.
                    // `note` is unbounded free text, and `target.context` can
                    // contain arbitrary client JSON, so cap both before the
                    // persistent sink sees them.
                    const NOTE_MAX = 8192
                    const TARGET_MAX = 16_384
                    const SELECTOR_MAX = 1024
                    const REQUEST_ID_MAX = 256
                    // threadId is optional context, not part of the
                    // malformed-frame guard below: an over-long value is
                    // dropped (the note still records under the sentinel
                    // session) rather than rejecting the whole submission.
                    const THREAD_ID_MAX = 256
                    // ~512KB binary PNG ceiling × ~4/3 base64 expansion ≈
                    // 683KB, rounded up. Independent of the socket's 32MB
                    // maxPayload ceiling — this bounds disk usage per note.
                    const SCREENSHOT_MAX_BASE64_CHARS = 700_000
                    const rawReqId = (frame as { requestId?: unknown }).requestId
                    // A non-string requestId collapses to "" and is rejected by
                    // the length guard below (echoed back like skill-toggle).
                    const reqId = typeof rawReqId === "string" ? rawReqId : ""
                    const noteVal = (frame as { note?: unknown }).note
                    const targetVal = (frame as { target?: unknown }).target
                    let targetSize = Number.POSITIVE_INFINITY
                    try {
                      const encoded = JSON.stringify(targetVal)
                      if (typeof encoded === "string") targetSize = encoded.length
                    } catch {
                      // Keep Infinity: malformed/non-serializable targets fail closed.
                    }
                    const selectorVal =
                      typeof targetVal === "object" && targetVal !== null
                        ? (targetVal as { selector?: unknown }).selector
                        : undefined
                    if (
                      reqId.length === 0 ||
                      reqId.length > REQUEST_ID_MAX ||
                      typeof noteVal !== "string" ||
                      noteVal.trim().length === 0 ||
                      noteVal.length > NOTE_MAX ||
                      typeof targetVal !== "object" ||
                      targetVal === null ||
                      targetSize > TARGET_MAX ||
                      typeof selectorVal !== "string" ||
                      selectorVal.trim().length === 0 ||
                      selectorVal.length > SELECTOR_MAX
                    ) {
                      send(ws, {
                        type: "feedback-ack",
                        requestId: reqId,
                        ok: false,
                        message: "malformed feedback-submit frame",
                      })
                      return
                    }
                    const sink = feedbackSink
                    const f = frame as {
                      page?: string
                      threadId?: string
                      appVersion?: string
                      appearance?: string
                      clientTs?: number
                    }
                    // Screenshot is validated SEPARATELY from the malformed-
                    // frame guard above: a bad/oversized screenshot must
                    // never reject the whole note, it is silently dropped
                    // instead (best-effort, never-blocking capture).
                    const rawScreenshot = (frame as { screenshot?: unknown })
                      .screenshot
                    const screenshotIsOversize =
                      typeof rawScreenshot === "string" &&
                      rawScreenshot.length > SCREENSHOT_MAX_BASE64_CHARS
                    if (screenshotIsOversize) {
                      // Fail-loud: a dropped screenshot must not be silent.
                      // The note still submits (non-blocking) but the drop
                      // is observable in server logs.
                      console.warn(
                        `[luna/feedback] screenshot dropped: ${(rawScreenshot as string).length} chars exceeds ${SCREENSHOT_MAX_BASE64_CHARS} limit (requestId=${reqId})`,
                      )
                    }
                    const screenshotVal =
                      typeof rawScreenshot === "string" &&
                      rawScreenshot.length > 0 &&
                      rawScreenshot.length <= SCREENSHOT_MAX_BASE64_CHARS
                        ? rawScreenshot
                        : undefined
                    // Client reports why capture failed when no screenshot
                    // was attached — pass it through so the server payload
                    // records the reason rather than silently omitting both
                    // the screenshot and any explanation.
                    const SCREENSHOT_ERROR_MAX = 256
                    const rawScreenshotErr = (frame as { screenshotCaptureError?: unknown })
                      .screenshotCaptureError
                    const screenshotCaptureError =
                      typeof rawScreenshotErr === "string" &&
                      rawScreenshotErr.length > 0
                        ? rawScreenshotErr.slice(0, SCREENSHOT_ERROR_MAX)
                        : undefined
                    yield* sink
                      .submit({
                        note: noteVal,
                        target: targetVal,
                        ...(typeof f.page === "string" ? { page: f.page } : {}),
                        ...(typeof f.threadId === "string" &&
                        f.threadId.length <= THREAD_ID_MAX
                          ? { threadId: f.threadId }
                          : {}),
                        ...(typeof f.appVersion === "string"
                          ? { appVersion: f.appVersion }
                          : {}),
                        ...(typeof f.appearance === "string"
                          ? { appearance: f.appearance }
                          : {}),
                        ...(typeof f.clientTs === "number"
                          ? { clientTs: f.clientTs }
                          : {}),
                        ...(screenshotVal !== undefined
                          ? { screenshot: screenshotVal }
                          : {}),
                        ...(screenshotCaptureError !== undefined && screenshotVal === undefined
                          ? { screenshotCaptureError }
                          : {}),
                      })
                      .pipe(
                        Effect.flatMap((r) =>
                          Effect.sync(() =>
                            send(ws, {
                              type: "feedback-ack",
                              requestId: reqId,
                              ok: r.ok,
                              ...(r.message !== undefined
                                ? { message: r.message }
                                : {}),
                            }),
                          ),
                        ),
                        Effect.catchCause((cause) =>
                          Effect.sync(() =>
                            send(ws, {
                              type: "feedback-ack",
                              requestId: reqId,
                              ok: false,
                              message: failureMessage(cause),
                            }),
                          ),
                        ),
                      )
                    return
                  }
                  case "capability-execute": {
                    // Capability layer: invoke a backend-advertised capability
                    // and UNICAST the result to the requesting socket ONLY.
                    // This is a RESPONSE, not catalog state — unlike
                    // skill-toggle (which broadcasts the refreshed catalog), it
                    // must NEVER broadcast to activeSockets, or one client's
                    // execute result would leak to every other connection.
                    // Failures (unknown id, registry defect) ack ok:false with
                    // a non-sensitive message and must never tear down the
                    // connection.
                    if (capabilityRegistry === null) return
                    // Malformed-frame guard: requestId/kind/id are attacker-
                    // controlled JSON — reject junk before touching state.
                    if (
                      typeof frame.requestId !== "string" ||
                      frame.requestId.length === 0 ||
                      typeof frame.kind !== "string" ||
                      frame.kind.length === 0 ||
                      typeof frame.id !== "string" ||
                      frame.id.length === 0
                    ) {
                      send(ws, {
                        type: "capability-execute-result",
                        requestId: String(
                          (frame as { requestId?: unknown }).requestId ?? "",
                        ),
                        ok: false,
                        message: "malformed capability-execute frame",
                      })
                      return
                    }
                    const capReg = capabilityRegistry
                    const requestId = frame.requestId
                    yield* capReg
                      .execute({
                        kind: frame.kind,
                        id: frame.id,
                        ...(frame.args !== undefined ? { args: frame.args } : {}),
                      })
                      .pipe(
                        Effect.flatMap((result) =>
                          Effect.sync(() => {
                            send(ws, {
                              type: "capability-execute-result",
                              requestId,
                              ok: result.ok,
                              ...(result.message !== undefined
                                ? { message: result.message }
                                : {}),
                            })
                          }),
                        ),
                        Effect.catchCause((cause) =>
                          Effect.sync(() => {
                            send(ws, {
                              type: "capability-execute-result",
                              requestId,
                              ok: false,
                              message: failureMessage(cause),
                            })
                          }),
                        ),
                      )
                    return
                  }
                  case "connector-oauth-begin": {
                    // PRD A §09 step 3: the client bound its loopback and
                    // asks for a consent URL. Failures (missing per-operator
                    // client env var, already connected) ack ok:false with
                    // the operator-actionable message.
                    if (connectorService === null) return
                    const svc = connectorService
                    // Coerce requestId ONCE so success + failure echo the
                    // same value (review G2: the success path used to echo
                    // it un-coerced while the error path coerced it).
                    const beginReqId = String(
                      (frame as { requestId?: unknown }).requestId ?? "",
                    )
                    if (
                      typeof frame.definitionId !== "string" ||
                      typeof frame.loopbackPort !== "number" ||
                      typeof frame.label !== "string"
                    ) {
                      send(ws, {
                        type: "connector-status",
                        requestId: beginReqId,
                        ok: false,
                        message: "malformed connector-oauth-begin frame",
                      })
                      return
                    }
                    yield* svc
                      .beginAuth({
                        definitionId: frame.definitionId,
                        label: frame.label,
                        ...(frame.capabilityIds !== undefined
                          ? { capabilityIds: frame.capabilityIds }
                          : {}),
                        loopbackPort: frame.loopbackPort,
                      })
                      .pipe(
                        Effect.map((begun) => {
                          send(ws, {
                            type: "connector-oauth-redirect",
                            requestId: beginReqId,
                            pendingId: begun.pendingId,
                            authUrl: begun.authUrl,
                          })
                        }),
                        Effect.catchCause((cause) =>
                          Effect.sync(() => {
                            send(ws, {
                              type: "connector-status",
                              requestId: beginReqId,
                              ok: false,
                              message: failureMessage(cause),
                            })
                          }),
                        ),
                      )
                    return
                  }
                  case "connector-oauth-code": {
                    // PRD A §09 step 9: redeem the captured code. On success
                    // broadcast the refreshed instance list to ALL clients.
                    if (connectorService === null) return
                    const svc = connectorService
                    // Echo the client's requestId (when present) on BOTH the
                    // success and failure status so the panel can attribute the
                    // completion to the exact OAuth flow it started; a shared
                    // connector-status handler otherwise can't tell whose it is,
                    // and an unrelated ack could abort an in-flight consent.
                    // Runtime-validate: requestId is untrusted client input, so
                    // echo it back only when it is actually a string (a malformed
                    // non-string value is dropped, never serialized back).
                    const codeReqId =
                      typeof frame.requestId === "string" ? frame.requestId : undefined
                    yield* svc
                      .completeAuth({
                        pendingId: String(frame.pendingId),
                        code: String(frame.code),
                        state: String(frame.state),
                      })
                      .pipe(
                        Effect.flatMap((instance) =>
                          Effect.gen(function* () {
                            send(ws, {
                              type: "connector-status",
                              ...(codeReqId !== undefined ? { requestId: codeReqId } : {}),
                              ok: true,
                              instance,
                            })
                            const instances = yield* svc.list()
                            const sockets = yield* Ref.get(activeSockets)
                            for (const sock of sockets) {
                              send(sock, { type: "connector-list", instances })
                            }
                          }),
                        ),
                        Effect.catchCause((cause) =>
                          Effect.sync(() => {
                            send(ws, {
                              type: "connector-status",
                              ...(codeReqId !== undefined ? { requestId: codeReqId } : {}),
                              ok: false,
                              message: failureMessage(cause),
                            })
                          }),
                        ),
                      )
                    return
                  }
                  case "connector-connect": {
                    if (connectorService === null) return
                    const svc = connectorService
                    yield* svc
                      .connect({
                        definitionId: String(frame.definitionId),
                        label: String(frame.label ?? ""),
                        ...(frame.secretRef !== undefined
                          ? { secretRef: frame.secretRef }
                          : {}),
                        ...(frame.capabilityIds !== undefined
                          ? { capabilityIds: frame.capabilityIds }
                          : {}),
                      })
                      .pipe(
                        Effect.flatMap((instance) =>
                          Effect.gen(function* () {
                            send(ws, {
                              type: "connector-status",
                              requestId: frame.requestId,
                              ok: true,
                              instance,
                            })
                            const instances = yield* svc.list()
                            const sockets = yield* Ref.get(activeSockets)
                            for (const sock of sockets) {
                              send(sock, { type: "connector-list", instances })
                            }
                          }),
                        ),
                        Effect.catchCause((cause) =>
                          Effect.sync(() => {
                            send(ws, {
                              type: "connector-status",
                              requestId: frame.requestId,
                              ok: false,
                              message: failureMessage(cause),
                            })
                          }),
                        ),
                      )
                    return
                  }
                  case "connector-disconnect": {
                    if (connectorService === null) return
                    const svc = connectorService
                    yield* svc
                      .disconnect(String(frame.instanceId))
                      .pipe(
                        Effect.flatMap((removed) =>
                          Effect.gen(function* () {
                            send(ws, {
                              type: "connector-status",
                              ok: removed,
                              ...(removed ? {} : { message: "unknown instance" }),
                            })
                            const instances = yield* svc.list()
                            const sockets = yield* Ref.get(activeSockets)
                            for (const sock of sockets) {
                              send(sock, { type: "connector-list", instances })
                            }
                          }),
                        ),
                        Effect.catchCause((cause) =>
                          Effect.sync(() => {
                            send(ws, {
                              type: "connector-status",
                              ok: false,
                              message: failureMessage(cause),
                            })
                          }),
                        ),
                      )
                    return
                  }
                  case "connector-set-client": {
                    // PRD §23 (M2.6): store the operator's OAuth client creds,
                    // then re-broadcast the catalog so `clientSetup.configured`
                    // flips true in every connected client's UI. The values are
                    // never echoed back.
                    if (connectorService === null) return
                    const svc = connectorService
                    if (
                      typeof frame.definitionId !== "string" ||
                      typeof frame.clientId !== "string" ||
                      frame.clientId.trim().length === 0
                    ) {
                      send(ws, {
                        type: "connector-status",
                        requestId: frame.requestId,
                        ok: false,
                        message: "malformed connector-set-client frame",
                      })
                      return
                    }
                    yield* svc
                      .setClientCredentials({
                        definitionId: frame.definitionId,
                        clientId: frame.clientId,
                        ...(typeof frame.clientSecret === "string" &&
                        frame.clientSecret.length > 0
                          ? { clientSecret: frame.clientSecret }
                          : {}),
                      })
                      .pipe(
                        Effect.flatMap(() =>
                          Effect.gen(function* () {
                            send(ws, {
                              type: "connector-status",
                              requestId: frame.requestId,
                              ok: true,
                            })
                            const connectors = yield* svc.catalog()
                            const sockets = yield* Ref.get(activeSockets)
                            for (const sock of sockets) {
                              send(sock, { type: "connector-catalog", connectors })
                            }
                          }),
                        ),
                        Effect.catchCause((cause) =>
                          Effect.sync(() => {
                            send(ws, {
                              type: "connector-status",
                              requestId: frame.requestId,
                              ok: false,
                              message: failureMessage(cause),
                            })
                          }),
                        ),
                      )
                    return
                  }
                  case "artifact-pin": {
                    // PRD C/W1: persist an artifact by value. On success
                    // broadcast a fresh artifact-list to ALL clients (pins are
                    // global, like connector-list). Idempotent on id server-side.
                    if (artifactStore === null) return
                    const store = artifactStore
                    // Validate the inbound frame (review W1/uiws): reject
                    // malformed pins rather than coercing undefined → junk rows
                    // ("undefined" id, empty content). Same discipline as
                    // skill-toggle's id guard.
                    if (
                      typeof frame.id !== "string" ||
                      frame.id.trim().length === 0 ||
                      typeof frame.title !== "string" ||
                      typeof frame.content !== "string"
                    ) {
                      return
                    }
                    yield* store
                      .pin({
                        id: frame.id,
                        title: frame.title,
                        content: frame.content,
                        ...(frame.lang !== undefined ? { lang: frame.lang } : {}),
                        ...(frame.kind !== undefined ? { kind: frame.kind } : {}),
                        ...(frame.origin !== undefined
                          ? { origin: frame.origin }
                          : {}),
                      })
                      .pipe(
                        Effect.flatMap(() =>
                          Effect.gen(function* () {
                            const artifacts = yield* store.list()
                            const sockets = yield* Ref.get(activeSockets)
                            for (const sock of sockets) {
                              send(sock, { type: "artifact-list", artifacts })
                            }
                          }),
                        ),
                        Effect.catchCause(() => Effect.void),
                      )
                    return
                  }
                  case "artifact-unpin": {
                    if (artifactStore === null) return
                    const store = artifactStore
                    if (
                      typeof frame.id !== "string" ||
                      frame.id.trim().length === 0
                    ) {
                      return
                    }
                    yield* store
                      .unpin(frame.id)
                      .pipe(
                        Effect.flatMap(() =>
                          Effect.gen(function* () {
                            const artifacts = yield* store.list()
                            const sockets = yield* Ref.get(activeSockets)
                            for (const sock of sockets) {
                              send(sock, { type: "artifact-list", artifacts })
                            }
                          }),
                        ),
                        Effect.catchCause(() => Effect.void),
                      )
                    return
                  }
                  case "artifact-edit": {
                    // PRD C/W1: edit an existing artifact's content. Routes
                    // through store.update (NOT unpin+re-pin) so the version
                    // ledger is preserved and bridgeCaps are left untouched —
                    // the same semantics widget_write/mcp_app_write rely on. On
                    // success broadcast a fresh artifact-list to ALL clients.
                    if (artifactStore === null || artifactStore.update === undefined) return
                    const store = artifactStore
                    const update = artifactStore.update
                    const ef = frame as import("./protocol.js").ArtifactEditFrame
                    if (
                      typeof ef.id !== "string" ||
                      ef.id.trim().length === 0 ||
                      typeof ef.content !== "string"
                    ) {
                      return
                    }
                    yield* update(ef.id, ef.content).pipe(
                      Effect.flatMap(() =>
                        Effect.gen(function* () {
                          const artifacts = yield* store.list()
                          const sockets = yield* Ref.get(activeSockets)
                          for (const sock of sockets) {
                            send(sock, { type: "artifact-list", artifacts })
                          }
                        }),
                      ),
                      Effect.catchCause(() => Effect.void),
                    )
                    return
                  }
                  case "workflow-refresh": {
                    // PRD C/W3: re-send the gallery to the requesting client.
                    if (workflowGallery === null) return
                    const gallery = workflowGallery
                    yield* gallery
                      .list()
                      .pipe(
                        Effect.flatMap((workflows) =>
                          Effect.sync(() => {
                            send(ws, { type: "workflow-list", workflows })
                          }),
                        ),
                        Effect.catchCause(() => Effect.void),
                      )
                    return
                  }
                  case "workflow-runs-request": {
                    // PRD C/W3: one job's run history (to the requester only).
                    if (workflowGallery === null) return
                    const gallery = workflowGallery
                    if (
                      typeof frame.jobId !== "string" ||
                      frame.jobId.trim().length === 0
                    ) {
                      return
                    }
                    const jobId = frame.jobId
                    // Clamp to a sane positive bound — a negative/huge/non-int
                    // limit from a malformed client must not bypass the default
                    // or hammer the DB (review G3).
                    const limit =
                      typeof frame.limit === "number" &&
                      Number.isInteger(frame.limit) &&
                      frame.limit > 0
                        ? Math.min(frame.limit, 200)
                        : undefined
                    yield* gallery
                      .runs(jobId, limit)
                      .pipe(
                        Effect.flatMap((runs) =>
                          Effect.sync(() => {
                            send(ws, { type: "workflow-runs", jobId, runs })
                          }),
                        ),
                        Effect.catchCause(() => Effect.void),
                      )
                    return
                  }
                  case "mcp-resource-read": {
                    // MCP Apps relay (Phase 7): resolve a ui:// app resource.
                    // The host NEVER rejects by contract; the catchCause is
                    // belt-and-suspenders so a defect can't kill the socket
                    // loop — it collapses to a generic ok:false reply.
                    if (mcpAppHost === null) return
                    const host = mcpAppHost
                    const out = yield* Effect.promise(() =>
                      host.handleResourceRead(frame),
                    ).pipe(
                      Effect.catchCause(() =>
                        Effect.succeed<ServerFrame>({
                          type: "mcp-resource-result",
                          requestId: String(
                            (frame as { requestId?: unknown }).requestId ?? "",
                          ),
                          ok: false,
                          message: "resource read failed",
                        }),
                      ),
                    )
                    send(ws, out)
                    return
                  }
                  case "mcp-tool-call": {
                    // MCP Apps relay (Phase 7): a rendered app called
                    // tools/call. Same-app enforcement lives in the provider;
                    // the result is app data and is never logged here.
                    if (mcpAppHost === null) return
                    const host = mcpAppHost
                    const out = yield* Effect.promise(() =>
                      host.handleToolCall(frame),
                    ).pipe(
                      Effect.catchCause(() =>
                        Effect.succeed<ServerFrame>({
                          type: "mcp-tool-result",
                          requestId: String(
                            (frame as { requestId?: unknown }).requestId ?? "",
                          ),
                          ok: false,
                          message: "tool call failed",
                        }),
                      ),
                    )
                    send(ws, out)
                    return
                  }
                  case "pty-input": {
                    // Malformed-frame guard: frame.data is
                    // attacker-controlled JSON — a non-string would throw a
                    // TypeError inside Buffer.from (defect, log-only), same
                    // class as the survey-response fix (#797).
                    if (typeof frame.data !== "string") {
                      console.error(
                        "[ui-ws] ignoring malformed pty-input frame",
                      )
                      return
                    }
                    setupHandle?.write(
                      Buffer.from(frame.data, "base64").toString(),
                    )
                    return
                  }
                  case "pty-resize": {
                    // Same guard for cols/rows before they reach the pty.
                    if (
                      typeof frame.cols !== "number" ||
                      !Number.isFinite(frame.cols) ||
                      typeof frame.rows !== "number" ||
                      !Number.isFinite(frame.rows)
                    ) {
                      console.error(
                        "[ui-ws] ignoring malformed pty-resize frame",
                      )
                      return
                    }
                    setupHandle?.resize(frame.cols, frame.rows)
                    return
                  }
                  case "register-op-token": {
                    // Moon secure-entry. Route to the injected handler; relay
                    // its status. The token is sensitive — never logged here,
                    // and the handler contract forbids echoing it in `message`.
                    if (registerOpToken === null) return
                    // Malformed-frame guard: label/token are
                    // attacker-controlled JSON — makeRegisterOpToken calls
                    // .trim() on both, so a non-string (or missing) value
                    // rejects the promise and fails this handler fiber with
                    // no status reply, leaving the client hanging (same
                    // class as the pty-input / survey-response guards).
                    // Reject with a typed status instead; requestId echoes
                    // only when it is actually a string.
                    const opReqId =
                      typeof frame.requestId === "string" ? frame.requestId : ""
                    if (
                      typeof frame.label !== "string" ||
                      typeof frame.token !== "string"
                    ) {
                      send(ws, {
                        type: "register-op-token-status",
                        requestId: opReqId,
                        ok: false,
                        message: "malformed register-op-token frame",
                      })
                      return
                    }
                    const result = yield* Effect.promise(() =>
                      registerOpToken({ label: frame.label, token: frame.token }),
                    )
                    send(ws, {
                      type: "register-op-token-status",
                      // Same normalization as the rejection path above: the
                      // reply contract requires requestId: string, so a
                      // non-string (or missing) id echoes as "".
                      requestId: opReqId,
                      ok: result.ok,
                      message: result.message,
                    })
                    return
                  }
                  case "account-add": {
                    // Moon Settings Accounts: SQL INSERT (pointer-only secretRef)
                    // then scheduleRestart — AccountBroker is load-once-at-boot.
                    // Never log or echo secretRef.
                    if (accountManageService === null) return
                    const svc = accountManageService
                    const reqId = String(
                      (frame as { requestId?: unknown }).requestId ?? "",
                    )
                    if (
                      reqId.length === 0 ||
                      typeof frame.id !== "string" ||
                      frame.id.trim().length === 0 ||
                      typeof frame.label !== "string" ||
                      frame.label.trim().length === 0 ||
                      typeof frame.kind !== "string" ||
                      frame.kind.trim().length === 0 ||
                      typeof frame.secretRef !== "string" ||
                      frame.secretRef.trim().length === 0
                    ) {
                      send(ws, {
                        type: "account-status",
                        requestId: reqId,
                        ok: false,
                        message: "malformed account-add frame",
                      })
                      return
                    }
                    const addResult = svc.add({
                      id: frame.id,
                      label: frame.label,
                      kind: frame.kind,
                      secretRef: frame.secretRef,
                    })
                    send(ws, {
                      type: "account-status",
                      requestId: reqId,
                      ok: addResult.ok,
                      message: addResult.message,
                    })
                    if (addResult.ok) {
                      yield* Effect.gen(function* () {
                        const accounts = svc.list()
                        const sockets = yield* Ref.get(activeSockets)
                        for (const sock of sockets) {
                          send(sock, { type: "account-list", accounts })
                        }
                      }).pipe(Effect.catchCause(() => Effect.void))
                      svc.scheduleRestart?.()
                    }
                    return
                  }
                  case "account-rm": {
                    if (accountManageService === null) return
                    const svc = accountManageService
                    const reqId = String(
                      (frame as { requestId?: unknown }).requestId ?? "",
                    )
                    if (
                      reqId.length === 0 ||
                      typeof frame.id !== "string" ||
                      frame.id.trim().length === 0
                    ) {
                      send(ws, {
                        type: "account-status",
                        requestId: reqId,
                        ok: false,
                        message: "malformed account-rm frame",
                      })
                      return
                    }
                    const rmResult = svc.remove({ id: frame.id })
                    send(ws, {
                      type: "account-status",
                      requestId: reqId,
                      ok: rmResult.ok,
                      message: rmResult.message,
                    })
                    if (rmResult.ok) {
                      yield* Effect.gen(function* () {
                        const accounts = svc.list()
                        const sockets = yield* Ref.get(activeSockets)
                        for (const sock of sockets) {
                          send(sock, { type: "account-list", accounts })
                        }
                      }).pipe(Effect.catchCause(() => Effect.void))
                      svc.scheduleRestart?.()
                    }
                    return
                  }
                  case "vault-put": {
                    // Luna Vault V1: register/update a credential. The frame
                    // carries a sensitive `value` — we log ONLY the type and
                    // requestId, never the payload. The handle receives the
                    // full frame but its returned `message` MUST NOT echo the
                    // value (enforced by handle contract, not this package).
                    if (vaultService === null) return
                    const vsvc = vaultService
                    const putReqId = String(
                      (frame as { requestId?: unknown }).requestId ?? "",
                    )
                    if (
                      typeof frame.name !== "string" ||
                      frame.name.trim().length === 0 ||
                      typeof frame.kind !== "string" ||
                      (frame.kind !== "env-secret" && frame.kind !== "op-token") ||
                      typeof frame.value !== "string" ||
                      frame.value.length === 0 ||
                      // B4: optional fields present-but-non-string → malformed
                      (frame.varName !== undefined && typeof frame.varName !== "string") ||
                      (frame.label !== undefined && typeof frame.label !== "string") ||
                      (frame.description !== undefined && typeof frame.description !== "string")
                    ) {
                      send(ws, {
                        type: "vault-status",
                        requestId: putReqId,
                        ok: false,
                        message: "malformed vault-put frame",
                      })
                      return
                    }
                    yield* Effect.promise(async () => {
                      const res = await vsvc.put(frame)
                      send(ws, {
                        type: "vault-status",
                        requestId: putReqId,
                        ok: res.ok,
                        message: res.message,
                      })
                      return res.ok
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.sync(() => {
                          send(ws, {
                            type: "vault-status",
                            requestId: putReqId,
                            ok: false,
                            message: failureMessage(cause),
                          })
                          return false
                        }),
                      ),
                      Effect.flatMap((ok) =>
                        ok
                          ? Effect.gen(function* () {
                              const sockets = yield* Ref.get(activeSockets)
                              yield* pushVaultList(vsvc, sockets)
                            })
                          : Effect.void,
                      ),
                    )
                    return
                  }
                  case "vault-delete": {
                    // Remove a registry row (and optionally the underlying
                    // credential). No sensitive values in this frame.
                    if (vaultService === null) return
                    const vsvc = vaultService
                    const delReqId = String(
                      (frame as { requestId?: unknown }).requestId ?? "",
                    )
                    if (
                      typeof frame.id !== "string" ||
                      frame.id.trim().length === 0
                    ) {
                      send(ws, {
                        type: "vault-status",
                        requestId: delReqId,
                        ok: false,
                        message: "malformed vault-delete frame",
                      })
                      return
                    }
                    yield* Effect.promise(async () => {
                      const res = await vsvc.remove(frame)
                      send(ws, {
                        type: "vault-status",
                        requestId: delReqId,
                        ok: res.ok,
                        message: res.message,
                      })
                      return res.ok
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.sync(() => {
                          send(ws, {
                            type: "vault-status",
                            requestId: delReqId,
                            ok: false,
                            message: failureMessage(cause),
                          })
                          return false
                        }),
                      ),
                      Effect.flatMap((ok) =>
                        ok
                          ? Effect.gen(function* () {
                              const sockets = yield* Ref.get(activeSockets)
                              yield* pushVaultList(vsvc, sockets)
                            })
                          : Effect.void,
                      ),
                    )
                    return
                  }
                  case "vault-sync-config": {
                    // Configure 1Password two-way sync (slice V3). No secret
                    // values in this frame (tokens live in their own storage).
                    if (vaultService === null) return
                    const vsvc = vaultService
                    const syncReqId = String(
                      (frame as { requestId?: unknown }).requestId ?? "",
                    )
                    if (
                      typeof frame.enabled !== "boolean" ||
                      (frame.opLabel !== undefined &&
                        typeof frame.opLabel !== "string") ||
                      (frame.opVault !== undefined &&
                        typeof frame.opVault !== "string") ||
                      (frame.pollSeconds !== undefined &&
                        (typeof frame.pollSeconds !== "number" ||
                          !Number.isFinite(frame.pollSeconds)))
                    ) {
                      send(ws, {
                        type: "vault-status",
                        requestId: syncReqId,
                        ok: false,
                        message: "malformed vault-sync-config frame",
                      })
                      return
                    }
                    yield* Effect.promise(async () => {
                      const res = await vsvc.setSyncConfig(frame)
                      send(ws, {
                        type: "vault-status",
                        requestId: syncReqId,
                        ok: res.ok,
                        message: res.message,
                      })
                      return res.ok
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.sync(() => {
                          send(ws, {
                            type: "vault-status",
                            requestId: syncReqId,
                            ok: false,
                            message: failureMessage(cause),
                          })
                          return false
                        }),
                      ),
                      Effect.flatMap((ok) =>
                        ok
                          ? Effect.gen(function* () {
                              const sockets = yield* Ref.get(activeSockets)
                              yield* pushVaultList(vsvc, sockets)
                            })
                          : Effect.void,
                      ),
                    )
                    return
                  }
                  case "vault-import": {
                    // Bulk Apple Passwords CSV import (slice V3). The frame
                    // carries sensitive `password` values in each item — log
                    // ONLY type + requestId. Server enforces ≤20 items/frame.
                    if (vaultService === null) return
                    const vsvc = vaultService
                    const importReqId = String(
                      (frame as { requestId?: unknown }).requestId ?? "",
                    )
                    // Read items ONCE via the unknown accessor; Array.isArray
                    // narrows without the ReadonlyArray→mutable cast (TS2352).
                    const importItems = (frame as { readonly items?: unknown }).items
                    if (!Array.isArray(importItems)) {
                      send(ws, {
                        type: "vault-status",
                        requestId: importReqId,
                        ok: false,
                        message: "malformed vault-import frame",
                      })
                      return
                    }
                    if (importItems.length > 20) {
                      send(ws, {
                        type: "vault-status",
                        requestId: importReqId,
                        ok: false,
                        message: "vault-import: too many items (max 20 per frame)",
                      })
                      return
                    }
                    yield* Effect.promise(async () => {
                      const res = await vsvc.importItems(frame)
                      send(ws, {
                        type: "vault-status",
                        requestId: importReqId,
                        ok: res.ok,
                        message: res.message,
                      })
                      return res.ok
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.sync(() => {
                          send(ws, {
                            type: "vault-status",
                            requestId: importReqId,
                            ok: false,
                            message: failureMessage(cause),
                          })
                          return false
                        }),
                      ),
                      Effect.flatMap((ok) =>
                        ok
                          ? Effect.gen(function* () {
                              const sockets = yield* Ref.get(activeSockets)
                              yield* pushVaultList(vsvc, sockets)
                            })
                          : Effect.void,
                      ),
                    )
                    return
                  }
                  case "model-routing-save": {
                    // Model-routing settings save (PR 1). No credential values
                    // in the frame — only opaque refs and metadata. Log type +
                    // requestId only; never log providers/roleBindings content.
                    if (modelRoutingService === null) return
                    const mrSvc = modelRoutingService
                    const mrFrame = frame as import("./protocol.js").ModelRoutingSaveFrame
                    const mrReqId = mrFrame.requestId ?? ""
                    const saveResult = mrSvc.save({
                      providers: mrFrame.providers ?? [],
                      roleBindings: mrFrame.roleBindings ?? [],
                      ...(mrFrame.memoryReranker !== undefined ? { memoryReranker: mrFrame.memoryReranker } : {}),
                      ...(mrFrame.classifierEngine !== undefined ? { classifierEngine: mrFrame.classifierEngine } : {}),
                    })
                    send(ws, {
                      type: "model-routing-status",
                      requestId: mrReqId,
                      ok: saveResult.ok,
                      message: saveResult.message,
                    })
                    if (saveResult.ok) {
                      // Re-broadcast fresh list to ALL clients. Crash-guarded: a list() failure
                      // after a successful save must not kill the connection fiber or leave other
                      // clients stale — the save already succeeded and was acked.
                      yield* Effect.gen(function* () {
                        const freshList = mrSvc.list()
                        const sockets = yield* Ref.get(activeSockets)
                        for (const sock of sockets) {
                          send(sock, freshList)
                        }
                      }).pipe(Effect.catchCause(() => Effect.void))
                      // Schedule restart so the resolver feeds the engine.
                      mrSvc.scheduleRestart?.()
                    }
                    return
                  }
                  default: {
                    // Unknown/unrecognized frame type. Surface it instead of
                    // dropping silently: a client sending a mistyped frame
                    // (e.g. "subscribe-thread" instead of "subscribe") would
                    // otherwise hang with no signal on either side. We log and
                    // ignore — no error frame is sent back (no generic
                    // malformed-frame reply type, and echoing could DoS-amplify
                    // a buggy client). `frame` is narrowed to `never` here by
                    // the exhaustive union, so read the type via a cast.
                    const unknownType = (frame as { readonly type?: unknown }).type
                    console.error(
                      `[ui-ws] ignoring unknown client frame type: ${String(unknownType)}`,
                    )
                    return
                  }
                }
              })

            // Terminal defect logger (permanent safety net). The message
            // handler is forked detached, so ANY failure or defect it
            // produces — e.g. an Effect.orDie in a service call — would
            // otherwise be dropped silently with no log and no client
            // signal (this is exactly what hid the new-thread hang). Logging
            // the full cause here guarantees every handler defect is visible
            // in the server logs. Individual cases (e.g. `new-thread`) are
            // additionally expected to catch their own failures and send the
            // client a typed error frame; this logger is the backstop for any
            // they miss.
            Effect.runForkWith(runtime)(
              handle().pipe(
                Effect.tapCause((c) =>
                  Effect.sync(() =>
                    console.error("[ui-ws] handler defect:", Cause.pretty(c)),
                  ),
                ),
              ),
            )
          })
        }

        // Wire ws close → resolve the close deferred. The setup pty is torn
        // down by the connection-scope finalizer above (covers all paths).
        ws.on("close", () => {
          Effect.runFork(Deferred.succeed(closed, void 0))
        })
        ws.on("error", () => {
          try {
            ws.close()
          } catch {
            // ignore
          }
        })

        // Run forwarder + pinger until the ws closes (or forwarder dies).
        yield* Effect.race(
          forwarder,
          Effect.race(pinger, Deferred.await(closed)),
        ).pipe(Effect.catchCause(() => Effect.void))
      })

    const runFork = Effect.runForkWith(runtime)
    wss.on("connection", (ws) => {
      const fiber = runFork(Effect.scoped(handleConnection(ws)))
      const typed = fiber as Fiber.Fiber<unknown, unknown>
      runFork(Ref.update(activeFibers, (xs) => [...xs, typed]))
      // Remove from activeFibers when the fiber finishes (natural close,
      // forwarder error, etc.) — otherwise long-lived servers leak completed
      // fiber references in the Ref (auditor finding).
      fiber.addObserver(() => {
        runFork(Ref.update(activeFibers, (xs) => xs.filter((x) => x !== typed)))
      })
    })

    // Listen.
    yield* Effect.callback<void, Error>((resume) => {
      const onError = (err: Error) => resume(Effect.fail(err))
      httpServer.once("error", onError)
      httpServer.listen(port, host, () => {
        httpServer.removeListener("error", onError)
        resume(Effect.void)
      })
    })

    const addr = httpServer.address()
    const resolvedPort =
      typeof addr === "object" && addr !== null ? addr.port : port

    // Finalizer: close all sockets, close ws server, close http server.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const sockets = yield* Ref.get(activeSockets)
        for (const s of sockets) {
          try {
            send(s, { type: "bye", reason: "server-shutdown" })
            s.close()
          } catch {
            // ignore
          }
        }
        const fibers = yield* Ref.get(activeFibers)
        yield* Fiber.interruptAll(fibers)
        yield* Effect.callback<void>((resume) => {
          wss.close(() => resume(Effect.void))
        })
        // Force-close all tracked connections before calling httpServer.close().
        // Bun issue #14946: after WebSocket upgrades, httpServer.close(cb) may
        // never fire its callback if lingering TCP sockets remain tracked.
        // closeAllConnections() (Node 18.2+ / Bun compat) destroys them so the
        // callback fires promptly.
        try { (httpServer as { closeAllConnections?: () => void }).closeAllConnections?.() } catch { /* not critical */ }
        yield* Effect.callback<void>((resume) => {
          // Safety-valve: resolve after 500ms even if the callback never fires
          // (Bun #14946 in environments that don't support closeAllConnections).
          const t = setTimeout(() => resume(Effect.void), 500)
          httpServer.close(() => {
            clearTimeout(t)
            resume(Effect.void)
          })
        })
      }),
    )

    return { port: resolvedPort, host } satisfies UIWebSocketServerHandle
  })

/**
 * Layer form: provides nothing (caller consumes the handle directly via
 * the Effect). Most users will call startUIWebSocketServer in a scoped
 * program; the Layer below is for cases where you want it as a managed
 * resource composed with other layers.
 */
export const UIWebSocketServerLayer = (
  config: UIWebSocketServerConfig,
): Layer.Layer<never, Error, UIService> =>
  Layer.effectDiscard(startUIWebSocketServer(config).pipe(Effect.asVoid))
