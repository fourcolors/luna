/**
 * FakeWebSocket.ts — a scriptable, deterministic stand-in for the browser
 * WebSocket constructor, built for the Moon (apps/ui-moon-tauri) WS-contract
 * test harness (task #45 of the Moon stability-audit batch).
 *
 * Promoted out of test/moon-vendor.test.ts's inline `MockWebSocket` (which
 * only covered vendor/moon-ws.js's generic createClient()) into a shared,
 * reusable helper so the REST of the WebSocket-related fixes in the batch
 * (#41-43, #46-48: first-message-vanish race, cross-thread frame bleed,
 * panels never reconnecting, reconnect backoff flap storms, no unsubscribe
 * on thread switch, ...) can drive the exact same fake against the code
 * they're touching (frontend/chat.html's WebSocketEngine, vendor/moon-ws.js's
 * createClient, or anything else that does `new WebSocket(url)`).
 *
 * Usage:
 *   vi.stubGlobal('WebSocket', FakeWebSocket)
 *   FakeWebSocket.reset()               // clear instances between tests
 *   engineUnderTest.connect()           // production code does `new WebSocket(...)`
 *   const sock = FakeWebSocket.latest()
 *   sock.simulateOpen()
 *   sock.injectServerMessage({ type: 'hello', protocolVersion: 2 })
 *   sock.simulateDrop()                 // mid-stream close, no client-initiated close()
 *   vi.advanceTimersByTime(1000)        // let scheduleReconnect's timer fire
 *
 * Design notes:
 *  - `close()` mimics the DOM WebSocket contract: send() while CONNECTING
 *    throws (InvalidStateError-equivalent), send() while CLOSING/CLOSED is a
 *    silent no-op (per spec — data is discarded, no exception), and a client
 *    -initiated close() transitions CLOSING->CLOSED before firing 'close'.
 *  - `simulateMessage()` / `injectServerMessage()` require OPEN and throw
 *    otherwise: a real socket never delivers a message while CONNECTING or
 *    after close, and silently delivering one let tests pass against frames
 *    the production engine could never receive. `close()` from CONNECTING
 *    fires 'close' with `wasClean: false` (a connection that never opened
 *    is never a clean close); from OPEN it keeps `wasClean: code === 1000`.
 *  - `simulateDrop()` is deliberately distinct from `close()`: a network
 *    drop / server-initiated teardown goes straight from OPEN to CLOSED
 *    without ever visiting CLOSING, and always fires with `wasClean: false`
 *    — this is the shape production reconnect logic (chat.html's
 *    WebSocketEngine.scheduleReconnect) is actually built to react to.
 *  - All instances are tracked on the static `instances` array so test code
 *    (or the FakeWebSocket helpers themselves) can find "the socket the
 *    engine most recently created" after a reconnect — mirroring how the
 *    real WebSocket constructor is called fresh on every connect().
 */

type Listener = (evt: any) => void

