import type {
  AssistantDeltaFrame,
  AssistantDoneFrame,
  AssistantErrorFrame,
  HelloFrame,
  ServerFrame,
  ThreadCreatedFrame,
  ThreadSnapshotFrame,
} from "@luna/ui-shared/core"
import type {
  AttachResult,
  ChatFrame,
  ChatInput,
  ChatSession,
  ClientTransportAdapter,
  ConnectionState,
  RouteConfig,
} from "../contract.js"
import type { ServerDescriptor } from "../contract.js"
import type { TokenResolver } from "../token-resolver.js"
import { Broadcast } from "../internal/broadcast.js"
import { createFrameQueue } from "../internal/frame-queue.js"

/** WebSocket-compatible constructor signature used for testability. */
export type WsFactory = (
  url: string,
  options?: { headers?: Record<string, string> },
) => WebSocket

function defaultWsFactory(url: string): WebSocket {
  // Browser: WebSocket doesn't accept headers — use ?token= query string.
  return new WebSocket(url)
}

function synthesizeLegacyDescriptor(route: RouteConfig): ServerDescriptor {
  return {
    descriptorSchema: 1,
    generation: 0,
    issuedAt: new Date().toISOString(),
    negotiation: { agreed: 2 },
    identity: {
      name: route.routeKey,
      kind: "unknown",
      version: "unknown",
      synthesized: true,
    },
    runtimeSummary: { category: "unknown" },
    capabilities: [],
    health: { status: "normal" },
  }
}

function isHelloFrame(frame: ServerFrame): frame is HelloFrame {
  return frame.type === "hello"
}

function isThreadSnapshotFrame(frame: ServerFrame): frame is ThreadSnapshotFrame {
  return frame.type === "thread-snapshot"
}

function isAssistantDeltaFrame(frame: ServerFrame): frame is AssistantDeltaFrame {
  return frame.type === "assistant-delta"
}

function isAssistantDoneFrame(frame: ServerFrame): frame is AssistantDoneFrame {
  return frame.type === "assistant-done"
}

function isAssistantErrorFrame(frame: ServerFrame): frame is AssistantErrorFrame {
  return frame.type === "assistant-error"
}

function isThreadCreatedFrame(frame: ServerFrame): frame is ThreadCreatedFrame {
  return frame.type === "thread-created"
}

function isThreadCreateErrorFrame(
  frame: ServerFrame,
): frame is { type: "thread-create-error"; message: string } {
  return frame.type === "thread-create-error"
}

/**
 * Luna WebSocket adapter. Implements ClientTransportAdapter for
 * ws:// / wss:// routes (Luna chat-server protocol).
 *
 * The optional `wsFactory` parameter exists for testability — Node.js tests
 * inject the `ws` package's WebSocket (which supports `headers`) while the
 * browser path uses the default global WebSocket factory.
 */
export class LunaWsAdapter implements ClientTransportAdapter {
  readonly routeKey: string
  readonly transportKind = "luna-ws" as const

  readonly #route: RouteConfig
  readonly #wsFactory: WsFactory
  readonly #handshakeTimeoutMs: number

  /**
   * Optional injected resolver: turns route.tokenRef (env:/file:/op:/none) into
   * a concrete bearer token. When absent, the literal route.tokenRef is used as
   * the token (backward compat). Resolution is lazy + cached (resolve once).
   */
  readonly #tokenResolver: TokenResolver | undefined
  #resolvedToken: string | null = null

  #ws: WebSocket | null = null
  #lastAttach: AttachResult | null = null
  #disposed = false
  // Single-flight attach: concurrent attach() callers share one dial.
  // Without this, two dials race on #ws/#helloReject: the first socket's
  // hello is ignored as "superseded", its handshake timeout then closes
  // the SECOND (healthy) socket, and the first socket leaks open.
  #attachInFlight: Promise<AttachResult> | null = null

  readonly #descriptorBroadcast = new Broadcast<AttachResult>()
  readonly #connectionBroadcast = new Broadcast<ConnectionState>()

  // Synchronous callback sets for raw frame and connection state subscriptions.
  readonly #frameCallbacks = new Set<(frame: ServerFrame) => void>()
  readonly #stateCallbacks = new Set<(state: ConnectionState) => void>()

  // Set by #connectWs so dispose() can abort an in-flight connect.
  #helloReject: ((err: Error) => void) | null = null

  #pendingNewThread: {
    resolve: (threadId: string) => void
    reject: (err: Error) => void
  } | null = null

  // Session map — initialized before dispatchToSessions is ever called.
  readonly #sessions = new Map<string, SessionEntry>()
  // Monotonic per-adapter session sequence: session ids must be unique per
  // session, and Date.now() alone is not — two openSession() calls for the
  // same thread in the same millisecond computed the same id, so the second
  // entry overwrote the first in #sessions (the first session then never
  // received frames, and closing it deleted the live session's entry too).
  #sessionSeq = 0

  // Reconnect state
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null
  #reconnectAttempts = 0
  static readonly #MAX_RECONNECT_ATTEMPTS = 6
  static readonly #BASE_RECONNECT_MS = 500
  static readonly #MAX_RECONNECT_MS = 15_000
  /** Default random spread added to each reconnect delay, in ms. Production
   *  default; see the `jitterMs` option for why it is overridable. */
  static readonly #RECONNECT_JITTER_MS = 200

  readonly #maxReconnectAttempts: number
  readonly #baseReconnectMs: number
  readonly #maxReconnectMs: number
  readonly #jitterMs: number

  constructor(
    route: RouteConfig,
    wsFactory?: WsFactory,
    /** Timeout in ms before handshake is considered failed. Default: 10_000. */
    handshakeTimeoutMs = 10_000,
    /**
     * For tests: override reconnect timing constants.
     *
     * `jitterMs` caps the random spread added to each computed delay
     * (default 200). It exists because the spread is CORRECT in production -
     * it is what stops every client reconnecting in lockstep after a server
     * restart - but it makes the schedule non-deterministic, so a test cannot
     * pin an exact backoff sequence while it is on. Setting `jitterMs: 0`
     * makes the schedule exactly `min(baseMs * 2^n, maxMs)`.
     *
     * This matters beyond tests: stack23 S18b promotes the pooled engine to
     * default, and Moon's connection contract pins an exact reconnect
     * sequence. Without this knob that pin would have to be loosened to a
     * range on the highest-risk surface in the app, which trades gate
     * precision for a default nobody chose.
     */
    reconnectOpts?: { maxAttempts?: number; baseMs?: number; maxMs?: number; jitterMs?: number },
    /**
     * Optional resolver for route.tokenRef → bearer token. When omitted, the
     * literal route.tokenRef is used (backward compat). Resolved lazily, once.
     */
    tokenResolver?: TokenResolver,
  ) {
    this.routeKey = route.routeKey
    this.#route = route
    this.#wsFactory = wsFactory ?? defaultWsFactory
    this.#handshakeTimeoutMs = handshakeTimeoutMs
    this.#maxReconnectAttempts = reconnectOpts?.maxAttempts ?? LunaWsAdapter.#MAX_RECONNECT_ATTEMPTS
    this.#baseReconnectMs = reconnectOpts?.baseMs ?? LunaWsAdapter.#BASE_RECONNECT_MS
    this.#maxReconnectMs = reconnectOpts?.maxMs ?? LunaWsAdapter.#MAX_RECONNECT_MS
    this.#jitterMs = reconnectOpts?.jitterMs ?? LunaWsAdapter.#RECONNECT_JITTER_MS
    this.#tokenResolver = tokenResolver
  }

  /**
   * Resolve the bearer token for this route, lazily and cached. If a resolver
   * was injected, it is used (only for this route). Otherwise the literal
   * route.tokenRef is returned unchanged (backward compat). The resolved token
   * is held in memory only — never logged, never written back to disk.
   */
  async #resolveToken(): Promise<string> {
    if (this.#resolvedToken !== null) return this.#resolvedToken
    const token = this.#tokenResolver
      ? await this.#tokenResolver(this.#route.tokenRef)
      : this.#route.tokenRef
    this.#resolvedToken = token
    return token
  }

  /**
   * Append the resolved bearer token to `url` as a `token` query param -
   * mirrors moon-protocol.js's buildWsUrl EXACTLY, including its falsy-token
   * short-circuit (F3, opus review on plan Step 1b): a route whose tokenRef
   * is "none" resolves to "" (connection.rs's resolve_route_token - the ONE
   * intentional empty result, per packages/ui-transport/src/token-resolver.ts's
   * doc comment), and that empty token must dial a URL with NO token
   * parameter at all - not `?token=` with an empty value. The two builders
   * must never diverge: a consumer reading buildWsUrl's documented contract
   * elsewhere in the app must see the SAME wire shape this adapter produces.
   */
  #tokenizeUrl(url: string, token: string): string {
    if (!token) return url
    const sep = url.includes("?") ? "&" : "?"
    return `${url}${sep}token=${encodeURIComponent(token)}`
  }

  /**
   * Register a callback to receive ALL raw server frames (including hello).
   * Returns an unsubscribe function. Safe to call before attach().
   *
   * MUTUALLY EXCLUSIVE with openSession: both paths receive every post-hello
   * frame, so a consumer using both will process each frame twice. Use one
   * or the other on a single adapter instance — not both.
   */
  subscribeFrames(cb: (frame: ServerFrame) => void): () => void {
    this.#frameCallbacks.add(cb)
    return () => this.#frameCallbacks.delete(cb)
  }

  /**
   * Register a callback for connection state transitions.
   * Returns an unsubscribe function.
   */
  subscribeConnection(cb: (state: ConnectionState) => void): () => void {
    this.#stateCallbacks.add(cb)
    return () => this.#stateCallbacks.delete(cb)
  }

  /**
   * Send a raw client frame to the server as JSON.
   * Drops silently if the socket is not currently open.
   */
  sendFrame(frame: unknown): void {
    if (this.#ws && this.#ws.readyState === this.#ws.OPEN) {
      this.#ws.send(JSON.stringify(frame))
    }
  }

  attach(): Promise<AttachResult> {
    if (this.#attachInFlight) return this.#attachInFlight
    const attempt = this.#attachOnce()
    this.#attachInFlight = attempt
    const clear = () => {
      if (this.#attachInFlight === attempt) this.#attachInFlight = null
    }
    attempt.then(clear, clear)
    return attempt
  }

  async #attachOnce(): Promise<AttachResult> {
    if (this.#disposed) throw new Error(`LunaWsAdapter(${this.routeKey}): disposed`)

    const url = this.#route.endpoints[0]
    if (!url) throw new Error(`LunaWsAdapter(${this.routeKey}): no endpoints configured`)

    // If already attached and socket is still open, return cached result.
    if (this.#lastAttach && this.#ws && this.#ws.readyState === this.#ws.OPEN) {
      return this.#lastAttach
    }

    // A manual attach supersedes any pending auto-reconnect: left armed,
    // the timer fires mid-attach (or after it succeeds), nulls #ws without
    // closing the live socket, and dials a duplicate connection.
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }

    this.#publishConnectionState({ status: "connecting" })

    // Resolve the bearer token BEFORE dialing. If an injected resolver rejects
    // (op:// fail-closed, env unset, Tauri command error), fail closed: no
    // empty/garbage token ever reaches the wire (the tokenized URL is never
    // built). We additionally transition the connection stream to a terminal
    // "down" state so a consumer subscribed SOLELY to `connection` does not see
    // it pinned at "connecting" — then re-throw to preserve the rejected-attach
    // contract that hosts already await.
    let token: string
    try {
      token = await this.#resolveToken()
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      this.#publishConnectionState({ status: "down", reason })
      throw err
    }
    const tokenizedUrl = this.#tokenizeUrl(url, token)

    const result = await this.#connectWs(tokenizedUrl)
    // A successful (re-)attach restarts the reconnect budget: the counter is
    // only reset by a successful auto-reconnect (#doReconnect), so without
    // this a manual attach after the budget was exhausted leaves the counter
    // at max and the next transient drop goes straight to `down` with no
    // retry — the adapter can never auto-reconnect again until restart.
    this.#reconnectAttempts = 0
    this.#lastAttach = result
    this.#publishConnectionState({ status: "ready" })
    this.#descriptorBroadcast.publish(result)
    return result
  }

  async describe(): Promise<AttachResult> {
    if (this.#lastAttach) return this.#lastAttach
    return this.attach()
  }

  get descriptorChanges(): AsyncIterable<AttachResult> {
    return { [Symbol.asyncIterator]: () => this.#descriptorBroadcast.subscribe() }
  }

  get connection(): AsyncIterable<ConnectionState> {
    return { [Symbol.asyncIterator]: () => this.#connectionBroadcast.subscribe() }
  }

  async openSession(opts: { readonly threadId?: string; readonly model?: string }): Promise<ChatSession> {
    if (!this.#lastAttach) await this.attach()
    const ws = this.#ws
    if (!ws) throw new Error(`LunaWsAdapter(${this.routeKey}): no active connection`)

    // If no threadId, use new-thread protocol to get a real thread ID.
    let threadId: string
    if (opts.threadId) {
      threadId = opts.threadId
    } else {
      threadId = await this.#createNewThread(ws, opts.model)
    }

    const sessionId = `${threadId}-${Date.now()}-${this.#sessionSeq++}`

    // Subscribe to this thread on the server.
    const subscribeFrame = { type: "subscribe", threadId }
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(subscribeFrame))
    }

    // Per-session async queue — same pattern as HermesHttpSseAdapter
    const { push, drainClose, messages } = createFrameQueue()

    const sessionEntry: SessionEntry = {
      threadId,
      push,
      close: drainClose,
    }
    this.#sessions.set(sessionId, sessionEntry)

    const adapter = this
    const session: ChatSession = {
      threadId,
      messages,
      async send(input: ChatInput) {
        // Read the LIVE socket, not the one captured at openSession() time:
        // after a reconnect this.#ws is a new socket and the captured one is
        // closed, so a captured reference would send() into a dead socket forever.
        const live = adapter.#ws
        if (!live || live.readyState !== live.OPEN) {
          throw new Error("Cannot send: connection not open")
        }
        live.send(JSON.stringify({ type: "user-message", threadId, text: input.text }))
      },
      async stop() {
        const live = adapter.#ws
        if (live && live.readyState === live.OPEN) {
          live.send(JSON.stringify({ type: "interrupt", threadId }))
        }
      },
      close() {
        drainClose()
        const live = adapter.#ws
        if (live && live.readyState === live.OPEN) {
          live.send(JSON.stringify({ type: "unsubscribe", threadId }))
        }
        adapter.#sessions.delete(sessionId)
      },
    }

    return session
  }

  async dispose(): Promise<void> {
    this.#disposed = true

    // Cancel any pending reconnect timer.
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }

    // Terminate all broadcast subscribers cleanly.
    this.#descriptorBroadcast.close()
    this.#connectionBroadcast.close()

    // Clear synchronous callback sets.
    this.#frameCallbacks.clear()
    this.#stateCallbacks.clear()

    // Reject any in-flight hello promise.
    if (this.#helloReject) {
      this.#helloReject(new Error(`LunaWsAdapter(${this.routeKey}): disposed`))
      this.#helloReject = null
    }

    // Reject any pending new-thread creation.
    if (this.#pendingNewThread) {
      this.#pendingNewThread.reject(new Error(`LunaWsAdapter(${this.routeKey}): disposed`))
      this.#pendingNewThread = null
    }

    // Close all session message iterables cleanly.
    for (const [, entry] of this.#sessions) {
      entry.close()
    }
    this.#sessions.clear()

    // Close the socket.
    if (this.#ws) {
      try { this.#ws.close() } catch { /* ignore */ }
      this.#ws = null
    }
  }

  // ── private helpers ──────────────────────────────────────────────────────

  /** Publish a connection state to the broadcast AND all sync callbacks. */
  #publishConnectionState(state: ConnectionState): void {
    this.#connectionBroadcast.publish(state)
    for (const cb of this.#stateCallbacks) cb(state)
  }

  /**
   * Creates a WebSocket, wires up event handlers, and returns a Promise that
   * resolves with the AttachResult on hello or rejects on close-before-hello /
   * timeout. Also handles post-hello drops by scheduling a reconnect.
   */
  #connectWs(tokenizedUrl: string): Promise<AttachResult> {
    return new Promise<AttachResult>((resolve, reject) => {
      let settled = false

      // Expose reject so dispose() can abort an in-flight connect.
      this.#helloReject = (err: Error) => {
        if (settled) return
        settled = true
        this.#helloReject = null
        reject(err)
      }

      const timeout = setTimeout(() => {
        if (settled) return
        settled = true
        this.#helloReject = null
        if (this.#ws) {
          try { this.#ws.close() } catch { /* ignore */ }
          this.#ws = null
        }
        this.#publishConnectionState({ status: "handshake-timeout" })
        reject(new Error(`LunaWsAdapter(${this.routeKey}): handshake timeout after 10s`))
      }, this.#handshakeTimeoutMs)

      let ws: WebSocket
      try {
        ws = this.#wsFactory(tokenizedUrl)
      } catch (e) {
        settled = true
        this.#helloReject = null
        clearTimeout(timeout)
        reject(e instanceof Error ? e : new Error(String(e)))
        return
      }

      this.#ws = ws

      ws.addEventListener("open", () => {
        // Socket is open but waiting for hello — "connecting" already emitted.
      })

      // The most recent socket 'error' payload, kept for the close handler so
      // a pre-hello rejection can carry the real cause (ECONNREFUSED, ECONNRESET,
      // "Unexpected server response: 426", ...) instead of a bare 1006.
      let lastSocketError: unknown

      ws.addEventListener("message", (ev) => {
        // Guard: ignore events from a superseded socket (after #doReconnect nulls #ws
        // and opens a fresh one). Without this, a late close re-fire on a dead socket
        // could call #scheduleReconnect() a second time.
        if (this.#ws !== ws) return
        let frame: ServerFrame
        try {
          frame = JSON.parse(String((ev as MessageEvent).data)) as ServerFrame
        } catch { return }

        // Notify all raw-frame subscribers synchronously (ALL frames, incl. hello).
        for (const cb of this.#frameCallbacks) cb(frame)

        if (!settled && isHelloFrame(frame)) {
          settled = true
          this.#helloReject = null
          clearTimeout(timeout)

          if (frame.descriptor) {
            // Server emitted a descriptor — normal path.
            resolve({ descriptor: frame.descriptor, origin: "server-emitted" as const })
            return
          }

          // No descriptor from server. Check if route is pinned.
          const isPinned =
            this.#route.expect != null &&
            Object.values(this.#route.expect).some((v) => v != null && v !== "")

          if (isPinned) {
            // PINNED route answered without a descriptor — downgrade attack / wrong server.
            const reason = `pinned route '${this.routeKey}' answered without a descriptor — refusing downgrade`
            this.#publishConnectionState({ status: "identity-failed", reason })
            ws.close(1008, "identity-failed")
            reject(new Error(`LunaWsAdapter(${this.routeKey}): ${reason}`))
            return
          }

          // Unpinned route — synthesize legacy descriptor (backward compat).
          resolve({
            descriptor: synthesizeLegacyDescriptor(this.#route),
            origin: "synthesized-legacy" as const,
          })
          return
        }

        if (settled) {
          this.#dispatchToSessions(frame)
        }
      })

      ws.addEventListener("close", (ev) => {
        if (this.#ws !== ws) return
        const closeEv = ev as { code?: number; reason?: string }
        const code = closeEv.code ?? 0
        const reason = `code=${code} reason=${closeEv.reason ?? ""}`

        // A new-thread create in flight on this socket can never be answered
        // now — reject it so openSession() settles instead of hanging, and
        // clear the gate so a later create is not rejected as concurrent.
        // (Pending cannot exist before hello — new-thread is only sent after
        // attach — but rejecting here covers both branches uniformly.)
        this.#rejectPendingNewThread(
          `socket closed while creating thread (${reason})`,
        )

        if (!settled) {
          // Close before hello — reject the connect promise.
          settled = true
          this.#helloReject = null
          clearTimeout(timeout)

          if (code === 1008) {
            this.#publishConnectionState({ status: "auth-failed", reason })
          } else {
            this.#publishConnectionState({ status: "down", reason })
          }
          const errDetail = lastSocketError instanceof Error
            ? ` | socket error: ${lastSocketError.message}`
            : ""
          reject(new Error(`LunaWsAdapter(${this.routeKey}): socket closed before hello (${reason})${errDetail}`))
          return
        }

        // Post-hello close.
        if (this.#disposed) return

        if (code === 1008) {
          // Auth failure is terminal — no reconnect.
          this.#publishConnectionState({ status: "auth-failed", reason })
          return
        }

        // Transient drop: start reconnect loop.
        this.#publishConnectionState({ status: "recovering", reason })
        this.#scheduleReconnect()
      })

      ws.addEventListener("error", (ev) => {
        if (this.#ws !== ws) return
        // In both browser WebSocket and the ws package, an error event is
        // always followed by a close event. Let the close handler do the
        // definitive settle so it can read the close code — but keep the
        // error payload so the rejection can report the underlying cause.
        lastSocketError = (ev as { error?: unknown }).error ?? ev
      })
    })
  }

  #scheduleReconnect(): void {
    if (this.#disposed) return
    if (this.#reconnectAttempts >= this.#maxReconnectAttempts) {
      this.#publishConnectionState({ status: "down", reason: "max reconnect attempts exceeded" })
      return
    }
    const delay =
      Math.min(
        this.#baseReconnectMs * Math.pow(2, this.#reconnectAttempts),
        this.#maxReconnectMs,
      ) + (this.#jitterMs > 0 ? Math.random() * this.#jitterMs : 0)
    this.#reconnectAttempts++
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null
      void this.#doReconnect()
    }, delay)
  }

  async #doReconnect(): Promise<void> {
    if (this.#disposed) return

    const url = this.#route.endpoints[0]
    if (!url) return

    // Reuse the cached token from the initial attach (resolved once). On the
    // off-chance it is not yet cached (defensive), resolve again.
    const token = await this.#resolveToken()
    const tokenizedUrl = this.#tokenizeUrl(url, token)

    this.#ws = null

    try {
      const result = await this.#connectWs(tokenizedUrl)
      if (this.#disposed) return
      this.#reconnectAttempts = 0
      this.#lastAttach = result
      // Re-subscribe every open session on the FRESH socket: the old socket's
      // server-side subscriptions died with it, so without this an existing
      // session goes silent after a reconnect (no snapshot, no deltas).
      // sendFrame() targets the live this.#ws that #connectWs just installed.
      for (const [, session] of this.#sessions) {
        this.sendFrame({ type: "subscribe", threadId: session.threadId })
      }
      this.#publishConnectionState({ status: "ready" })
      this.#descriptorBroadcast.publish(result)
    } catch {
      if (!this.#disposed) {
        this.#publishConnectionState({ status: "recovering" })
        this.#scheduleReconnect()
      }
    }
  }

  /**
   * Reject a pending new-thread create, if one is in flight. Called when the
   * socket closes: the create frame went out on the dead socket and no
   * thread-created can ever arrive for it, so the openSession() caller must
   * hear about it instead of hanging forever. Also clears the gate so a
   * later openSession() can create a thread instead of hitting the
   * "concurrent new-thread not supported" rejection. The create is NOT
   * re-issued after reconnect: the server may already have created the
   * thread, and the client has no id to reconcile it with — the caller
   * retries openSession() and gets a fresh thread.
   */
  #rejectPendingNewThread(reason: string): void {
    if (this.#pendingNewThread) {
      const pending = this.#pendingNewThread
      this.#pendingNewThread = null
      pending.reject(
        new Error(`LunaWsAdapter(${this.routeKey}): ${reason}`),
      )
    }
  }

  /**
   * Send new-thread and wait for thread-created / thread-create-error.
   * Passes `model` to the server only if provided.
   */
  async #createNewThread(ws: WebSocket, model?: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (this.#pendingNewThread) {
        reject(new Error(`LunaWsAdapter(${this.routeKey}): concurrent new-thread not supported`))
        return
      }
      // The socket may already be dead: a caller retrying openSession()
      // during the reconnect backoff reaches here with the closed socket
      // still cached in #ws (a fresh socket only exists after #doReconnect
      // runs). Sending on it silently drops the frame (ws package) or throws
      // (browsers), and either way the gate below would stay set with no
      // thread-created ever able to arrive — every later create then fails
      // as concurrent even after the reconnect succeeds. Fail fast instead,
      // without taking the gate, so the caller can retry once the socket
      // is back.
      if (ws.readyState !== ws.OPEN) {
        reject(new Error(`LunaWsAdapter(${this.routeKey}): cannot create thread: connection not open`))
        return
      }
      this.#pendingNewThread = { resolve, reject }
      const frame: { type: string; model?: string } = {
        type: "new-thread",
        ...(model ? { model } : {}),
      }
      try {
        ws.send(JSON.stringify(frame))
      } catch (e) {
        // send() threw before the frame went out: release the gate so the
        // next create is not rejected as concurrent, and surface the
        // failure to this caller.
        this.#pendingNewThread = null
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  // ── private session dispatch ─────────────────────────────────────────────

  #dispatchToSessions(frame: ServerFrame): void {
    // Intercept thread-created / thread-create-error for new-thread.
    if (isThreadCreatedFrame(frame)) {
      if (this.#pendingNewThread) {
        const pending = this.#pendingNewThread
        this.#pendingNewThread = null
        pending.resolve(frame.thread.id)
      }
      return
    }

    if (isThreadCreateErrorFrame(frame)) {
      if (this.#pendingNewThread) {
        const pending = this.#pendingNewThread
        this.#pendingNewThread = null
        pending.reject(new Error(`LunaWsAdapter(${this.routeKey}): thread-create-error: ${frame.message}`))
      }
      return
    }

    if (isThreadSnapshotFrame(frame)) {
      const { threadId, messages } = frame
      for (const [, session] of this.#sessions) {
        if (session.threadId === threadId) {
          session.push({
            t: "thread-snapshot",
            messages: messages.map((m) => ({
              id: m.id,
              role: m.role as "user" | "assistant" | "system",
              content: m.text,
            })),
          })
        }
      }
    } else if (isAssistantDeltaFrame(frame)) {
      const { threadId, turnId, text } = frame
      for (const [, session] of this.#sessions) {
        if (session.threadId === threadId) {
          session.push({ t: "delta", messageId: turnId, text })
        }
      }
    } else if (isAssistantDoneFrame(frame)) {
      const { threadId, turnId } = frame
      for (const [, session] of this.#sessions) {
        if (session.threadId === threadId) {
          session.push({ t: "done", messageId: turnId })
        }
      }
    } else if (isAssistantErrorFrame(frame)) {
      const { threadId, error } = frame
      for (const [, session] of this.#sessions) {
        if (session.threadId === threadId) {
          session.push({ t: "error", code: error.kind, message: error.message })
        }
      }
    }
  }
}

interface SessionEntry {
  threadId: string
  push(frame: ChatFrame): void
  close(): void
}