export class FakeWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3

  // INSTANCE copies of the readyState constants. The DOM puts these on
  // WebSocket.prototype as well as the constructor, so `sock.OPEN` is valid on
  // a real socket - and real code relies on it. LunaWsAdapter.sendFrame guards
  // with `this.#ws.readyState === this.#ws.OPEN`, so a fake carrying only the
  // STATIC constants makes that comparison `1 === undefined`, and the adapter
  // SILENTLY DROPS EVERY FRAME IT IS ASKED TO SEND.
  //
  // That is not hypothetical: it is why PoolEngine's subscribe never reached
  // the wire in pool-engine-contract.test.ts while `send()` was demonstrably
  // called with the right frame. Any adapter-driven suite would have hit the
  // same wall and concluded, wrongly, that the engine does not send.
  readonly CONNECTING = 0
  readonly OPEN = 1
  readonly CLOSING = 2
  readonly CLOSED = 3

  /** Every FakeWebSocket ever constructed since the last reset(). */
  static instances: FakeWebSocket[] = []

  readonly url: string
  readonly protocols?: string | string[]
  readyState: number = FakeWebSocket.CONNECTING

  // DOM `on*` property handlers. A real WebSocket delivers events to these
  // exactly like to addEventListener listeners, and production code relies
  // on them (hubEngines.ts's testConnection assigns sock.onmessage /
  // sock.onclose). Until now dispatch() only invoked addEventListener
  // listeners, so an assigned on* handler silently never fired.
  onopen: ((evt: any) => void) | null = null
  onmessage: ((evt: any) => void) | null = null
  onclose: ((evt: any) => void) | null = null
  onerror: ((evt: any) => void) | null = null

  private listeners: Record<string, Listener[]> = {}
  private sentRaw: string[] = []

  constructor(url: string, protocols?: string | string[]) {
    this.url = url
    // Assigned only when present: the field is optional and the project runs
    // exactOptionalPropertyTypes, so writing an explicit `undefined` is a
    // different thing from leaving it unset.
    if (protocols !== undefined) this.protocols = protocols
    FakeWebSocket.instances.push(this)
  }

  // ── DOM WebSocket surface ────────────────────────────────────────────────

  addEventListener(type: string, fn: Listener): void {
    // The DOM dedupes identical (type, listener) registrations; without
    // this, code that registers the same handler twice (e.g. on every
    // reconnect) fires twice per event here but once in production.
    const list = (this.listeners[type] ||= [])
    if (!list.includes(fn)) list.push(fn)
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn)
  }

  send(data: string): void {
    if (this.readyState === FakeWebSocket.CONNECTING) {
      throw new DOMException(
        "Failed to execute 'send' on 'WebSocket': still in CONNECTING state.",
        'InvalidStateError',
      )
    }
    if (this.readyState === FakeWebSocket.CLOSING || this.readyState === FakeWebSocket.CLOSED) {
      // Per spec: data is silently discarded, no throw.
      return
    }
    this.sentRaw.push(data)
  }

  /** Client-initiated close — goes through CLOSING before CLOSED. */
  close(code = 1000, reason = ''): void {
    if (this.readyState === FakeWebSocket.CLOSED) return
    // A close before the connection ever opened is a failed connection,
    // never a clean close — per spec wasClean is false (mirrors
    // simulateDrop's wasClean: false).
    const wasClean =
      this.readyState !== FakeWebSocket.CONNECTING && code === 1000
    this.readyState = FakeWebSocket.CLOSING
    this.readyState = FakeWebSocket.CLOSED
    this.dispatch('close', { code, reason, wasClean })
  }

  // ── Low-level scripting escape hatch (kept for parity with the inline
  //    MockWebSocket this replaces) ────────────────────────────────────────

  /** Fire an arbitrary event type/payload without any state transition. */
  fire(type: string, evt: any = {}): void {
    this.dispatch(type, evt)
  }

  // ── Contract-shaped scripting API — the surface follow-on WS fixes drive ──

  /**
   * Transition CONNECTING -> OPEN and fire 'open'. No-op if already OPEN.
   * Throws on CLOSED/CLOSING: a real WebSocket never reopens — a fresh
   * instance is required — so silently re-opening a dead socket would
   * resurrect it and let a test pass against 'open' events production
   * code could never receive (the same false-pass shape simulateFlap's
   * fresh-socket guard exists to prevent).
   */
  simulateOpen(): void {
    if (this.readyState === FakeWebSocket.OPEN) return
    if (this.readyState !== FakeWebSocket.CONNECTING) {
      throw new Error(
        `FakeWebSocket.simulateOpen: socket is not CONNECTING (readyState=${this.readyState}) — a closed socket cannot reopen`,
      )
    }
    this.readyState = FakeWebSocket.OPEN
    this.dispatch('open', {})
  }

  /** Fire a 'message' event. Accepts a pre-serialized string or a value to JSON.stringify. */
  simulateMessage(data: unknown): void {
    // A real socket never delivers a message while CONNECTING or after
    // close; fail loudly instead of letting a test pass against a frame
    // the production engine could never receive.
    if (this.readyState !== FakeWebSocket.OPEN) {
      throw new Error(
        `FakeWebSocket.simulateMessage: socket is not OPEN (readyState=${this.readyState})`,
      )
    }
    const payload = typeof data === 'string' ? data : JSON.stringify(data)
    this.dispatch('message', { data: payload })
  }

  /** Alias for simulateMessage with an object — reads better at call sites that inject server frames. */
  injectServerMessage(frame: Record<string, unknown>): void {
    this.simulateMessage(frame)
  }

  /**
   * Mid-stream drop: OPEN -> CLOSED directly (no CLOSING), `wasClean: false`.
   * This is the shape a real network drop / server-killed-connection takes,
   * and is what scheduleReconnect-style production code is written against.
   */
  simulateDrop(code = 1006, reason = 'simulated drop'): void {
    // A real socket fires 'close' exactly once. Dropping an already-CLOSED
    // socket (the classic shape: a reconnect test drops latest() again
    // because the engine never minted a fresh socket) must fail loudly
    // instead of running close hooks a second time and false-passing.
    // CONNECTING is allowed: a connection that fails before open still
    // ends in a close event.
    if (this.readyState === FakeWebSocket.CLOSED) {
      throw new Error(
        `FakeWebSocket.simulateDrop: socket is already CLOSED (readyState=${this.readyState}) — a real socket fires close exactly once`,
      )
    }
    this.readyState = FakeWebSocket.CLOSED
    this.dispatch('close', { code, reason, wasClean: false })
  }

  /** Fire a transport error without necessarily closing (mirrors a real 'error' event, which precedes 'close' but is not itself terminal). */
  simulateError(message = 'simulated transport error'): void {
    // 'error' precedes 'close' on a real socket; it never follows it.
    if (this.readyState === FakeWebSocket.CLOSED) {
      throw new Error(
        `FakeWebSocket.simulateError: socket is already CLOSED (readyState=${this.readyState}) — error precedes close, never follows it`,
      )
    }
    this.dispatch('error', { message })
  }

  /** Every frame sent over this socket, JSON-parsed (falls back to the raw string if parsing fails). */
  getSentMessages(): any[] {
    return this.sentRaw.map((raw) => {
      try {
        return JSON.parse(raw)
      } catch {
        return raw
      }
    })
  }

  /** The raw (unparsed) strings passed to send(). */
  getRawSent(): string[] {
    return this.sentRaw.slice()
  }

  private dispatch(type: string, evt: any): void {
    // Snapshot the `on*` handler up front, like the `.slice()` below
    // snapshots the listeners: a handler assigned mid-dispatch (by a
    // listener, or by the `on*` handler itself) must not fire for the
    // event currently being dispatched — that is the DOM's rule, and the
    // two registration halves of this fake should not disagree about it.
    const handler = (this as unknown as Record<string, unknown>)[`on${type}`]
    // DOM dispatch isolates listener exceptions: one throwing listener
    // does not block later listeners or the on* handler. Collect errors
    // and surface the first only after every handler has run, so the
    // failure stays visible to the test without stranding handlers
    // (e.g. a secret-wipe close hook registered after a throwing one).
    const errors: unknown[] = []
    for (const fn of (this.listeners[type] || []).slice()) {
      try {
        fn.call(this, evt)
      } catch (err) {
        errors.push(err)
      }
    }
    // The `on*` property handler fires after the addEventListener
    // listeners, matching the DOM order when the property was assigned
    // after the listeners were registered (the usual shape: listeners at
    // engine construction, on* assigned by the code under test).
    // Both halves are invoked with the socket as `this`, like the DOM:
    // a `function` handler that reads `this` must see the socket, not
    // `undefined` (a bare call in a strict-mode module).
    if (typeof handler === "function") {
      try {
        ;(handler as (evt: any) => void).call(this, evt)
      } catch (err) {
        errors.push(err)
      }
    }
    if (errors.length > 0) throw errors[0]
  }

  // ── Static helpers ───────────────────────────────────────────────────────

  /** Clear the instance registry. Call in beforeEach/afterEach. */
  static reset(): void {
    FakeWebSocket.instances = []
  }

  /** The most recently constructed instance — "the socket the engine under test just opened". */
  static latest(): FakeWebSocket | undefined {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  }

  /**
   * Drive `n` rapid open -> mid-stream-drop cycles ("flap"), advancing the
   * production code's own reconnect timer between each cycle via `advance`
   * so the engine under test has a chance to construct its NEXT socket
   * before the following flap. Throws if no socket exists to flap (i.e. the
   * engine never called `new WebSocket(...)` — connect() was never invoked,
   * or a previous reconnect never fired). It also throws if the latest
   * socket is the same instance the previous iteration dropped: that means
   * no reconnect happened, and flapping it again would only resurrect it
   * via simulateOpen().
   *
   * `stepMs` defaults to 20_000ms, comfortably clearing chat.html's 16s
   * exponential-backoff ceiling so each flap iteration always lands on a
   * fresh socket instance.
   */
  static simulateFlap(n: number, opts: { advance: (ms: number) => void; stepMs?: number }): void {
    const stepMs = opts.stepMs ?? 20_000
    let prev: FakeWebSocket | undefined
    for (let i = 0; i < n; i++) {
      const sock = FakeWebSocket.latest()
      if (!sock) {
        throw new Error(`FakeWebSocket.simulateFlap: no socket instance to flap on iteration ${i}`)
      }
      // A flap iteration must run on a socket the engine created for it. If
      // the latest instance is the same one the previous iteration dropped,
      // the engine never reconnected — and simulateOpen() would silently
      // resurrect that dead socket (OPEN after CLOSED, a state a real
      // WebSocket never produces), letting the flap complete as if the
      // reconnect had happened. Fail loudly instead of false-passing.
      if (prev !== undefined && sock === prev) {
        throw new Error(`FakeWebSocket.simulateFlap: no fresh socket on iteration ${i} — the engine under test did not reconnect after the previous drop`)
      }
      prev = sock
      sock.simulateOpen()
      sock.simulateDrop()
      opts.advance(stepMs)
    }
  }
}
