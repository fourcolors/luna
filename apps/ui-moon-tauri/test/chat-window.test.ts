// @vitest-environment jsdom
//
// chat-window.test.ts - behavioral suite for frontend-react/chat.html (this
// is what actually ships - see src-tauri/tauri.conf.json's `frontendDist`;
// the superseded frontend/chat.html copy was deleted, see
// frontend-react/src/chat/chat-chrome-mount.tsx), the chat WIDGET WINDOW
// (widget-system.md Phase 4 "extraction-as-new-page").
//
// The chat-scope describes are COPIES of their moon-app.test.ts originals
// (which keep covering the hub's dormant chat code until the Phase 6
// cleanup), adapted to the chat.html harness: widget-window chrome instead
// of the moon, window-targeted voice/hub events, and the window owning the
// thread. New-here coverage: the secret-prompt engine surface, thread
// bootstrap, hello extras (buildSha/availableModels/protocol skew), window
// chrome + hub-event return channel, and the attachments composer.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  evalChatInlineScriptWithBridge,
  installSyncRequestAnimationFrame,
  loadVendorInto,
  mountChatDomFromHtml,
  readChatHtml,
} from './helpers/chat-harness'
import { FakeWebSocket } from './helpers/FakeWebSocket'

/**
 * Set the page's socket stub AND the ACTIVE engine's connected flag.
 *
 * chat.html delegates `WebSocketEngine.isConnected` to PoolEngine when the
 * pool engine is live (stack23 S18b), so assigning `State.ws` alone no longer
 * decides connectivity - it only did for the legacy engine, whose
 * isConnected() reads State.ws.readyState directly. Tests that stub a socket
 * to mean "we are online" have to say so in a way BOTH engines understand,
 * otherwise every send path silently short-circuits and the assertion that
 * fails is a missing `subscribe`, miles from the actual cause.
 *
 * The adapter stub routes frames back through the same `ws.send` the legacy
 * path uses, and stringifies exactly as chat.html does, so socket-level
 * assertions keep seeing the shape they always saw.
 */
function setWs(m: any, ws: any): void {
  m.State.ws = ws
  if (!m.PoolEngine) return
  const open = !!ws && ws.readyState === 1
  m.PoolEngine._isConnected = open
  m.PoolEngine._adapter = open && typeof ws.send === 'function'
    ? { sendFrame: (frame: unknown) => ws.send(JSON.stringify(frame)) }
    : null
  // The pool engine's watchdogs gate on its OWN generation counter rather
  // than State.connGen (see startSubscribeTimeout: `!this._gen ||
  // !this._gen.gate(myGen)` returns early). A stub that never went through
  // PoolEngine.connect() has no counter, so every watchdog would silently
  // no-op and the failure would surface as "onReattachStalled was never
  // called" rather than "this connection was never really up".
  const helper = (globalThis as any).PoolEngineHelper
  if (open && !m.PoolEngine._gen && helper?.createGenCounter) {
    m.PoolEngine._gen = helper.createGenCounter()
    m.PoolEngine._gen.bump()
  }
}

/**
 * Spy on the ACTIVE engine's `send`.
 *
 * chat.html routes all 23 call sites through `WebSocketEngine.send`, which is
 * patched to delegate to PoolEngine when the pool engine is live (stack23
 * S18b). That wrapper catches those 23 - but NOT sends made from inside an
 * engine method via `this.send`, which resolve straight to the active
 * engine's own function. `syncThread` is exactly such a caller, which is why
 * spying only on WebSocketEngine.send made 27 scenarios look like the engine
 * had stopped subscribing when it had simply stopped routing through the
 * wrapper.
 *
 * Spying on the active engine covers both paths, and keeps these tests
 * engine-agnostic so the same assertions hold whichever engine is default.
 */
function activeEngine(m: any) {
  return m.USE_POOL_ENGINE && m.PoolEngine ? m.PoolEngine : m.WebSocketEngine
}

/** Spy on a method of the ACTIVE engine - see spyOnSend's note. Engine
 *  methods invoked internally via `this.<name>` bypass the WebSocketEngine
 *  wrapper entirely, so a spy pinned to WebSocketEngine sees nothing. */
function spyOnEngine(m: any, name: string) {
  return vi.spyOn(activeEngine(m), name)
}

function spyOnSend(m: any) {
  return spyOnEngine(m, 'send')
}

describe('Luna Chat Window (chat.html) - Behavioral Tests', () => {
  let htmlContent: string
  // Window-targeted event handlers captured from getCurrentWindow().listen —
  // voice-state / voice-transcript / voice-error / hub-event / dock-group.
  let windowEventHandlers: Record<string, (e: { payload: any }) => void>
  let mockMe: any

  beforeEach(() => {
    // 0. Boot from a clean URL. A pinned window boots off ?thread=<id>;
    // resetting here keeps a pinned-boot test from leaking that param into the
    // next case (which would wrongly pin the drawer window).
    window.history.replaceState({}, '', '/')

    // 1. Load chat.html content + body structure.
    htmlContent = readChatHtml()
    mountChatDomFromHtml(htmlContent)

    // 2. Mock the Tauri window surface. NOTE: no `core` by default — boot
    // degrades exactly like the hub harness (voice unavailable, localStorage
    // connection branch). Tests that need invoke inject __TAURI__.core.
    windowEventHandlers = {}
    mockMe = {
      label: 'chat-test',
      listen: vi.fn(async (name: string, cb: (e: { payload: any }) => void) => {
        windowEventHandlers[name] = cb
        return () => {}
      }),
      onMoved: vi.fn(async () => () => {}),
      isMinimized: vi.fn(async () => false),
      scaleFactor: vi.fn(async () => 1),
      outerPosition: vi.fn(async () => ({ x: 0, y: 0 })),
      outerSize: vi.fn(async () => ({ width: 560, height: 520 })),
      setPosition: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
    }
    ;(window as any).__TAURI__ = {
      window: {
        getCurrentWindow: () => mockMe,
        Window: { getByLabel: vi.fn(async () => null) },
      },
      event: { listen: vi.fn(async () => () => {}) },
    }

    // 3. Load the vendor modules the page script uses at definition time.
    loadVendorInto(window, 'moon-protocol.js')
    loadVendorInto(window, 'moon-ws.js')
    loadVendorInto(window, 'moon-markdown.js')
    loadVendorInto(window, 'moon-dock.js')
    // pool-engine.js ONLY. moon-session.js is deliberately NOT loaded here:
    // several scenarios in this file assert the `typeof MoonSession ===
    // 'undefined'` fallback branches (legacy set_last_thread_id, legacy
    // get_last_thread_id) and stub MoonSession per-test where they need it.
    // PoolEngine.connect() already treats a missing MoonSession as a
    // non-fatal fallback to the legacy URL.
    loadVendorInto(window, 'pool-engine.js')
    loadVendorInto(window, 'thread-drag-session.js')

    // Clean localStorage so persisted-prefs tests don't leak across cases.
    localStorage.clear()

    // Inert WebSocket stub. The page boots WebSocketEngine.connect(), which with
    // a real jsdom socket fires onerror→onclose against 127.0.0.1 and schedules a
    // reconnect timer. Across many cases those leaked reconnect timers fire after
    // afterEach deletes window.LunaProtocol → a cascade of "LunaProtocol is not
    // defined" unhandled errors that fail the run (surfaces once the file is big
    // enough to give the timers a window). The socket-driving tests set State.ws
    // themselves, so an inert stub that never auto-fires events is sufficient.
    vi.stubGlobal('WebSocket', class {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3
      readyState = 0
      url: string
      onopen: any = null; onclose: any = null; onerror: any = null; onmessage: any = null
      constructor(url: string) { this.url = url }
      send() {}
      close() { this.readyState = 3 }
      addEventListener() {}
      removeEventListener() {}
    })

    // 4. Mount the React transcript (src/chat/MessageList.tsx) into
    // #chat-messages, then select the inline page script by CONTENT, not
    // position (an added config stub must fail loudly here, not silently
    // run the wrong script), and patch its ChatState/ChatLoop forward
    // -declarations to the real bridge in the SAME scope (see
    // helpers/chat-harness.ts's module doc for why that has to happen
    // together instead of as a separate assignment afterward).
    evalChatInlineScriptWithBridge()

    vi.useFakeTimers()
  })

  afterEach(() => {
    document.body.innerHTML = ''
    delete (window as any).__TAURI__
    delete (window as any).__MoonInternals
    delete (window as any).LunaProtocol
    delete (window as any).LunaWS
    delete (window as any).LunaMarkdown
    delete (window as any).LunaDock
    delete (window as any).LunaChatHost
    delete (window as any).ChatState
    delete (window as any).ChatLoop
    // ViewMode (plan Step 3): bootChat's assignBridge always sets this bare
    // global (production too - see wiring.ts's currentViewModeEnabled doc),
    // so it must be cleared per-test same as every other bridged global above.
    delete (window as any).ViewMode
    // Discard pending fake timers BEFORE handing the clock back, so a timer
    // armed by this test's engine cannot fire inside the NEXT one.
    //
    // Hygiene only - be precise about what this does NOT fix. Nothing shuts a
    // previous test's PoolEngine down, and its abandoned LunaWsAdapter can
    // still finish an in-flight attach() on a nextTick continuation and dial a
    // socket during a later test. That path is promise-driven, not timer-
    // driven, so clearing timers here does not prevent it (verified: adding
    // this alone left "Scenario 5" failing). The real teardown of orphaned
    // adapters is a harness-lifecycle fix that is out of scope here; the
    // affected test instead selects its socket in an order-independent way.
    vi.clearAllTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Behavioral Feature: Composer submit + the 90s turn watchdog
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Chat Input & Turn Watchdog', () => {
    // The old mock that faked an assistant reply via setTimeout is gone — the
    // real app sends the message over a WebSocket and waits for server frames.
    // In jsdom there is no server and the internal frame handler isn't exposed,
    // so this exercises the REAL fallback: submit behavior + the 90s turn
    // watchdog (WebSocketEngine.startTurnTimeout) that clears a stuck spinner
    // and surfaces a visible "no response" error instead of hanging forever.
    // REGRESSION GUARD. Shipped in #585 and caught in review, not by a test.
    // Fix C re-armed the 90s watchdog on `assistant-done`; fix D made the
    // watchdog clear busy unconditionally, above its own self-suppression.
    // Together, on a turn whose NEXT tool step ran past 90s, the watchdog woke,
    // cleared busy, then early-returned without saying anything - and nothing
    // re-asserts busy, because the app's only setBusy(true) is at send. The face
    // went idle mid-turn, silently, until the user sent again.
    it('Scenario: a tool step running past 90s does NOT make the face go idle mid-turn', () => {
      const mi = (window as any).__MoonInternals
      const face = document.getElementById('luna-face') as HTMLElement
      mi.State.activeThreadId = 'th-long'
      setWs(mi, { readyState: WebSocket.OPEN, send: vi.fn() })
      mi.MoonFace.setConnection('connected')   // connection outranks busy

      const messageInput = document.getElementById('message-input') as HTMLInputElement
      messageInput.value = 'do something slow'
      document.getElementById('chat-form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      expect(face.dataset['state']).toBe('busy')

      // An intermediate step completes: this drops the pending placeholder and
      // nulls activeTurnId, which is what disarmed the old suppression check.
      mi.handleFrame({ type: 'assistant-delta', threadId: 'th-long', turnId: 'A', text: 'one ' })
      mi.handleFrame({ type: 'assistant-done', threadId: 'th-long', turnId: 'A', message: { text: 'one' } })

      // A slow tool. Each frame is progress and pushes the deadline out, so a
      // turn that keeps producing work never trips the watchdog however long it
      // runs in total - which is the case the regression broke.
      mi.handleFrame({ type: 'tool-call', threadId: 'th-long', turnId: 'A', toolCallId: 's1', name: 'Bash', input: {} })
      vi.advanceTimersByTime(80_000)
      expect(face.dataset['state']).toBe('busy')
      mi.handleFrame({ type: 'tool-result', toolCallId: 's1', status: 'ok', output: 'a' })
      vi.advanceTimersByTime(80_000)
      expect(face.dataset['state']).toBe('busy')
      mi.handleFrame({ type: 'tool-call', threadId: 'th-long', turnId: 'A', toolCallId: 's2', name: 'Bash', input: {} })
      vi.advanceTimersByTime(80_000)
      expect(face.dataset['state']).toBe('busy')
      mi.handleFrame({ type: 'tool-result', toolCallId: 's2', status: 'ok', output: 'b' })
      vi.advanceTimersByTime(80_000)
      expect(face.dataset['state']).toBe('busy')      // 320s in, still working

      // Only turn-complete ends it.
      mi.handleFrame({ type: 'turn-complete', threadId: 'th-long' })
      expect(face.dataset['state']).toBe('')
    })

    it('Scenario: 90s of TOTAL inbound silence recovers the transport, it does not blame the turn', () => {
      // The deliberate limit of the above. This watchdog is a LIVENESS check,
      // not a progress check: the server heartbeats every 5s, so 90s of
      // nothing is ~18 missed heartbeats and the LINK is dead. Recover it
      // (close -> reconnect -> resubscribe -> snapshot repaint) instead of
      // telling the operator to retry a turn that may still be running.
      const mi = (window as any).__MoonInternals
      const face = document.getElementById('luna-face') as HTMLElement
      const chatMessages = document.getElementById('chat-messages')!
      mi.State.activeThreadId = 'th-mute'
      setWs(mi, { readyState: WebSocket.OPEN, send: vi.fn() })
      mi.MoonFace.setConnection('connected')

      const input = document.getElementById('message-input') as HTMLInputElement
      input.value = 'run the slow thing'
      document.getElementById('chat-form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      mi.handleFrame({ type: 'assistant-delta', threadId: 'th-mute', turnId: 'C', text: 'ok ' })
      mi.handleFrame({ type: 'assistant-done', threadId: 'th-mute', turnId: 'C', message: { text: 'ok' } })
      mi.handleFrame({ type: 'tool-call', threadId: 'th-mute', turnId: 'C', toolCallId: 'mute', name: 'Bash', input: {} })

      vi.advanceTimersByTime(90_000)
      // Reconnecting, not idle-and-silent; and no blame-the-turn banner.
      expect(face.dataset['state']).toBe('connecting')
      expect(chatMessages.textContent).not.toContain('No response from the server')
    })

    it('Scenario: a heartbeat keeps a quiet turn alive (the subagent case)', () => {
      // The bug this design replaced. A turn that goes quiet while a subagent
      // thinks emits no delta/tool-call, so a PROGRESS-fed watchdog killed it
      // at 90s while the server happily worked for up to 30 minutes
      // (adapter.ts DEFAULT_TASK_INACTIVITY_TIMEOUT_MS). Heartbeats re-arm the
      // liveness watchdog, so a quiet-but-connected turn survives.
      const mi = (window as any).__MoonInternals
      const face = document.getElementById('luna-face') as HTMLElement
      mi.State.activeThreadId = 'th-quiet'
      mi.State.activeTurnId = 't-quiet'
      setWs(mi, { readyState: WebSocket.OPEN, send: vi.fn() })
      mi.MoonFace.setConnection('connected')
      mi.MoonFace.setBusy(true)
      mi.WebSocketEngine.startTurnTimeout()

      // 10 minutes of nothing but heartbeats, well past both 90s and the
      // server's 5-minute plain-turn budget.
      for (let i = 0; i < 120; i++) {
        vi.advanceTimersByTime(5_000)
        mi.WebSocketEngine.startTurnTimeout()   // what an inbound ping triggers
      }
      expect(face.dataset['state']).toBe('busy')
    })

    it('Scenario: inbound frames while IDLE never arm the watchdog', () => {
      // Re-arm-only. startTurnTimeout() arms unconditionally, so feeding it
      // every inbound frame would arm outside a turn, and a later idle
      // disconnect would fire a teardown for a turn that never existed.
      const mi = (window as any).__MoonInternals
      setWs(mi, { readyState: WebSocket.OPEN, send: vi.fn() })
      mi.MoonFace.setConnection('connected')
      mi.WebSocketEngine.clearTurnTimeout()
      expect(mi.State.turnTimeout).toBeNull()

      // Heartbeat + a thread-list arriving with no turn in flight.
      mi.handleFrame({ type: 'ping', ts: new Date().toISOString() })
      mi.handleFrame({ type: 'thread-list', threads: [] })
      expect(mi.State.turnTimeout).toBeNull()
    })

    it('Scenario: when the watchdog DOES fire it always explains itself', () => {
      // The other half of the same bug: clearing busy without a banner left an
      // idle face and no reason. Firing now means real silence, so it says so.
      const mi = (window as any).__MoonInternals
      const face = document.getElementById('luna-face') as HTMLElement
      const chatMessages = document.getElementById('chat-messages')!
      mi.State.activeThreadId = 'th-silent'
      setWs(mi, { readyState: WebSocket.OPEN, send: vi.fn() })
      mi.MoonFace.setConnection('connected')   // connection outranks busy

      const messageInput = document.getElementById('message-input') as HTMLInputElement
      messageInput.value = 'hello?'
      document.getElementById('chat-form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

      // Consume the placeholder, so the OLD code would have suppressed the banner.
      mi.handleFrame({ type: 'assistant-delta', threadId: 'th-silent', turnId: 'B', text: 'hm ' })
      mi.handleFrame({ type: 'assistant-done', threadId: 'th-silent', turnId: 'B', message: { text: 'hm' } })

      vi.advanceTimersByTime(90_000)   // total silence from here
      expect(face.dataset['state']).toBe('connecting')
      expect(chatMessages.textContent).not.toContain('No response from the server')
    })

    it('Scenario: User submits a text message -> message appended, input cleared, typing indicator shown; then the turn watchdog surfaces a no-response error', () => {
      const chatPanel = document.getElementById('chat-panel')
      const chatForm = document.getElementById('chat-form')
      const messageInput = document.getElementById('message-input') as HTMLInputElement
      const chatMessages = document.getElementById('chat-messages')

      // Pre-condition: Open the chat and focus input
      chatPanel!.classList.add('active')
      expect(chatMessages).not.toBeNull()

      // Connected session so the submit actually sends and the turn watchdog
      // arms (the watchdog is a "sent but no reply" safety net; an un-sent /
      // offline message no longer shows a phantom typing indicator).
      const mi = (window as any).__MoonInternals
      mi.State.activeThreadId = 'th-watchdog'
      setWs(mi, { readyState: WebSocket.OPEN, send: vi.fn() })

      // 1. User types "How does this look?" and submits
      messageInput.value = 'How does this look?'
      const submitEvent = new Event('submit', { bubbles: true, cancelable: true })
      chatForm!.dispatchEvent(submitEvent)

      // Verification A: Message input should be cleared
      expect(messageInput.value).toBe('')

      // Verification B: User message should be appended to the stream
      const userMessage = chatMessages!.querySelector('.msg.user')
      expect(userMessage).not.toBeNull()
      expect(userMessage!.querySelector('.msg-body')!.textContent).toBe('How does this look?')

      // Verification C: Typing indicator dots should be active (turn in flight)
      const typingIndicator = chatMessages!.querySelector('.typing-dots')
      expect(typingIndicator).not.toBeNull()

      // 2. No server reply and no heartbeat arrives. Fast-forward past the
      //    90s liveness watchdog so it fires.
      vi.advanceTimersByTime(90000)

      // Verification D: the watchdog RECOVERS THE TRANSPORT rather than
      //    tidying up after a turn it assumed was dead. Under the pool engine
      //    that means teardown + Reconnecting…; under the socket engine it
      //    closes the socket and the close handler does the same work. Either
      //    way the visible outcome is "reconnecting", not a silent idle face.
      const face = document.getElementById('luna-face') as HTMLElement
      expect(face.dataset['state']).toBe('connecting')

      // Verification E: it no longer blames the turn. Telling the operator to
      //    "try again" on a turn that is still running server-side invited a
      //    duplicate dispatch — user-message carries no idempotency key.
      expect(chatMessages!.textContent).not.toContain('No response from the server')
    })

    it('Scenario: submitting with no thread while OFFLINE stashes the message and marks pendingFreshThread (reconnect mints a thread + flushes it)', () => {
      const mi = (window as any).__MoonInternals
      // Offline: no open socket, no active thread.
      setWs(mi, null)
      mi.State.activeThreadId = null
      mi.State.pendingFreshThread = false
      mi.State.pendingUserMessage = null
      const messageInput = document.getElementById('message-input') as HTMLTextAreaElement
      const chatMessages = document.getElementById('chat-messages')!
      messageInput.value = 'queued while offline'
      document.getElementById('chat-form')!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }))

      // The message is stashed, not lost...
      expect(mi.State.pendingUserMessage).not.toBeNull()
      expect(mi.State.pendingUserMessage!.text).toContain('queued while offline')
      // ...and a fresh thread is requested on reconnect so thread-created fires
      // and flushes it (without this the message strands on a resubscribe).
      expect(mi.State.pendingFreshThread).toBe(true)
      // No phantom "sent" bubble — only the queued notice.
      expect(chatMessages.querySelector('.msg.user')).toBeNull()
      const queuedNotice = chatMessages.querySelector('[data-offline-notice="queued"]')
      expect(queuedNotice).not.toBeNull()
      expect(queuedNotice!.textContent).toMatch(/queued/i)
      // Composer cleared after a successful queue claim (queue is source of truth).
      expect(messageInput.value).toBe('')
    })

    it('Scenario: second offline no-thread submit does not overwrite the first queued message', async () => {
      const mi = (window as any).__MoonInternals
      setWs(mi, null)
      mi.State.activeThreadId = null
      mi.State.pendingFreshThread = false
      mi.State.pendingUserMessage = null
      const messageInput = document.getElementById('message-input') as HTMLTextAreaElement
      const form = document.getElementById('chat-form')!

      messageInput.value = 'first offline message'
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      expect(mi.State.pendingUserMessage).not.toBeNull()
      expect(mi.State.pendingUserMessage!.text).toContain('first offline message')

      // handleSubmit single-fires within a task tick via _submitting + queueMicrotask;
      // yield so the second intentional submit is not dropped by that guard.
      await Promise.resolve()

      messageInput.value = 'second offline attempt'
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

      // First payload must survive; second draft stays in the box.
      expect(mi.State.pendingUserMessage).not.toBeNull()
      expect(mi.State.pendingUserMessage!.text).toContain('first offline message')
      expect(messageInput.value).toBe('second offline attempt')
      const chatMessages = document.getElementById('chat-messages')!
      const alreadyQueued = chatMessages.querySelector('[data-offline-notice="already-queued"]')
      expect(alreadyQueued).not.toBeNull()
      expect(alreadyQueued!.textContent).toMatch(/already queued/i)
      // Still only one user bubble (none — both offline paths skip the sent bubble).
      expect(chatMessages.querySelectorAll('.msg.user').length).toBe(0)
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: Live-streaming markdown render (vendor/moon-markdown.js through the page)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Streaming markdown formatting', () => {
    // The pure helpers + StreamRender are exposed via window.__MoonInternals
    // (test-only hook) — production code never reads it.
    const internals = (): {
      closeOpenFences: (s: string) => string
      renderMarkdown: (s: string) => string
      renderMarkdownStreaming: (s: string) => string
      StreamRender: {
        schedule: (b: HTMLElement) => void
        cancel: (b: HTMLElement) => void
        append: (b: HTMLElement, delta: string) => void
        reset: (b: HTMLElement, text: string) => void
        finalize: (b: HTMLElement, finalText: string) => void
      }
    } => (window as any).__MoonInternals

    beforeEach(() => {
      // Stub requestAnimationFrame to run synchronously so the test can
      // observe the render without waiting for an actual frame. The real
      // runtime uses rAF for coalescing; here we want determinism.
      vi.useRealTimers()
      installSyncRequestAnimationFrame()
    })

    it('Scenario: closeOpenFences auto-closes a dangling ``` so partial code renders as code', () => {
      const { closeOpenFences } = internals()
      const partial = 'before\n\`\`\`ts\nconst x = 1'
      expect(closeOpenFences(partial)).toBe(
        'before\n\`\`\`ts\nconst x = 1\n\`\`\`',
      )
    })

    it('Scenario: balanced fences pass through unchanged', () => {
      const { closeOpenFences } = internals()
      const balanced = '\`\`\`js\nfoo\n\`\`\`'
      expect(closeOpenFences(balanced)).toBe(balanced)
    })

    it('Scenario: renderMarkdownStreaming emits <pre><code> for in-progress fences', () => {
      const { renderMarkdownStreaming } = internals()
      const partial = 'see:\n\`\`\`ts\nconst x = 1'
      const html = renderMarkdownStreaming(partial)
      expect(html).toContain('<pre><code')
      expect(html).toContain('class="language-ts"')
      expect(html).toContain('const x = 1')
    })

    it('Scenario: assistant-delta path renders <strong> live, not raw asterisks', () => {
      const { StreamRender } = internals()
      const bubble = document.createElement('div')
      bubble.className = 'msg assistant'
      document.body.appendChild(bubble)

      // First delta: seed the bubble (mirrors the typing-dots → first-delta branch).
      StreamRender.reset(bubble, 'Hello, **wor')
      // Mid-stream: partial bold marker still open — raw text is acceptable here.
      expect(bubble.dataset.streamRaw).toBe('Hello, **wor')

      // Next delta: completes the bold marker. Bold should render live.
      StreamRender.append(bubble, 'ld**!')
      expect(bubble.dataset.streamRaw).toBe('Hello, **world**!')
      expect(bubble.innerHTML).toContain('<strong>world</strong>')
      // The original raw markers must not appear in the rendered HTML.
      expect(bubble.innerHTML).not.toContain('**world**')
    })

    it('Scenario: assistant-delta path keeps an in-progress code block as <pre><code>', () => {
      const { StreamRender } = internals()
      const bubble = document.createElement('div')
      bubble.className = 'msg assistant'
      document.body.appendChild(bubble)

      // Stream a fence opener and partial body — no closer yet.
      StreamRender.reset(bubble, 'Here is code:\n\`\`\`ts\nconst x = 1')
      expect(bubble.innerHTML).toContain('<pre><code')
      expect(bubble.innerHTML).toContain('const x = 1')

      // Append more code; still no closer; still rendered as code.
      StreamRender.append(bubble, '\nconst y = 2')
      expect(bubble.innerHTML).toContain('const y = 2')
      // Should NOT have rendered the body as a paragraph.
      expect(bubble.innerHTML).not.toMatch(/<p>const y = 2<\/p>/)
    })

    it('Scenario: finalize cancels pending frames and writes the canonical text', () => {
      const { StreamRender } = internals()
      const bubble = document.createElement('div')
      bubble.className = 'msg assistant'
      document.body.appendChild(bubble)

      StreamRender.reset(bubble, 'partial **bold')
      // Finalize with the canonical text the server sent on assistant-done.
      StreamRender.finalize(bubble, 'final **bold** text')
      expect(bubble.innerHTML).toContain('<strong>bold</strong>')
      // Raw-text dataset should be cleared after finalize.
      expect(bubble.dataset.streamRaw).toBeUndefined()
    })

    // ── GFM Tables ────────────────────────────────────────────────────────
    it('Scenario: renderMarkdown emits a <table> with <thead> for a GFM table', () => {
      const { renderMarkdown } = internals()
      const src = '| Name | Value |\n|------|-------|\n| foo  | 1     |\n| bar  | 2     |'
      const html = renderMarkdown(src)
      expect(html).toContain('<table>')
      expect(html).toContain('<thead>')
      expect(html).toContain('<th>Name</th>')
      expect(html).toContain('<th>Value</th>')
      expect(html).toContain('<tbody>')
      expect(html).toContain('<td>foo</td>')
      expect(html).toContain('<td>2</td>')
    })

    it('Scenario: renderMarkdown emits a <table> WITHOUT <thead> when the header row is empty', () => {
      const { renderMarkdown } = internals()
      // This is the exact pattern that rendered as raw pipes in 0.0.4 —
      // operator wrote a header-less two-column key/value table.
      const src = '| | |\n|---|---|\n| latest.json version | 0.0.4 |\n| Build time | ~6 min |'
      const html = renderMarkdown(src)
      expect(html).toContain('<table>')
      expect(html).not.toContain('<thead>')
      expect(html).toContain('<tbody>')
      expect(html).toContain('<td>latest.json version</td>')
      expect(html).toContain('<td>0.0.4</td>')
      expect(html).toContain('<td>Build time</td>')
      expect(html).toContain('<td>~6 min</td>')
    })

    it('Scenario: renderMarkdown honours :--- / ---: / :---: alignment in the separator row', () => {
      const { renderMarkdown } = internals()
      const src = '| L | R | C |\n|:---|---:|:---:|\n| a | b | c |'
      const html = renderMarkdown(src)
      expect(html).toContain('style="text-align:left"')
      expect(html).toContain('style="text-align:right"')
      expect(html).toContain('style="text-align:center"')
    })

    it('Scenario: renderMarkdown applies inline formatting (bold/code) inside table cells', () => {
      const { renderMarkdown } = internals()
      const src = '| col |\n|-----|\n| **bold** and `code` |'
      const html = renderMarkdown(src)
      expect(html).toContain('<strong>bold</strong>')
      expect(html).toContain('<code>code</code>')
    })

    // ── Editor-feel code blocks ───────────────────────────────────────────
    it('Scenario: fenced ```lang block renders inside a .code-block wrapper with a language chip + copy button', () => {
      const { renderMarkdown } = internals()
      const html = renderMarkdown('```json\n{ "ok": true }\n```')
      // Wrapper + header chrome present.
      expect(html).toContain('<div class="code-block" data-lang="json">')
      expect(html).toContain('<div class="code-block-header">')
      expect(html).toContain('<span class="code-block-lang">json</span>')
      expect(html).toContain('class="code-block-copy"')
      // Underlying <pre><code> shape preserved for downstream tests/snapshots.
      expect(html).toContain('<pre><code class="language-json">')
    })

    it('Scenario: fenced block with no language emits a wrapper but an empty chip (display:none via CSS)', () => {
      const { renderMarkdown } = internals()
      const html = renderMarkdown('```\nplain text body\n```')
      expect(html).toContain('<div class="code-block">')           // no data-lang
      expect(html).toContain('<span class="code-block-lang"></span>')
      expect(html).toContain('<pre><code>plain text body</code></pre>')
    })

    it('Scenario: --- on its own line renders as <hr>', () => {
      const { renderMarkdown } = internals()
      const html = renderMarkdown('before\n\n---\n\nafter')
      expect(html).toContain('<hr>')
      expect(html).not.toMatch(/<p>-+<\/p>/)
    })

    it('Scenario: *** and ___ also render as <hr>', () => {
      const { renderMarkdown } = internals()
      expect(renderMarkdown('***')).toContain('<hr>')
      expect(renderMarkdown('___')).toContain('<hr>')
    })

    it('Scenario: a GFM table separator row is NOT mistaken for a horizontal rule', () => {
      const { renderMarkdown } = internals()
      // The --- here is the table separator, not a horizontal rule.
      // Use a 2-column table — the existing GFM regex requires the
      // separator row to have ≥2 dash groups (`---|---`), single-col is
      // intentionally treated as a paragraph.
      const html = renderMarkdown('| col | other |\n|------|-------|\n| val | x |')
      expect(html).toContain('<table>')
      expect(html).not.toContain('<hr>')
    })

    it('Scenario: enhanceCodeBlocks wires the copy button so a click writes the raw source to navigator.clipboard', async () => {
      const { renderMarkdown, enhanceCodeBlocks } = internals() as any
      const host = document.createElement('div')
      host.innerHTML = renderMarkdown('```bash\necho hi\n```')

      let captured: string | null = null
      ;(navigator as any).clipboard = {
        writeText: (t: string) => { captured = t; return Promise.resolve() },
      }

      enhanceCodeBlocks(host)
      const btn = host.querySelector('.code-block-copy') as HTMLButtonElement
      expect(btn).not.toBeNull()
      btn.click()
      // Microtask flush so the writeText promise settles.
      await Promise.resolve()
      expect(captured).toBe('echo hi')
    })

    it('Scenario: enhanceCodeBlocks degrades gracefully when window.hljs is undefined (no throw, button still works)', () => {
      const { renderMarkdown, enhanceCodeBlocks } = internals() as any
      const prevHljs = (window as any).hljs
      ;(window as any).hljs = undefined
      try {
        const host = document.createElement('div')
        host.innerHTML = renderMarkdown('```ts\nconst x = 1\n```')
        expect(() => enhanceCodeBlocks(host)).not.toThrow()
        // Copy button still gets wired even without highlighter.
        const btn = host.querySelector('.code-block-copy') as HTMLButtonElement
        expect(btn.dataset.copyWired).toBe('1')
      } finally {
        ;(window as any).hljs = prevHljs
      }
    })

    // ── Tool-call card rendering ──────────────────────────────────────────
    it('Scenario: appendToolCallCard renders a collapsible card with the tool name + JSON input + pending status', () => {
      const { appendToolCallCard } = internals() as any
      const chat = document.getElementById('chat-messages')!
      const card = appendToolCallCard({
        type: 'tool-call',
        threadId: 't1', turnId: 'turn-1', toolCallId: 'call-1',
        name: 'Read', input: { file_path: '/etc/hosts' },
      })
      expect(card).not.toBeNull()
      // A single tool call renders as ONE activity-timeline window with the
      // card nested as a step inside it (expanded while streaming).
      expect(chat.children.length).toBe(2)
      const timeline = chat.children[0] as HTMLElement
      expect(timeline.classList.contains('timeline')).toBe(true)
      expect(timeline.contains(card)).toBe(true)
      expect(card.classList.contains('tool-call-card')).toBe(true)
      expect(card.dataset.toolCallId).toBe('call-1')
      expect(card.dataset.turnId).toBe('turn-1')
      // Tool name is shown in the summary.
      expect(card.querySelector('.tool-card-name')!.textContent).toBe('Read')
      // Status starts in pending state.
      const status = card.querySelector('.tool-card-status')!
      expect(status.classList.contains('tool-card-status-pending')).toBe(true)
      // Input is rendered as pretty JSON inside a <pre>.
      const input = card.querySelector('.tool-card-input')!
      expect(input.textContent).toContain('"file_path"')
      expect(input.textContent).toContain('/etc/hosts')
      // No result panel yet.
      expect(card.querySelector('.tool-card-output')).toBeNull()
    })

    it('Scenario: appendToolCallCard escapes the tool name + input (no XSS via name/input)', () => {
      const { appendToolCallCard } = internals() as any
      const chat = document.getElementById('chat-messages')!
      const card = appendToolCallCard({
        type: 'tool-call',
        threadId: 't', turnId: 't', toolCallId: 'c',
        name: '<script>alert(1)</script>',
        input: { sneaky: '<img src=x onerror=alert(1)>' },
      })
      // The script tag should be rendered as text, not actually injected.
      expect(card.querySelector('script')).toBeNull()
      expect(card.querySelector('img')).toBeNull()
      expect(card.querySelector('.tool-card-name')!.textContent).toBe('<script>alert(1)</script>')
    })

    it('Scenario: attachToolResult flips the matching cards status pill to OK and appends the output', () => {
      const { appendToolCallCard, attachToolResult } = internals() as any
      const chat = document.getElementById('chat-messages')!
      appendToolCallCard({
        type: 'tool-call',
        threadId: 't', turnId: 't', toolCallId: 'call-A',
        name: 'Bash', input: { command: 'pwd' },
      })
      const card = attachToolResult({
        type: 'tool-result',
        threadId: 't', toolCallId: 'call-A',
        status: 'ok', output: '/home/op', truncated: false,
      })
      expect(card).not.toBeNull()
      const status = card.querySelector('.tool-card-status')!
      expect(status.classList.contains('tool-card-status-ok')).toBe(true)
      expect(status.classList.contains('tool-card-status-pending')).toBe(false)
      const output = card.querySelector('.tool-card-output')!
      expect(output.textContent).toBe('/home/op')
      expect(card.querySelector('.tool-card-truncated')).toBeNull()
    })

    it('Scenario: attachToolResult with status=error flips the pill to error', () => {
      const { appendToolCallCard, attachToolResult } = internals() as any
      const chat = document.getElementById('chat-messages')!
      appendToolCallCard({
        type: 'tool-call', threadId: 't', turnId: 't', toolCallId: 'call-X',
        name: 'Bash', input: { command: 'false' },
      })
      const card = attachToolResult({
        type: 'tool-result', threadId: 't', toolCallId: 'call-X',
        status: 'error', output: 'exit 1', truncated: false,
      })
      const status = card.querySelector('.tool-card-status')!
      expect(status.classList.contains('tool-card-status-error')).toBe(true)
      expect(status.textContent).toBe('✗')
    })

    it('Scenario: attachToolResult shows a truncated-output hint when frame.truncated is true', () => {
      const { appendToolCallCard, attachToolResult } = internals() as any
      const chat = document.getElementById('chat-messages')!
      appendToolCallCard({ type: 'tool-call', threadId: 't', turnId: 't', toolCallId: 'big', name: 'Read', input: {} })
      const card = attachToolResult({
        type: 'tool-result', threadId: 't', toolCallId: 'big',
        status: 'ok', output: 'lots...', truncated: true,
      })
      const trunc = card.querySelector('.tool-card-truncated')!
      expect(trunc).not.toBeNull()
      expect(trunc.textContent).toMatch(/truncated/i)
    })

    it('Scenario: attachToolResult is a no-op when no matching tool-call card exists', () => {
      const { attachToolResult } = internals() as any
      const chat = document.getElementById('chat-messages')!
      const ret = attachToolResult({
        type: 'tool-result', threadId: 't', toolCallId: 'missing',
        status: 'ok', output: 'x', truncated: false,
      })
      expect(ret).toBeNull()
      // The WELCOME item is what production renders for an empty transcript, and
      // it is a child. This used to read 0 only because the harness mounted
      // MessageList WITHOUT `emptyStateItem` - a divergence S20d removed. The
      // assertion's intent is "no ghost bubble was added", so it counts real
      // message bubbles rather than every child.
      expect(chat.querySelectorAll('.msg:not([data-msg-key="welcome"])').length).toBe(0)
    })

    // ── Regression: text after tool round-trip (moon-009 fix) ─────────────
    //
    // Bug summary: tool-call cards carry className "msg assistant tool-call-card".
    // Pre-fix, assistant-delta and assistant-done saw the card at the tail,
    // matched .contains('assistant'), and routed StreamRender at it — which
    // OVERWROTE the card's <details>/<summary> structure with rendered
    // markdown text. Visually the card kept its faint chrome but its inner
    // content was replaced; combined with the card's subtle styling it
    // looked like "response disappeared" to the operator.
    //
    // Canonical fix (commit cf7deed):
    //   1. assistant-delta only reuses a TEXT bubble (excludes tool-call-card).
    //      Text bubbles get tagged with data-turn-id at creation.
    //   2. assistant-done detects whether the turn has any tool-call-cards
    //      via data-turn-id match. If yes, finalize with the bubble's own
    //      streamRaw (NOT frame.message.text — that's the FULL multi-segment
    //      canonical text and using it would duplicate earlier segments).
    //   3. assistant-done refuses to finalize into a tool-call-card.
    //
    // These tests pin all three guarantees.
    it('Scenario: assistant-delta after a tool-call-card opens a fresh text bubble (does NOT overwrite the card)', () => {
      const { handleFrame, appendToolCallCard } = internals() as any
      const chat = document.getElementById('chat-messages')!

      // Tool round-trip already happened.
      appendToolCallCard({
        type: 'tool-call', threadId: 't', turnId: 'turn-1', toolCallId: 'c1',
        name: 'Read', input: { path: '/etc/hosts' },
      })
      expect(chat.children.length).toBe(2)
      const timeline = chat.children[0] as HTMLElement
      expect(timeline.classList.contains('timeline')).toBe(true)
      // The tool card lives as a step inside the timeline; the <details><summary>
      // structure is the bug's tripwire (must NOT be overwritten by text).
      expect(timeline.querySelector('.tool-call-card details > summary')).not.toBeNull()

      handleFrame({
        type: 'assistant-delta', threadId: 't', turnId: 'turn-1',
        text: 'Here is what I found.',
      })

      // The timeline (with its card) is intact AND a fresh answer bubble appears
      // AFTER it for the post-tool text (the work never gets overwritten).
      expect(chat.children.length).toBe(3)
      expect((chat.children[0] as HTMLElement).classList.contains('timeline')).toBe(true)
      expect((chat.children[0] as HTMLElement).querySelector('.tool-call-card details > summary')).not.toBeNull()
      const fresh = chat.children[1] as HTMLElement
      expect(fresh.classList.contains('assistant')).toBe(true)
      expect(fresh.classList.contains('tool-call-card')).toBe(false)
      expect(fresh.dataset.streamRaw).toBe('Here is what I found.')
      // The answer bubble carries the turn id so it pairs with its turn.
      expect(fresh.dataset.turnId).toBe('turn-1')
    })

    it('Scenario: assistant-done after tool-call+text-stream finalizes with streamRaw (does NOT duplicate via frame.message.text)', () => {
      const { handleFrame, appendToolCallCard } = internals() as any
      const chat = document.getElementById('chat-messages')!

      // Multi-segment turn: text-before-tool, then tool, then text-after-tool.
      // Pre-fix bug: assistant-done would write frame.message.text (= the
      // CONCATENATION of both text segments) into the post-tool bubble,
      // duplicating the pre-tool text on screen.
      handleFrame({ type: 'assistant-delta', threadId: 't', turnId: 'turn-1', text: 'Looking that up. ' })
      appendToolCallCard({
        type: 'tool-call', threadId: 't', turnId: 'turn-1', toolCallId: 'c1',
        name: 'Read', input: {},
      })
      handleFrame({ type: 'assistant-delta', threadId: 't', turnId: 'turn-1', text: 'Found 3 lines.' })

      // [timeline(pre-tool text + card), answer bubble] — 2 children.
      expect(chat.children.length).toBe(3)
      const answer = chat.children[1] as HTMLElement
      expect(answer.dataset.streamRaw).toBe('Found 3 lines.')

      // Server sends canonical FULL message text on assistant-done.
      handleFrame({
        type: 'assistant-done', threadId: 't', turnId: 'turn-1', seq: 1,
        message: {
          id: 'm1', role: 'assistant', seq: 1, createdAt: 0,
          text: 'Looking that up. Found 3 lines.',
          content: [
            { type: 'text', text: 'Looking that up. ' },
            { type: 'text', text: 'Found 3 lines.' },
          ],
        },
      })
      // The agentic turn fully ends (SDK `result`) → settles the run.
      handleFrame({ type: 'turn-complete', threadId: 't' })

      // Auto-collapses to the summary pill (which now carries the star map
      // itself); the answer bubble stays below, with no separate trailing row.
      expect(chat.children.length).toBe(2)
      const tl = chat.children[0] as HTMLElement
      expect(tl.classList.contains('timeline')).toBe(true)
      expect(tl.classList.contains('collapsed')).toBe(true)
      const answer2 = chat.children[1] as HTMLElement
      // The post-tool bubble shows ONLY "Found 3 lines." — NOT the full
      // canonical text "Looking that up. Found 3 lines." which would be the
      // duplication-bug fingerprint.
      expect(answer2.querySelector('.msg-body')?.textContent?.trim()).toBe('Found 3 lines.')
      expect(answer2.textContent).not.toContain('Looking that up.')
      // The reducer split is the layout-independent dedup fingerprint.
      const segs = (internals() as any).ChatState.turns[0].segments
      expect(segs[0]).toMatchObject({ kind: 'text', raw: 'Looking that up. ' })
      expect(segs[1].kind).toBe('tool')
      expect(segs[2]).toMatchObject({ kind: 'text', raw: 'Found 3 lines.' })
    })

    it('Scenario: a turn that ends on a tool settles to the pill on turn-complete (no finalize-into-card)', () => {
      const { handleFrame, appendToolCallCard } = internals() as any
      const chat = document.getElementById('chat-messages')!

      // Turn that ended on a tool with no trailing assistant text. doneMsg
      // would be the tool-call-card itself. Pre-fix, finalize would write
      // frame.message.text into the card, clobbering its structure.
      appendToolCallCard({
        type: 'tool-call', threadId: 't', turnId: 'turn-1', toolCallId: 'c1',
        name: 'Bash', input: { command: 'ls' },
      })
      expect(chat.children.length).toBe(2)
      const timeline = chat.children[0] as HTMLElement
      expect(timeline.classList.contains('timeline')).toBe(true)
      expect(timeline.querySelector('.tool-call-card details > summary')).not.toBeNull()

      handleFrame({
        type: 'assistant-done', threadId: 't', turnId: 'turn-1', seq: 1,
        message: {
          id: 'm1', role: 'assistant', seq: 1, createdAt: 0,
          text: 'Files: a, b, c.',
          content: [{ type: 'text', text: 'Files: a, b, c.' }],
        },
      })
      // Per-message done does NOT settle a tool-terminal turn — it's
      // indistinguishable from an intermediate step until `turn-complete`.
      expect((chat.children[0] as HTMLElement).classList.contains('collapsed')).toBe(false)

      // The SDK `result` lands → the run settles even though it ends on a tool.
      handleFrame({ type: 'turn-complete', threadId: 't' })

      // Settled: collapses to the pill (real "Worked for N steps", no spinner,
      // now carrying the star map itself), and the done message.text is
      // written NOWHERE (no finalize-into-card, no ghost answer bubble, no
      // separate trailing constellation row).
      expect(chat.children.length).toBe(1)
      const tl = chat.children[0] as HTMLElement
      expect(tl.classList.contains('timeline')).toBe(true)
      expect(tl.classList.contains('collapsed')).toBe(true)
      // The count is gone: the constellation carries it. One star per top-level
      // tool call, resting (still) because the turn settled.
      expect(tl.querySelector('.timeline-summary-label')).toBeNull()
      expect(chat.querySelectorAll('.constellation.rest .star').length).toBe(1)
      expect(tl.querySelector('.typing-dots')).toBeNull() // no perpetual spinner
      expect(chat.textContent).not.toContain('Files: a, b, c.')
      // Reducer kept just the tool segment (no spurious text segment).
      const segs = (internals() as any).ChatState.turns[0].segments
      expect(segs.length).toBe(1)
      expect(segs[0].kind).toBe('tool')
    })

    it('Scenario: pre-tool-call typing-dots/delta path still works (regression guard for the simple case)', () => {
      const { handleFrame } = internals() as any
      const chat = document.getElementById('chat-messages')!
      const dots = document.createElement('div')
      dots.className = 'msg assistant'
      dots.innerHTML = '<div class="typing-dots"><div class="dot"></div></div>'
      chat.appendChild(dots)

      handleFrame({ type: 'assistant-delta', threadId: 't', turnId: 'x', text: 'Hello.' })
      handleFrame({
        type: 'assistant-done', threadId: 't', turnId: 'x', seq: 1,
        message: {
          id: 'm', role: 'assistant', seq: 1, createdAt: 0,
          text: 'Hello.',
          content: [{ type: 'text', text: 'Hello.' }],
        },
      })

      // Same single bubble; no tool-call-card so finalize uses
      // frame.message.text and the rendered text appears.
      expect(chat.children.length).toBe(1)
      const bubble = chat.children[0] as HTMLElement
      expect(bubble.querySelector('.typing-dots')).toBeNull()
      expect(bubble.classList.contains('tool-call-card')).toBe(false)
      expect(bubble.textContent).toContain('Hello.')
    })

    // ── Textarea auto-grow ────────────────────────────────────────────────
    it('Scenario: autoGrowMessageInput grows the textarea to fit multi-line content (jsdom-driven scrollHeight)', () => {
      const { autoGrowMessageInput } = internals() as any
      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      expect(ta).not.toBeNull()
      // jsdom's scrollHeight is read-only and reflects the textarea's intrinsic
      // content size; we don't get real layout, so we monkey-patch a stable
      // scrollHeight to drive the helper. This exercises the clamp logic.
      Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => 120 })
      autoGrowMessageInput()
      expect(ta.style.height).toBe('120px')
    })

    it('Scenario: autoGrowMessageInput clamps to the 320px max (long content scrolls inside)', () => {
      const { autoGrowMessageInput } = internals() as any
      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => 999 })
      autoGrowMessageInput()
      expect(ta.style.height).toBe('320px')
    })

    it('Scenario: autoGrowMessageInput snaps to the 38px floor when content is short / empty', () => {
      const { autoGrowMessageInput } = internals() as any
      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => 10 })
      autoGrowMessageInput()
      expect(ta.style.height).toBe('38px')
    })

    it('Scenario: typing into the textarea (input event) triggers auto-grow', () => {
      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      // Drive autoGrow via the bound input event (proves the listener is wired).
      Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => 85 })
      ta.value = 'line1\nline2\nline3'
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      expect(ta.style.height).toBe('85px')
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: ChatState reducer (the chat transcript source of truth)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: ChatState reducer', () => {
    const state = () => (window as any).__MoonInternals.ChatState

    beforeEach(() => {
      state().reset()
    })

    it('reset() empties the transcript', () => {
      state().appendUser('hi', null)
      state().reset()
      expect(state().turns).toEqual([])
    })

    it('appendUser pushes a user turn with a done text segment', () => {
      state().appendUser('hello', null)
      const t = state().turns[0]
      expect(t.role).toBe('user')
      expect(t.status).toBe('done')
      expect(t.segments).toHaveLength(1)
      expect(t.segments[0]).toMatchObject({ kind: 'text', raw: 'hello', done: true })
    })

    it('appendBanner pushes an assistant banner turn (no streaming)', () => {
      state().appendBanner('New conversation')
      const t = state().turns[0]
      expect(t.role).toBe('assistant')
      expect(t.status).toBe('banner')
      expect(t.segments[0].raw).toBe('New conversation')
    })

    it('beginPendingAssistant followed by applyDelta upgrades the placeholder in place', () => {
      state().beginPendingAssistant()
      expect(state().turns[0].key).toBe('pending-assistant')
      state().applyDelta('turn-42', 'Hi')
      expect(state().turns).toHaveLength(1)
      expect(state().turns[0].key).toBe('t-turn-42')
      expect(state().turns[0].segments[0].raw).toBe('Hi')
    })

    it('applyDelta accumulates into a single text segment when nothing else has happened', () => {
      state().applyDelta('t1', 'Hello, ')
      state().applyDelta('t1', '**wor')
      state().applyDelta('t1', 'ld**!')
      const segs = state().turns[0].segments
      expect(segs).toHaveLength(1)
      expect(segs[0].raw).toBe('Hello, **world**!')
      expect(segs[0].done).toBe(false)
    })

    it('applyToolCall closes the open text segment so the next delta starts a fresh one', () => {
      state().applyDelta('t1', 'Looking up ')
      state().applyToolCall('t1', 'tc-1', 'bash', { cmd: 'ls' })
      state().applyDelta('t1', 'Found 3 lines.')
      const segs = state().turns[0].segments
      expect(segs.map((s: any) => s.kind)).toEqual(['text', 'tool', 'text'])
      expect(segs[0].raw).toBe('Looking up ')
      expect(segs[0].done).toBe(true)
      expect(segs[1]).toMatchObject({ kind: 'tool', id: 'tc-1', name: 'bash' })
      expect(segs[2].raw).toBe('Found 3 lines.')
    })

    it('applyToolResult pairs by toolCallId regardless of position', () => {
      state().applyToolCall('t1', 'tc-A', 'lsroot', {})
      state().applyToolCall('t1', 'tc-B', 'cat', {})
      state().applyToolResult('tc-B', true, 'second body', false)
      const segs = state().turns[0].segments
      expect(segs[0].result).toBeNull()
      expect(segs[1].result).toEqual({ ok: true, output: 'second body', truncated: false })
    })

    it('finishTurn marks the turn done and closes any open text segment', () => {
      state().applyDelta('t1', 'partial')
      state().finishTurn('t1', null)
      const t = state().turns[0]
      expect(t.status).toBe('done')
      expect(t.segments[0].done).toBe(true)
    })

    it('finishTurn drops a turn that produced no visible content (replaces sweep)', () => {
      state().beginPendingAssistant()
      state().finishTurn('t-missing', null)
      // pending placeholder gets finished and dropped (zero segments).
      expect(state().turns).toHaveLength(0)
    })

    it('failTurn surfaces an error turn even when no active turn was in flight', () => {
      state().failTurn(null, 'connection reset')
      const t = state().turns[0]
      expect(t.status).toBe('error')
      expect(t.errorText).toBe('connection reset')
    })

    it('dropPendingAssistant removes the watchdog placeholder', () => {
      state().beginPendingAssistant()
      const dropped = state().dropPendingAssistant()
      expect(dropped).toBe(true)
      expect(state().turns).toHaveLength(0)
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: ChatRenderer + ChatLoop (end-to-end via __MoonInternals.handleFrame)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: end-to-end frame pipeline', () => {
    const M = () => (window as any).__MoonInternals
    let chat: HTMLElement

    beforeEach(() => {
      // Synchronous rAF so we observe each frame's effect immediately.
      installSyncRequestAnimationFrame()
      M().ChatState.reset()
      chat = document.getElementById('chat-messages') as HTMLElement
    })

    it('thread-snapshot with messages renders one bubble per non-empty message', () => {
      M().handleFrame({
        type: 'thread-snapshot',
        messages: [
          { role: 'user', text: 'hi there' },
          { role: 'assistant', text: 'hello back' },
          { role: 'assistant', text: '   ' },                  // whitespace-only — skipped
        ],
      })
      expect(chat.children.length).toBe(2)
      expect(chat.children[0].className).toBe('msg user')
      expect(chat.children[1].className).toBe('msg assistant')
    })

    it('user-accepted restores the optimistic user bubble a late thread-snapshot wiped', () => {
      const ts = Date.now()
      // The snapshot's restart-survival tail persists the thread id via core.invoke.
      ;(window as any).__TAURI__.core = { invoke: vi.fn(async () => null) }
      M().State.activeThreadId = 'th-late'
      M().ChatState.appendUser('question after switch', null, ts)
      M().ChatLoop.flush()
      expect(chat.querySelectorAll('.msg.user')).toHaveLength(1)

      // The re-subscribe snapshot was built before the send, so it lacks the message.
      M().handleFrame({ type: 'thread-snapshot', threadId: 'th-late', messages: [{ role: 'assistant', text: 'older reply' }] })
      expect(chat.querySelectorAll('.msg.user')).toHaveLength(0)

      M().handleFrame({ type: 'user-accepted', threadId: 'th-late', message: { role: 'user', text: 'question after switch', ts: ts + 40 } })
      M().ChatLoop.flush()
      const users = chat.querySelectorAll('.msg.user')
      expect(users).toHaveLength(1)
      expect(users[0].textContent).toContain('question after switch')
    })

    it('user-accepted does not duplicate an optimistic bubble that survived', () => {
      const ts = Date.now()
      M().State.activeThreadId = 'th-normal'
      M().ChatState.appendUser('plain send', null, ts)
      M().handleFrame({ type: 'user-accepted', threadId: 'th-normal', message: { role: 'user', text: 'plain send', ts: ts + 25 } })
      M().ChatLoop.flush()
      expect(chat.querySelectorAll('.msg.user')).toHaveLength(1)
    })

    it('a stale re-paint thread-snapshot does not discard a live message newer than the snapshot', () => {
      // The snapshot's restart-survival tail persists the thread id via core.invoke.
      ;(window as any).__TAURI__.core = { invoke: vi.fn(async () => null) }
      M().State.activeThreadId = 'th-stale'
      M().handleFrame({
        type: 'thread-snapshot',
        threadId: 'th-stale',
        throughSeq: 2,
        messages: [
          { role: 'user', text: 'q', seq: 1 },
          { role: 'assistant', text: 'a1', seq: 2 },
        ],
      })
      M().ChatLoop.flush()
      expect(chat.querySelectorAll('.msg.assistant')).toHaveLength(1)

      // The turn completes: its delta + done stream in while the server is
      // still awaiting the re-paint snapshot, so they arrive first.
      M().handleFrame({ type: 'assistant-delta', threadId: 'th-stale', turnId: 't1', text: 'a2' })
      M().handleFrame({
        type: 'assistant-done',
        threadId: 'th-stale',
        turnId: 't1',
        message: { role: 'assistant', text: 'a2', seq: 3 },
      })
      M().ChatLoop.flush()
      expect(chat.querySelectorAll('.msg.assistant')).toHaveLength(2)

      // The re-paint snapshot was built before the turn completed, so it
      // lags the live frames; it arrives after them. The just-finished
      // answer must survive it, in view and in the cache.
      M().handleFrame({
        type: 'thread-snapshot',
        threadId: 'th-stale',
        throughSeq: 2,
        messages: [
          { role: 'user', text: 'q', seq: 1 },
          { role: 'assistant', text: 'a1', seq: 2 },
        ],
      })
      M().ChatLoop.flush()
      const assistants = chat.querySelectorAll('.msg.assistant')
      expect(assistants).toHaveLength(2)
      expect(assistants[1].textContent).toContain('a2')
      const entry = M().ThreadCache.get('th-stale')
      expect(entry.messages.map((m: any) => m.seq)).toEqual([1, 2, 3])
      expect(entry.throughSeq).toBe(3)
    })

    it('user-accepted for a thread that is not on screen leaves the visible transcript alone', () => {
      M().State.activeThreadId = 'th-visible'
      M().handleFrame({ type: 'user-accepted', threadId: 'th-background', message: { role: 'user', text: 'elsewhere', ts: Date.now() } })
      M().ChatLoop.flush()
      expect(chat.querySelectorAll('.msg.user')).toHaveLength(0)
    })

    it('assistant-delta after a tool-call opens a fresh text bubble; the card is preserved', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Looking up ' })
      M().handleFrame({ type: 'tool-call', turnId: 't1', toolCallId: 'tc-1', name: 'bash', input: { cmd: 'ls' } })
      M().handleFrame({ type: 'tool-result', toolCallId: 'tc-1', status: 'ok', output: 'a\nb\n' })
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Found 2 lines.' })

      // Tool-using turn → ONE expanded timeline (the work) + the answer bubble.
      expect(chat.children.length).toBe(3)
      const timeline = chat.children[0] as HTMLElement
      expect(timeline.classList.contains('timeline')).toBe(true)
      expect(chat.children[1].className).toBe('msg assistant')

      // The tool card is a real <details><summary> step inside the timeline.
      const card = timeline.querySelector('.tool-call-card') as HTMLElement
      expect(card).not.toBeNull()
      expect(card.querySelector('details > summary')).not.toBeNull()
      expect(card.querySelector('.tool-card-status-ok')).not.toBeNull()
      expect(card.querySelector('.tool-card-output')!.textContent).toBe('a\nb\n')
      // The pre-tool interim text is a step in the timeline.
      expect(timeline.textContent).toContain('Looking up')

      // The trailing answer bubble has the right body.
      expect(chat.children[1].textContent).toContain('Found 2 lines.')
    })

    it('assistant-done with no preceding delta drops the empty placeholder (no ghost bubble)', () => {
      M().ChatState.beginPendingAssistant()
      M().ChatLoop.flush()
      expect(chat.querySelector('.typing-dots')).not.toBeNull()

      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: '' } })
      // The WELCOME item is what production renders for an empty transcript, and
      // it is a child. This used to read 0 only because the harness mounted
      // MessageList WITHOUT `emptyStateItem` - a divergence S20d removed. The
      // assertion's intent is "no ghost bubble was added", so it counts real
      // message bubbles rather than every child.
      expect(chat.querySelectorAll('.msg:not([data-msg-key="welcome"])').length).toBe(0)
    })

    it('a background-delivered assistant-done raises an OS notification via the notify command', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      // jsdom reports the document as focused by default; the notification
      // path is the UNfocused one (a focused window stays quiet).
      vi.spyOn(document, 'hasFocus').mockReturnValue(false)

      M().handleFrame({
        type: 'assistant-done',
        message: {
          text: 'Daily brief: 2 bills due, CI green.',
          delivery: { label: 'daily brief' },
        },
      })

      // The delivered bubble still renders (existing #124 behavior preserved).
      expect(chat.querySelector('.msg-delivery')).not.toBeNull()
      // And a native notification fires, titled by the delivering task.
      expect(invoke).toHaveBeenCalledWith('notify', {
        title: 'Luna · daily brief',
        body: 'Daily brief: 2 bills due, CI green.',
      })
    })

    it('a FOCUSED window does NOT raise an OS notification (in-app toast covers it)', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      vi.spyOn(document, 'hasFocus').mockReturnValue(true)

      M().handleFrame({
        type: 'assistant-done',
        message: { text: 'result while watching', delivery: {} },
      })

      // Delivery still renders in the stream; only the OS banner is skipped.
      expect(chat.querySelector('.msg-delivery')).not.toBeNull()
      expect(invoke).not.toHaveBeenCalledWith('notify', expect.anything())
    })

    it('the same delivery is notified once across windows (localStorage dedupe)', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      vi.spyOn(document, 'hasFocus').mockReturnValue(false)

      const frame = {
        type: 'assistant-done',
        message: { text: 'same delivery, two panels', ts: 1234, delivery: {} },
      }
      // Same frame handled twice — stands in for two chat panels on the same
      // thread each receiving the broadcast (localStorage is shared).
      M().handleFrame(frame)
      M().handleFrame({ ...frame, message: { ...frame.message } })

      const notifyCalls = invoke.mock.calls.filter((c) => c[0] === 'notify')
      expect(notifyCalls).toHaveLength(1)
    })

    it('a LIVE assistant-done (no delivery marker) does NOT notify', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      vi.spyOn(document, 'hasFocus').mockReturnValue(false)

      M().ChatState.beginPendingAssistant()
      M().ChatLoop.flush()
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Here you go.' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'Here you go.' } })

      expect(invoke).not.toHaveBeenCalledWith('notify', expect.anything())
    })

    it('the luna_notifications_enabled=false opt-out suppresses the notification', () => {
      localStorage.setItem('luna_notifications_enabled', 'false')
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      vi.spyOn(document, 'hasFocus').mockReturnValue(false)

      M().handleFrame({
        type: 'assistant-done',
        message: { text: 'anything', delivery: {} },
      })

      // Delivery still renders; only the OS notification is suppressed.
      expect(chat.querySelector('.msg-delivery')).not.toBeNull()
      expect(invoke).not.toHaveBeenCalledWith('notify', expect.anything())
    })

    it('assistant-done after streaming finalizes the text (markdown rendered) and clears typing dots', () => {
      M().ChatState.beginPendingAssistant()
      M().ChatLoop.flush()
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Hello **world**' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'Hello **world**' } })

      expect(chat.querySelector('.typing-dots')).toBeNull()
      expect(chat.children.length).toBe(1)
      expect(chat.children[0].innerHTML).toContain('<strong>world</strong>')
    })

    it('assistant-error surfaces a visible error turn, clears typing dots', () => {
      M().ChatState.beginPendingAssistant()
      M().ChatLoop.flush()
      M().handleFrame({ type: 'assistant-error', turnId: 't1', error: { message: 'rate limited' } })
      expect(chat.querySelector('.typing-dots')).toBeNull()
      expect(chat.children.length).toBe(1)
      expect(chat.children[0].textContent).toContain('rate limited')
      expect(chat.children[0].className).toContain('error')
    })

    it('a delta that arrives empty does NOT pollute the transcript', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: '' })
      expect(M().ChatState.turns).toHaveLength(0)
      // The WELCOME item is what production renders for an empty transcript, and
      // it is a child. This used to read 0 only because the harness mounted
      // MessageList WITHOUT `emptyStateItem` - a divergence S20d removed. The
      // assertion's intent is "no ghost bubble was added", so it counts real
      // message bubbles rather than every child.
      expect(chat.querySelectorAll('.msg:not([data-msg-key="welcome"])').length).toBe(0)
    })

    // Regression: chat-service publishes the CUMULATIVE assistant text on
    // every `assistant-delta` (chat-service.ts:604 — `text: cumulative`).
    // ui-shared/reducer.ts mirrors that by REPLACING inFlight.text. The
    // pre-fix Moon reducer instead APPENDED frame.text to last.raw, which
    // duplicates the prefix on every delta after the first. This scenario
    // pins the visible artifact ("HeyHey Alex — what's on the agenda?")
    // observed in luna-moon 0.0.10 on 2026-06-07.
    it('assistant-delta with cumulative text does NOT duplicate the prefix (HeyHey bug)', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Hey' })
      M().handleFrame({
        type: 'assistant-delta', turnId: 't1',
        text: "Hey Alex — what's on the agenda?",
      })
      M().handleFrame({
        type: 'assistant-done', turnId: 't1',
        message: { text: "Hey Alex — what's on the agenda?" },
      })

      expect(chat.children.length).toBe(1)
      const bubble = chat.children[0] as HTMLElement
      expect(bubble.dataset.streamRaw).toBe("Hey Alex — what's on the agenda?")
      // The rendered text must NOT contain the duplicated prefix.
      expect(bubble.textContent).not.toContain('HeyHey')
      expect(bubble.textContent).toContain("Hey Alex — what's on the agenda?")
    })

    it('many small cumulative deltas accumulate to the correct final text', () => {
      // 5 deltas, each cumulative-up-to-N. Pre-fix this exploded to
      // "HHeHelHellHello world" — cascading duplication.
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'H' })
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'He' })
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Hel' })
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Hell' })
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Hello world' })
      expect(chat.children.length).toBe(1)
      expect((chat.children[0] as HTMLElement).dataset.streamRaw).toBe('Hello world')
    })

    it('cumulative deltas spanning a tool call do NOT replay the pre-tool text in the post-tool bubble', () => {
      // Server cumulative continues to grow across tool calls — chat-service
      // only resets inFlightText when the final `assistant` SDK message
      // lands. So the post-tool delta's cumulative includes the pre-tool
      // prefix. We must subtract that prefix before opening the fresh text
      // segment, otherwise the user sees "Looking that up. Found 3 lines."
      // in the post-tool bubble (duplicating the pre-tool text bubble).
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Looking that up. ' })
      M().handleFrame({ type: 'tool-call', turnId: 't1', toolCallId: 'tc-1', name: 'bash', input: { cmd: 'ls' } })
      M().handleFrame({ type: 'tool-result', toolCallId: 'tc-1', status: 'ok', output: 'a\n' })
      M().handleFrame({
        type: 'assistant-delta', turnId: 't1',
        // CUMULATIVE: pre-tool + post-tool text.
        text: 'Looking that up. Found 3 lines.',
      })

      // [timeline(pre-tool text step + card), answer bubble] — 2 children.
      expect(chat.children.length).toBe(3)
      const timeline = chat.children[0] as HTMLElement
      expect(timeline.classList.contains('timeline')).toBe(true)
      const post = chat.children[1] as HTMLElement
      // The pre-tool interim text step keeps ONLY its own segment...
      const preStep = timeline.querySelector('.timeline-step-text') as HTMLElement
      expect(preStep.dataset.streamRaw).toBe('Looking that up. ')
      expect(timeline.querySelector('.tool-call-card')).not.toBeNull()
      // ...and the post-tool answer bubble shows the INCREMENTAL suffix only.
      expect(post.dataset.streamRaw).toBe('Found 3 lines.')
      // The reducer split is the layout-independent dedup fingerprint.
      const segs = M().ChatState.turns[0].segments
      expect(segs[0].raw).toBe('Looking that up. ')
      expect(segs[2].raw).toBe('Found 3 lines.')
    })

    it('finishTurn with an empty server message text does NOT wipe streamed content', () => {
      // Regression for the "??" foot-gun. Server sometimes sends
      // `message.text === ""` on assistant-done; the renderer must still show
      // the segments accumulated from the delta stream.
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'streamed answer' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: '' } })
      expect(chat.children.length).toBe(1)
      expect(chat.children[0].textContent).toContain('streamed answer')
    })

    // ── Activity timeline (Gemini-style collapsible progress) ─────────────────

    it('timeline: a pure-text turn (no tool) renders a plain bubble, no timeline', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Just a plain answer.' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'Just a plain answer.' } })
      expect(chat.children.length).toBe(1)
      expect(chat.querySelector('.timeline')).toBeNull();
      expect(chat.children[0].className).toBe('msg assistant')
      expect(chat.children[0].textContent).toContain('Just a plain answer.')
    })

    it('timeline: interim text + a tool become steps in ONE expanded timeline while streaming', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Looking that up. ' })
      M().handleFrame({ type: 'tool-call', turnId: 't1', toolCallId: 'tc-1', name: 'Google Search', input: { q: 'x' } })
      M().handleFrame({ type: 'tool-result', toolCallId: 'tc-1', status: 'ok', output: 'done' })

      expect(chat.children.length).toBe(2)
      const tl = chat.children[0] as HTMLElement
      expect(tl.classList.contains('timeline')).toBe(true)
      expect(tl.classList.contains('collapsed')).toBe(false) // expanded while streaming
      expect((tl.querySelector('.timeline-step-text') as HTMLElement).textContent).toContain('Looking that up.')
      expect(tl.querySelector('.tool-call-card .tool-card-name')!.textContent).toBe('Google Search')
      expect(tl.querySelector('.timeline-summary-label')!.textContent).toContain('Working on it')
    })

    it('timeline: on turn-complete, collapses to a summary pill with the answer bubble below', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Checking. ' })
      M().handleFrame({ type: 'tool-call', turnId: 't1', toolCallId: 'tc-1', name: 'Read', input: {} })
      M().handleFrame({ type: 'tool-result', toolCallId: 'tc-1', status: 'ok', output: 'x' })
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Found 2 lines.' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'Checking. Found 2 lines.' } })
      M().handleFrame({ type: 'turn-complete', threadId: 't1' })

      // The star map now lives inside the pill itself - no separate trailing row.
      expect(chat.children.length).toBe(2)
      const tl = chat.children[0] as HTMLElement
      expect(tl.classList.contains('timeline')).toBe(true)
      expect(tl.classList.contains('collapsed')).toBe(true)
      expect(tl.querySelector('.timeline-body')).toBeNull() // collapsed = body hidden
      expect(tl.querySelector('.timeline-summary .constellation')).not.toBeNull()
      const answer = chat.children[1] as HTMLElement
      expect(answer.className).toBe('msg assistant')
      expect(answer.textContent).toContain('Found 2 lines.')
    })

    it('timeline: auto-collapses only on turn-complete (per-message done does NOT); shows the work-step count', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'one ' })
      M().handleFrame({ type: 'tool-call', turnId: 't1', toolCallId: 'a', name: 'Read', input: {} })
      M().handleFrame({ type: 'tool-result', toolCallId: 'a', status: 'ok', output: 'r' })
      expect((chat.querySelector('.timeline') as HTMLElement).classList.contains('collapsed')).toBe(false)

      // Per-message `assistant-done` must NOT collapse — in a multi-step turn it
      // fires once per step and can't tell an intermediate step from the final
      // answer. Collapsing here would hide running work between steps.
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'one' } })
      expect((chat.querySelector('.timeline') as HTMLElement).classList.contains('collapsed')).toBe(false)
      expect((chat.querySelector('.timeline-summary-label') as HTMLElement).textContent).toContain('Working on it')

      // Only the whole-turn `turn-complete` settles it.
      M().handleFrame({ type: 'turn-complete', threadId: 't1' })
      const tl = chat.querySelector('.timeline') as HTMLElement
      expect(tl.classList.contains('collapsed')).toBe(true)
      // A STAR IS A TOOL CALL, not a timeline row. The old pill counted rows,
      // so this turn read as "2 steps" because the leading narration text
      // counted as one. Work here is [text 'one ', tool Read] = one actual
      // tool call, so one star. Deliberate: narration is not work.
      expect(tl.querySelector('.timeline-summary-label')).toBeNull()
      expect(chat.querySelectorAll('.constellation.rest .star').length).toBe(1)
    })

    it('timeline: clicking the summary toggles collapse', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'go ' })
      M().handleFrame({ type: 'tool-call', turnId: 't1', toolCallId: 'a', name: 'Read', input: {} })
      M().handleFrame({ type: 'tool-result', toolCallId: 'a', status: 'ok', output: 'r' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'go' } })
      M().handleFrame({ type: 'turn-complete', threadId: 't1' }) // settle → starts collapsed

      const click = () => (chat.querySelector('.timeline-summary') as HTMLElement)
        .dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect((chat.querySelector('.timeline') as HTMLElement).classList.contains('collapsed')).toBe(true)
      click()
      expect((chat.querySelector('.timeline') as HTMLElement).classList.contains('collapsed')).toBe(false)
      expect(chat.querySelector('.timeline-body')).not.toBeNull()
      click()
      expect((chat.querySelector('.timeline') as HTMLElement).classList.contains('collapsed')).toBe(true)
    })

    it('timeline: clicking a star does not toggle collapse', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'go ' })
      M().handleFrame({ type: 'tool-call', turnId: 't1', toolCallId: 'a', name: 'Read', input: {} })
      M().handleFrame({ type: 'tool-result', toolCallId: 'a', status: 'ok', output: 'r' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'go' } })
      M().handleFrame({ type: 'turn-complete', threadId: 't1' })

      const timeline = chat.querySelector('.timeline') as HTMLElement
      expect(timeline.classList.contains('collapsed')).toBe(true)
      const star = chat.querySelector('.timeline-summary .star') as SVGPathElement
      expect(star).not.toBeNull()
      star.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      expect((chat.querySelector('.timeline') as HTMLElement).classList.contains('collapsed')).toBe(true)
    })

    it('timeline: a user-set collapse survives a later streaming re-render (state lives on the turn)', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'start ' })
      M().handleFrame({ type: 'tool-call', turnId: 't1', toolCallId: 'a', name: 'Read', input: {} })
      // Streaming + expanded; the user collapses it.
      expect((chat.querySelector('.timeline') as HTMLElement).classList.contains('collapsed')).toBe(false)
      ;(chat.querySelector('.timeline-summary') as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect((chat.querySelector('.timeline') as HTMLElement).classList.contains('collapsed')).toBe(true)

      // A later frame re-renders the timeline — it MUST stay collapsed because
      // the flag lives on the turn, not the rebuilt DOM. (The core gotcha.)
      M().handleFrame({ type: 'tool-result', toolCallId: 'a', status: 'ok', output: 'r' })
      M().handleFrame({ type: 'tool-call', turnId: 't1', toolCallId: 'b', name: 'Bash', input: {} })
      expect((chat.querySelector('.timeline') as HTMLElement).classList.contains('collapsed')).toBe(true)
    })

    it('timeline: an error mid-work surfaces the error turn (v1 replaces the timeline)', () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'trying ' })
      M().handleFrame({ type: 'tool-call', turnId: 't1', toolCallId: 'a', name: 'Read', input: {} })
      M().handleFrame({ type: 'assistant-error', turnId: 't1', error: { message: 'boom' } })
      expect(chat.children.length).toBe(1)
      expect(chat.children[0].className).toContain('error')
      expect(chat.children[0].textContent).toContain('boom')
      expect(chat.querySelector('.timeline')).toBeNull()
    })

    // ── Multi-step agentic-turn GROUPING (the user-reported bug) ──────────────
    // An agentic turn is N SDK assistant messages, each with its OWN wire
    // turnId (the server resets the in-flight turn id per assistant message).
    // They MUST render as ONE collapsible timeline, not N stacked timelines.

    it('timeline: a multi-step turn with DISTINCT turnIds renders exactly ONE timeline', () => {
      // Frame order mirrors the reordered server: tool-call BEFORE done.
      // Step 1 (turnId A): think → tool → done → result.
      M().handleFrame({ type: 'assistant-delta', turnId: 'A', text: 'Step one. ' })
      M().handleFrame({ type: 'tool-call', turnId: 'A', toolCallId: 'a', name: 'Read', input: {} })
      M().handleFrame({ type: 'assistant-done', turnId: 'A', message: { text: 'Step one.' } })
      M().handleFrame({ type: 'tool-result', toolCallId: 'a', status: 'ok', output: 'ra' })
      // Step 2 (turnId B): a DIFFERENT turn id.
      M().handleFrame({ type: 'assistant-delta', turnId: 'B', text: 'Step two. ' })
      M().handleFrame({ type: 'tool-call', turnId: 'B', toolCallId: 'b', name: 'Bash', input: {} })
      M().handleFrame({ type: 'assistant-done', turnId: 'B', message: { text: 'Step two.' } })
      M().handleFrame({ type: 'tool-result', toolCallId: 'b', status: 'ok', output: 'rb' })
      // Final answer (turnId C): pure text, no tool.
      M().handleFrame({ type: 'assistant-delta', turnId: 'C', text: 'All done.' })
      M().handleFrame({ type: 'assistant-done', turnId: 'C', message: { text: 'All done.' } })

      // THE fix: ONE timeline grouping all three turns' work, not three.
      // (Asserted while still expanded — a collapsed timeline hides its body.)
      expect(chat.querySelectorAll('.timeline').length).toBe(1)
      let tl = chat.querySelector('.timeline') as HTMLElement
      expect(tl.classList.contains('collapsed')).toBe(false)
      // Both tools are steps inside the single timeline.
      expect(tl.querySelectorAll('.tool-call-card').length).toBe(2)

      // The whole turn ends → settle → collapse.
      M().handleFrame({ type: 'turn-complete', threadId: 't1' })
      expect(chat.querySelectorAll('.timeline').length).toBe(1)
      tl = chat.querySelector('.timeline') as HTMLElement
      expect(tl.classList.contains('collapsed')).toBe(true)
      // Rows are [textA, toolA, textB, toolB]; tool calls are [Read, Bash].
      // The old pill said "4 steps"; the constellation shows the two tools.
      expect(tl.querySelector('.timeline-summary-label')).toBeNull()
      expect(chat.querySelectorAll('.constellation.rest .star').length).toBe(2)
      // ...and it tints them by what they did, which the count never could.
      expect(chat.querySelector('.star-read')).not.toBeNull()
      expect(chat.querySelector('.star-run')).not.toBeNull()
      // The final answer is the bubble below the pill. Found by class, not by
      // position: the constellation itself now lives INSIDE the collapsed
      // pill's summary bar, not as a trailing row under this bubble.
      const bubbles = chat.querySelectorAll('.msg.assistant')
      const answer = bubbles[bubbles.length - 1] as HTMLElement
      expect(answer.className).toBe('msg assistant')
      expect(answer.textContent).toContain('All done.')
    })

    it('timeline: an intermediate per-message done across turnIds stays EXPANDED (no flicker)', () => {
      // Step 1 ends (turnId A, ends on a tool) — but the agentic turn is NOT
      // over (no turn-complete yet). The single timeline must stay expanded so
      // running work between steps is never hidden.
      M().handleFrame({ type: 'assistant-delta', turnId: 'A', text: 'Looking. ' })
      M().handleFrame({ type: 'tool-call', turnId: 'A', toolCallId: 'a', name: 'Read', input: {} })
      M().handleFrame({ type: 'assistant-done', turnId: 'A', message: { text: 'Looking.' } })
      M().handleFrame({ type: 'tool-result', toolCallId: 'a', status: 'ok', output: 'ra' })

      expect(chat.querySelectorAll('.timeline').length).toBe(1)
      const tl = chat.querySelector('.timeline') as HTMLElement
      expect(tl.classList.contains('collapsed')).toBe(false)
      expect(tl.querySelector('.timeline-summary-label')!.textContent).toContain('Working on it')
      // The dots are gone; the live constellation is the in-flight signal, and
      // it must NOT carry .rest while the turn is still running.
      expect(chat.querySelector('.constellation')).not.toBeNull()
      expect(chat.querySelector('.constellation.rest')).toBeNull()
      expect(chat.querySelector('.star-new')).not.toBeNull()

      // Step 2 begins under a new turnId — still ONE timeline, still expanded.
      M().handleFrame({ type: 'assistant-delta', turnId: 'B', text: 'More. ' })
      M().handleFrame({ type: 'tool-call', turnId: 'B', toolCallId: 'b', name: 'Bash', input: {} })
      expect(chat.querySelectorAll('.timeline').length).toBe(1)
      expect((chat.querySelector('.timeline') as HTMLElement).classList.contains('collapsed')).toBe(false)
    })

    it('timeline: a new user message starts a fresh run (does NOT merge into the prior turn)', () => {
      // First agentic turn (tool + settle).
      M().handleFrame({ type: 'assistant-delta', turnId: 'A', text: 'First. ' })
      M().handleFrame({ type: 'tool-call', turnId: 'A', toolCallId: 'a', name: 'Read', input: {} })
      M().handleFrame({ type: 'assistant-done', turnId: 'A', message: { text: 'First.' } })
      M().handleFrame({ type: 'turn-complete', threadId: 't1' })
      // A user turn is the run boundary.
      M().ChatState.appendUser('next question')
      M().ChatLoop.flush()
      // Second agentic turn (tool, still in flight).
      M().handleFrame({ type: 'assistant-delta', turnId: 'B', text: 'Second. ' })
      M().handleFrame({ type: 'tool-call', turnId: 'B', toolCallId: 'b', name: 'Bash', input: {} })

      // TWO separate timelines — the user turn breaks the run.
      const tls = Array.from(chat.querySelectorAll('.timeline')) as HTMLElement[]
      expect(tls.length).toBe(2)
      expect(tls[0].classList.contains('collapsed')).toBe(true)  // first settled
      expect(tls[1].classList.contains('collapsed')).toBe(false) // second in flight
    })

    // ── Version-skew: grouping is gated on the server's `turn-complete` capability ──
    // A NEW moon against an OLD server (no turn-complete) must NOT group and must
    // settle each timeline on its own `assistant-done` — otherwise the grouped
    // timeline, which only settles on turn-complete, would hang on "Working on it…".

    it('timeline: hello capability turnComplete drives State.serverSupportsTurnComplete', () => {
      // New server advertises it.
      M().handleFrame({ type: 'hello', protocolVersion: 2, kinds: [],
        capabilities: { chat: true, streamingDeltas: true, localShell: false, setup: false, turnComplete: true } })
      expect(M().State.serverSupportsTurnComplete).toBe(true)
      // Old server omits it → falsy.
      M().handleFrame({ type: 'hello', protocolVersion: 2, kinds: [],
        capabilities: { chat: true, streamingDeltas: true, localShell: false, setup: false } })
      expect(M().State.serverSupportsTurnComplete).toBe(false)
    })

    it('timeline (old server, no turn-complete): per-turn timelines settle on assistant-done — no hang', () => {
      // Server advertises NO turn-complete capability.
      M().handleFrame({ type: 'hello', protocolVersion: 2, kinds: [],
        capabilities: { chat: true, streamingDeltas: true, localShell: false, setup: false } })
      expect(M().State.serverSupportsTurnComplete).toBe(false)

      // Two tool-using assistant turns, distinct turnIds. NO turn-complete is
      // ever sent (the old server can't emit it).
      M().handleFrame({ type: 'assistant-delta', turnId: 'A', text: 'one ' })
      M().handleFrame({ type: 'tool-call', turnId: 'A', toolCallId: 'a', name: 'Read', input: {} })
      M().handleFrame({ type: 'assistant-done', turnId: 'A', message: { text: 'one' } })
      M().handleFrame({ type: 'tool-result', toolCallId: 'a', status: 'ok', output: 'r' })
      M().handleFrame({ type: 'assistant-delta', turnId: 'B', text: 'two ' })
      M().handleFrame({ type: 'tool-call', turnId: 'B', toolCallId: 'b', name: 'Bash', input: {} })
      M().handleFrame({ type: 'assistant-done', turnId: 'B', message: { text: 'two' } })

      // NOT grouped → two separate timelines (the pre-grouping behavior), and
      // BOTH settle (collapse) on their own done despite no turn-complete — so
      // the UI never hangs on a perpetual "Working on it…" spinner.
      const tls = Array.from(chat.querySelectorAll('.timeline')) as HTMLElement[]
      expect(tls.length).toBe(2)
      expect(tls.every((t) => t.classList.contains('collapsed'))).toBe(true)
      expect(chat.querySelector('.timeline .typing-dots')).toBeNull()
      expect(chat.querySelector('.timeline .timeline-summary-label')).toBeNull()
      // Settled: the record lives in the collapsed summary bar, not a trailing row.
      expect(chat.querySelector('.constellation-row')).toBeNull()
      expect(chat.querySelector('.timeline-summary .constellation.rest')).not.toBeNull()
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: Per-message action row — always-visible copy + relative send-time
  //
  // Each settled user/assistant bubble carries a `.msg-meta` footer holding the
  // `.msg-copy` button (writes the message's RAW source to the clipboard) and a
  // `.msg-time` "9m ago" stamp. Content lives in `.msg-body` so the time text
  // stays out of the bubble's textContent. The row is rebuilt inside
  // _paintUser/_paintText each paint (survives the reconciler), and the time
  // refreshes on focus/click via a delegated listener — no timer.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: per-message action row (copy + time)', () => {
    const M = () => (window as any).__MoonInternals
    let chat: HTMLElement

    beforeEach(() => {
      // Synchronous rAF so each frame's render is observable immediately.
      installSyncRequestAnimationFrame()
      M().ChatState.reset()
      chat = document.getElementById('chat-messages') as HTMLElement
    })

    it('Scenario: a settled assistant answer copies its RAW markdown (not the rendered text)', async () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Hello **world** and `code`' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'Hello **world** and `code`' } })

      const bubble = chat.querySelector('.msg.assistant') as HTMLElement
      // The bubble shows rendered markdown...
      expect(bubble.innerHTML).toContain('<strong>world</strong>')
      // ...but the copy button writes the raw source so a paste keeps structure.
      const btn = bubble.querySelector('.msg-copy') as HTMLButtonElement
      expect(btn).not.toBeNull()

      let captured: string | null = null
      ;(navigator as any).clipboard = {
        writeText: (t: string) => { captured = t; return Promise.resolve() },
      }
      btn.click()
      await Promise.resolve()           // flush the writeText().then(flashDone)
      expect(captured).toBe('Hello **world** and `code`')

      // Flips to the mint "copied" confirmation, then reverts after the beat.
      expect(btn.dataset.copied).toBe('1')
      vi.advanceTimersByTime(1200)
      expect(btn.dataset.copied).toBeUndefined()
    })

    it('Scenario: a user message copies its typed text; .msg-body keeps the visible text clean', async () => {
      M().handleFrame({ type: 'thread-snapshot', messages: [{ role: 'user', text: 'copy me please' }] })

      const userMsg = chat.querySelector('.msg.user') as HTMLElement
      // Content lives in .msg-body, so the body reads exactly the typed message
      // even though the meta footer adds a time stamp alongside it.
      expect(userMsg.querySelector('.msg-body')!.textContent).toBe('copy me please')

      const btn = userMsg.querySelector('.msg-meta .msg-copy') as HTMLButtonElement
      expect(btn).not.toBeNull()

      let captured: string | null = null
      ;(navigator as any).clipboard = {
        writeText: (t: string) => { captured = t; return Promise.resolve() },
      }
      btn.click()
      await Promise.resolve()
      expect(captured).toBe('copy me please')
    })

    it('Scenario: a still-streaming assistant bubble has NO copy button (gated on done)', () => {
      // A single non-final delta renders a text bubble whose segment is not yet
      // done — the copy affordance must not appear (or re-appear) mid-stream.
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'partial answer' })

      const bubble = chat.querySelector('.msg.assistant') as HTMLElement
      expect(bubble).not.toBeNull()
      expect(bubble.dataset.streamRaw).toBe('partial answer')   // proves it rendered
      expect(chat.querySelector('.msg-copy')).toBeNull()

      // Once the turn finalizes, the button appears.
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'partial answer' } })
      expect(chat.querySelector('.msg.assistant .msg-copy')).not.toBeNull()
    })

    it('Scenario: a rejected clipboard write falls back to execCommand and still confirms (regression: #60)', async () => {
      // Root cause of the "copy no longer works" regression: chat panels
      // became independent floating native windows (#274/#320), so a copy
      // click can land on a panel that isn't the OS's key window yet —
      // WKWebView then rejects the async navigator.clipboard.writeText for
      // that non-key window. Previously a reject was swallowed silently (no
      // fallback, no confirmation, nothing copied). Now it retries via the
      // synchronous execCommand('copy') path, which isn't gated on
      // key-window status.
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'something' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'something' } })
      const btn = chat.querySelector('.msg.assistant .msg-copy') as HTMLButtonElement

      ;(navigator as any).clipboard = {
        writeText: () => Promise.reject(new Error('denied for non-key window')),
      }
      const execSpy = vi.fn(() => true)
      ;(document as any).execCommand = execSpy
      btn.click()
      await Promise.resolve()
      await Promise.resolve()   // flush the .then(flashDone, legacyCopy) rejection branch
      expect(execSpy).toHaveBeenCalledWith('copy')
      expect(btn.dataset.copied).toBe('1')
    })

    it('Scenario: a rejected clipboard write with no working fallback leaves the glyph unchanged (no false "copied")', async () => {
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'something' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'something' } })
      const btn = chat.querySelector('.msg.assistant .msg-copy') as HTMLButtonElement

      ;(navigator as any).clipboard = {
        writeText: () => Promise.reject(new Error('insecure context')),
      }
      // Genuinely unrecoverable environment (e.g. execCommand unsupported too).
      ;(document as any).execCommand = () => { throw new Error('not supported'); }
      btn.click()
      await Promise.resolve()
      await Promise.resolve()
      // No confirmation state, and the copy glyph (two squares = a <rect>) stays.
      expect(btn.dataset.copied).toBeUndefined()
      expect(btn.querySelector('rect')).not.toBeNull()
    })

    it('Scenario: both the copy AND the checkmark glyph carry explicit width/height so WKWebView renders them (regression)', async () => {
      // The glyphs are injected via innerHTML at runtime; WKWebView needs explicit
      // intrinsic dimensions on the <svg> (a viewBox-only SVG sized only by CSS
      // renders blank there). jsdom doesn't lay out, so we pin the attributes.
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'hi' })
      M().handleFrame({ type: 'assistant-done', turnId: 't1', message: { text: 'hi' } })
      const btn = chat.querySelector('.msg.assistant .msg-copy') as HTMLButtonElement
      const svg = btn.querySelector('svg') as SVGElement
      expect(svg).not.toBeNull()
      expect(svg.getAttribute('width')).toBe('12')
      expect(svg.getAttribute('height')).toBe('12')

      // After a successful copy the glyph swaps to the checkmark — which is also
      // injected via innerHTML, so it must carry explicit dims too or it renders
      // blank in WKWebView once the icon flips.
      ;(navigator as any).clipboard = { writeText: () => Promise.resolve() }
      btn.click()
      await Promise.resolve()           // flush writeText().then(flashDone)
      const check = btn.querySelector('svg') as SVGElement
      expect(check).not.toBeNull()
      expect(check.querySelector('path')).not.toBeNull()  // the checkmark glyph
      expect(check.getAttribute('width')).toBe('12')
      expect(check.getAttribute('height')).toBe('12')
    })

    it('Scenario: settled user + assistant messages each render a meta row with copy + time', () => {
      const now = Date.now()   // frozen by the suite's fake timers
      M().handleFrame({
        type: 'thread-snapshot',
        messages: [
          { role: 'user', text: 'hi', ts: now - 9 * 60_000 },
          { role: 'assistant', text: 'hello', ts: now - 9 * 60_000 },
        ],
      })
      for (const sel of ['.msg.user', '.msg.assistant']) {
        const meta = chat.querySelector(`${sel} .msg-meta`) as HTMLElement
        expect(meta).not.toBeNull()
        expect(meta.querySelector('.msg-copy')).not.toBeNull()
        const time = meta.querySelector('.msg-time') as HTMLElement
        expect(time).not.toBeNull()
        // The diff renders from the stored ts against "now".
        expect(time.textContent).toBe('9m ago')
        expect(time.dataset.ts).toBe(String(now - 9 * 60_000))
      }
    })

    it('Scenario: a message with no ts (pre-`ts` server) renders the copy button but omits the time', () => {
      M().handleFrame({ type: 'thread-snapshot', messages: [{ role: 'assistant', text: 'legacy' }] })
      const meta = chat.querySelector('.msg.assistant .msg-meta') as HTMLElement
      expect(meta).not.toBeNull()
      expect(meta.querySelector('.msg-copy')).not.toBeNull()
      expect(meta.querySelector('.msg-time')).toBeNull()
    })

    it('Scenario: focusing or clicking a message refreshes its relative time (no timer)', () => {
      const now = Date.now()
      M().handleFrame({ type: 'thread-snapshot', messages: [{ role: 'assistant', text: 'hi', ts: now - 60_000 }] })
      const span = chat.querySelector('.msg-time') as HTMLElement
      expect(span.textContent).toBe('1m ago')

      // Five minutes pass with no re-render — the stamp goes stale...
      vi.advanceTimersByTime(5 * 60_000)
      expect(span.textContent).toBe('1m ago')

      // ...until you tab onto the copy button (focusin bubbles to the delegated
      // listener on #chat-messages), which recomputes it.
      const btn = chat.querySelector('.msg-copy') as HTMLButtonElement
      btn.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      expect(span.textContent).toBe('6m ago')

      // Clicking the bubble refreshes it too.
      vi.advanceTimersByTime(60 * 60_000)
      ;(chat.querySelector('.msg.assistant') as HTMLElement)
        .dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(span.textContent).toBe('1h ago')

      // And clicking the COPY BUTTON itself refreshes — WKWebView doesn't focus
      // a <button> on click, so the click must be allowed to bubble to the
      // delegated listener (regression guard: a stopPropagation on the copy
      // handler would silently break refresh-on-copy in the real app).
      ;(navigator as any).clipboard = { writeText: () => Promise.resolve() }
      vi.advanceTimersByTime(60 * 60_000)
      btn.click()
      expect(span.textContent).toBe('2h ago')
    })

    it('Scenario: formatRelTime renders the compact relative forms', () => {
      const f = M().formatRelTime
      const now = 10_000_000_000
      expect(f(now - 5_000, now)).toBe('just now')
      expect(f(now - 59_000, now)).toBe('just now')
      expect(f(now - 60_000, now)).toBe('1m ago')
      expect(f(now - 9 * 60_000, now)).toBe('9m ago')
      expect(f(now - 60 * 60_000, now)).toBe('1h ago')
      expect(f(now - 5 * 3_600_000, now)).toBe('5h ago')
      expect(f(now - 24 * 3_600_000, now)).toBe('1d ago')
      expect(f(now - 3 * 86_400_000, now)).toBe('3d ago')
      expect(f(undefined, now)).toBe('')               // no ts → empty (time span omitted)
      expect(f(now + 5_000, now)).toBe('just now')      // clock skew clamps to "just now"
    })

    it('Scenario: the reducer captures send-time ts (history, user, assistant-done)', () => {
      const S = M().ChatState
      // History keeps each server stamp.
      S.reset()
      S.loadHistory([{ role: 'user', text: 'a', ts: 111 }, { role: 'assistant', text: 'b', ts: 222 }])
      expect(S.turns[0].ts).toBe(111)
      expect(S.turns[1].ts).toBe(222)
      // appendUser honors an explicit stamp...
      S.reset()
      S.appendUser('hi', null, 555)
      expect(S.turns[0].ts).toBe(555)
      // ...and defaults to a real client clock when omitted.
      S.reset()
      S.appendUser('hi', null)
      expect(typeof S.turns[0].ts).toBe('number')
      // assistant-done's message.ts lands on the turn via finishTurn.
      S.reset()
      S.applyDelta('t1', 'answer')
      S.finishTurn('t1', 'answer', 777)
      expect(S.turns[0].ts).toBe(777)
    })

    it('Scenario: the reducer rejects non-finite ts (NaN/Infinity) instead of storing a junk stamp', () => {
      const S = M().ChatState
      // History: a non-finite server ts drops to undefined (no time rendered).
      S.reset()
      S.loadHistory([{ role: 'user', text: 'a', ts: NaN }, { role: 'assistant', text: 'b', ts: Infinity }])
      expect(S.turns[0].ts).toBeUndefined()
      expect(S.turns[1].ts).toBeUndefined()
      // appendUser: a non-finite stamp falls back to the real clock (no u-NaN- key).
      S.reset()
      S.appendUser('hi', null, NaN)
      expect(Number.isFinite(S.turns[0].ts)).toBe(true)
      expect(S.turns[0].key).not.toContain('NaN')
      // finishTurn: a non-finite ts leaves the turn unstamped (time stays omitted).
      S.reset()
      S.applyDelta('t1', 'answer')
      S.finishTurn('t1', 'answer', Infinity)
      expect(S.turns[0].ts).toBeUndefined()
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: UserAsk / alignment-survey (survey-request → survey-response)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: UserAsk / alignment-survey panel', () => {
    const M = () => (window as any).__MoonInternals

    const sampleFrame = () => ({
      type: 'survey-request',
      surveyId: 'survey-1700',
      issuedAt: 1700,
      items: [
        { id: 'tq-1', kind: 'task_quality', prompt: 'How did Luna do on the last task?', ref: 'task-99' },
        { id: 'bv-1', kind: 'belief_validation', prompt: 'Alex prefers concise replies.',
          ref: 'belief-7', beliefId: 'belief-7' },
        { id: 'bv-2', kind: 'belief_validation', prompt: 'Alex works mostly on macOS.',
          ref: 'belief-8', beliefId: 'belief-8' },
      ],
    })

    beforeEach(() => {
      installSyncRequestAnimationFrame()
      const m = M()
      if (m && m.ChatState && typeof m.ChatState.reset === 'function') m.ChatState.reset()
      const panel = document.getElementById('user-ask-panel')
      if (panel) { panel.hidden = true; }
      const body = document.getElementById('user-ask-body')
      if (body) body.innerHTML = ''
      if (m && m.SurveyEngine) {
        m.SurveyEngine.pending = null
        m.SurveyEngine.answers = { likert: null, beliefAnswers: {} }
      }
    })

    it('buildSurveyVerdicts maps task_quality (n=4) to score=0.75 and stamps at=issuedAt', () => {
      const items = sampleFrame().items
      const verdicts = M().buildSurveyVerdicts(items, { likert: 4, beliefAnswers: {} }, 1700)
      expect(verdicts).toHaveLength(1)
      expect(verdicts[0]).toMatchObject({
        itemId: 'tq-1',
        kind: 'task_quality',
        ref: 'task-99',
        score: 0.75,
        via: 'survey',
        at: 1700,
      })
    })

    it('buildSurveyVerdicts maps belief answers to verdict + omits unanswered beliefs', () => {
      const items = sampleFrame().items
      const verdicts = M().buildSurveyVerdicts(items, {
        likert: 1,                                                       // → score 0
        beliefAnswers: { 'belief-7': 'corrected' },                       // belief-8 unanswered
      }, 1700)
      expect(verdicts).toHaveLength(2)
      const tq = verdicts.find((v: any) => v.kind === 'task_quality')
      const bv = verdicts.find((v: any) => v.kind === 'belief_validation')
      expect(tq.score).toBe(0)
      expect(bv).toMatchObject({
        itemId: 'bv-1', beliefId: 'belief-7', verdict: 'corrected', via: 'survey', at: 1700,
      })
    })

    it('Scenario: a survey-request frame reveals the docked user-ask panel with the prompt + 5 Likert buttons + 3 belief buttons', () => {
      M().handleFrame(sampleFrame())

      const panel = document.getElementById('user-ask-panel') as HTMLElement
      expect(panel.hidden).toBe(false)

      const body = document.getElementById('user-ask-body') as HTMLElement
      const items = body.querySelectorAll('.user-ask-item')
      expect(items.length).toBe(3)

      // Task-quality row exposes 5 Likert buttons.
      const tqRow = items[0] as HTMLElement
      expect(tqRow.dataset.kind).toBe('task_quality')
      expect(tqRow.querySelectorAll('.user-ask-choice[data-likert]').length).toBe(5)

      // Each belief row exposes 3 verdict buttons keyed by beliefId.
      const bvRow = items[1] as HTMLElement
      expect(bvRow.dataset.kind).toBe('belief_validation')
      expect(bvRow.dataset.beliefId).toBe('belief-7')
      const verdictBtns = bvRow.querySelectorAll('.user-ask-choice[data-verdict]')
      expect(verdictBtns.length).toBe(3)

      // Submit is disabled until task_quality is answered.
      const submit = document.getElementById('user-ask-submit') as HTMLButtonElement
      expect(submit.disabled).toBe(true)
    })

    it('Scenario: clicking a Likert button selects it visually + enables Submit', () => {
      M().handleFrame(sampleFrame())
      const submit = document.getElementById('user-ask-submit') as HTMLButtonElement
      expect(submit.disabled).toBe(true)

      const tqRow = document.querySelectorAll('.user-ask-item')[0] as HTMLElement
      const btn3 = tqRow.querySelector('.user-ask-choice[data-likert="3"]') as HTMLButtonElement
      btn3.click()

      expect(btn3.classList.contains('selected')).toBe(true)
      expect(submit.disabled).toBe(false)
      // Other Likert buttons should NOT be selected.
      const btn1 = tqRow.querySelector('.user-ask-choice[data-likert="1"]') as HTMLButtonElement
      expect(btn1.classList.contains('selected')).toBe(false)
    })

    it('Scenario: clicking belief verdict buttons toggles single selection per belief row', () => {
      M().handleFrame(sampleFrame())
      const bv1 = document.querySelectorAll('.user-ask-item')[1] as HTMLElement
      const confirmBtn = bv1.querySelector('.user-ask-choice[data-verdict="confirmed"]') as HTMLButtonElement
      const rejectBtn  = bv1.querySelector('.user-ask-choice[data-verdict="rejected"]')  as HTMLButtonElement

      confirmBtn.click()
      expect(confirmBtn.classList.contains('selected')).toBe(true)

      rejectBtn.click()
      expect(rejectBtn.classList.contains('selected')).toBe(true)
      expect(confirmBtn.classList.contains('selected')).toBe(false)
    })

    it('Scenario: Submit sends one survey-response frame and hides the panel', () => {
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      M().handleFrame(sampleFrame())

      // Answer task_quality + one belief.
      const items = document.querySelectorAll('.user-ask-item')
      ;(items[0].querySelector('.user-ask-choice[data-likert="5"]') as HTMLButtonElement).click()
      ;(items[1].querySelector('.user-ask-choice[data-verdict="confirmed"]') as HTMLButtonElement).click()

      const submit = document.getElementById('user-ask-submit') as HTMLButtonElement
      submit.click()

      expect(sendSpy).toHaveBeenCalledTimes(1)
      const frame = sendSpy.mock.calls[0][0] as any
      expect(frame.type).toBe('survey-response')
      expect(frame.surveyId).toBe('survey-1700')
      expect(frame.issuedAt).toBe(1700)
      expect(frame.verdicts).toHaveLength(2)
      const tq = frame.verdicts.find((v: any) => v.kind === 'task_quality')
      const bv = frame.verdicts.find((v: any) => v.kind === 'belief_validation')
      expect(tq).toMatchObject({ score: 1, ref: 'task-99', at: 1700 })
      expect(bv).toMatchObject({ verdict: 'confirmed', beliefId: 'belief-7', at: 1700 })

      // Panel collapses.
      const panel = document.getElementById('user-ask-panel') as HTMLElement
      expect(panel.hidden).toBe(true)
    })

    it('Scenario: Dismiss closes the panel WITHOUT sending any wire frame', () => {
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      M().handleFrame(sampleFrame())

      const dismiss = document.getElementById('user-ask-dismiss') as HTMLButtonElement
      dismiss.click()

      expect(sendSpy).not.toHaveBeenCalled()
      const panel = document.getElementById('user-ask-panel') as HTMLElement
      expect(panel.hidden).toBe(true)
    })

    it('Scenario: Submit is a no-op when task_quality is unanswered (defence in depth past disabled button)', () => {
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      M().handleFrame(sampleFrame())
      // Only answer a belief — leave Likert null.
      const items = document.querySelectorAll('.user-ask-item')
      ;(items[1].querySelector('.user-ask-choice[data-verdict="rejected"]') as HTMLButtonElement).click()

      // Call submit() directly (bypassing the disabled button).
      M().SurveyEngine.submit()
      expect(sendSpy).not.toHaveBeenCalled()

      // Hint flips to error state.
      const hint = document.getElementById('user-ask-hint') as HTMLElement
      expect(hint.classList.contains('error')).toBe(true)
    })

    it('Scenario: a second survey-request replaces the first cleanly (fresh items, fresh answers)', () => {
      M().handleFrame(sampleFrame())
      // Answer the first one.
      ;(document.querySelector('.user-ask-choice[data-likert="2"]') as HTMLButtonElement).click()

      // Server pushes a NEW survey with a different issuedAt + different items.
      M().handleFrame({
        type: 'survey-request',
        surveyId: 'survey-2200',
        issuedAt: 2200,
        items: [
          { id: 'tq-9', kind: 'task_quality', prompt: 'Fresh check-in', ref: 'task-200' },
        ],
      })

      const items = document.querySelectorAll('.user-ask-item')
      expect(items.length).toBe(1)
      expect((items[0] as HTMLElement).dataset.itemId).toBe('tq-9')

      // No Likert button should be selected — answers were reset.
      const selected = document.querySelectorAll('.user-ask-choice.selected')
      expect(selected.length).toBe(0)

      // Submit is disabled again.
      const submit = document.getElementById('user-ask-submit') as HTMLButtonElement
      expect(submit.disabled).toBe(true)
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: secure secret-entry panel (agent request_secret). The hub's suite
  // only pinned the collapse-path wipe; the chat window hosts the inputs now,
  // so the engine surface + the registerCloseHook wipe are pinned here.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: secure secret-entry panel', () => {
    const M = () => (window as any).__MoonInternals

    const showFrame = () => M().handleFrame({
      type: 'secret-request',
      requestId: 'req-1',
      prompt: 'Paste the API key for FooCorp',
      destinationLabel: 'env:FOOCORP_API_KEY',
    })
    const input = () => document.getElementById('secret-prompt-input') as HTMLInputElement
    const panel = () => document.getElementById('secret-prompt-panel') as HTMLElement
    const status = () => document.getElementById('secret-prompt-status') as HTMLElement

    beforeEach(() => {
      installSyncRequestAnimationFrame()
      M().ChatState.reset()
      M().SecretPromptEngine.hide()
    })

    it('a secret-request frame reveals the panel with prompt + consent destination', () => {
      showFrame()
      expect(panel().hidden).toBe(false)
      expect(document.getElementById('secret-prompt-prompt')!.textContent)
        .toBe('Paste the API key for FooCorp')
      const consent = document.getElementById('secret-prompt-consent') as HTMLElement
      expect(consent.hidden).toBe(false)
      expect(consent.textContent).toContain('env:FOOCORP_API_KEY')
      expect(input().value).toBe('')
    })

    it('a missing destinationLabel hides the consent line', () => {
      M().handleFrame({ type: 'secret-request', requestId: 'req-nl', prompt: 'Key?' })
      expect((document.getElementById('secret-prompt-consent') as HTMLElement).hidden).toBe(true)
    })

    it('submit with an empty value shows an error and sends nothing', () => {
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      showFrame()
      document.getElementById('secret-prompt-submit')!.click()
      expect(sendSpy).not.toHaveBeenCalled()
      expect(status().textContent).toBe('Enter a value first.')
    })

    it('submit while the socket is not OPEN refuses (send() logs frames when not open — the leak guard)', () => {
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      showFrame()
      setWs(M(), null)
      input().value = 'sk-secret'
      document.getElementById('secret-prompt-submit')!.click()
      expect(sendSpy).not.toHaveBeenCalled()
      expect(status().textContent).toBe('Not connected.')
      // Not wiped: the operator can retry after the reconnect lands.
      expect(input().value).toBe('sk-secret')
    })

    it('submit on an OPEN socket sends ONE secret-result and wipes the input immediately', () => {
      showFrame()
      setWs(M(), { readyState: WebSocket.OPEN, send: vi.fn() })
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      input().value = 'sk-live-12345'
      document.getElementById('secret-prompt-submit')!.click()
      expect(sendSpy).toHaveBeenCalledTimes(1)
      expect(sendSpy.mock.calls[0][0]).toEqual({
        type: 'secret-result', requestId: 'req-1', secret: 'sk-live-12345',
      })
      expect(input().value).toBe('')          // one-shot — never retained
      expect(status().textContent).toBe('Saving…')
    })

    it('Enter in the password field submits (single-field form feel)', () => {
      showFrame()
      setWs(M(), { readyState: WebSocket.OPEN, send: vi.fn() })
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      input().value = 'sk-enter'
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      expect(sendSpy).toHaveBeenCalledTimes(1)
      expect((sendSpy.mock.calls[0][0] as any).secret).toBe('sk-enter')
    })

    it('cancel sends secret-result cancelled:true (when OPEN), hides + wipes', () => {
      showFrame()
      setWs(M(), { readyState: WebSocket.OPEN, send: vi.fn() })
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      input().value = 'half-typed'
      document.getElementById('secret-prompt-cancel')!.click()
      expect(sendSpy).toHaveBeenCalledWith({
        type: 'secret-result', requestId: 'req-1', cancelled: true,
      })
      expect(input().value).toBe('')
      expect(panel().hidden).toBe(true)
    })

    it('secret-status: a stale requestId is ignored; the matching ok ack auto-hides after 1.5s', () => {
      showFrame()
      M().handleFrame({ type: 'secret-status', requestId: 'other', ok: true, message: 'nope' })
      expect(status().textContent).toBe('')   // unmatched → ignored
      M().handleFrame({ type: 'secret-status', requestId: 'req-1', ok: true, message: 'Saved to vault.' })
      expect(status().textContent).toBe('Saved to vault.')
      expect(panel().hidden).toBe(false)      // brief "saved" stays readable…
      vi.advanceTimersByTime(1500)
      expect(panel().hidden).toBe(true)       // …then the panel hides
      expect(input().value).toBe('')
    })

    it('a failed secret-status leaves the message + panel visible (now inert)', () => {
      showFrame()
      M().handleFrame({ type: 'secret-status', requestId: 'req-1', ok: false, message: 'op vault rejected it' })
      expect(status().textContent).toBe('op vault rejected it')
      vi.advanceTimersByTime(5000)
      expect(panel().hidden).toBe(false)
      // _reqId cleared → a stray submit is inert.
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      input().value = 'retyped'
      M().SecretPromptEngine.submit()
      expect(sendSpy).not.toHaveBeenCalled()
    })

    it('the WS close hook wipes a typed-but-unsent secret (registerCloseHook seam)', () => {
      showFrame()
      input().value = 'typed-not-sent'
      const hooks = activeEngine(M())._closeHooks
      expect(hooks.length).toBeGreaterThanOrEqual(1)
      for (const hook of hooks) hook()
      expect(input().value).toBe('')
      // VALUE only — the panel stays up so the success flow's brief "saved"
      // message (server restarts → socket closes) isn't killed early.
      expect(panel().hidden).toBe(false)
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: handleSubmit single-fire guard (no double-send)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: handleSubmit single-fire guard', () => {
    const M = () => (window as any).__MoonInternals

    const setActiveThread = (id: string) => {
      // A connected socket: WebSocketEngine.isConnected() gates handleSubmit's
      // send path on State.ws.readyState (see WebSocketEngine.isConnected's
      // own doc comment) — without it every submit below would silently take
      // the offline branch and never call WebSocketEngine.send at all.
      setWs(M(), { readyState: WebSocket.OPEN, send: () => {} })
      // Model the real new-thread → thread-created acknowledgement sequence.
      M().State.threadCreateIntent = 'attach'
      M().handleFrame({ type: 'thread-created', thread: { id } })
    }

    const userMessageSends = (spy: any) =>
      spy.mock.calls.filter((c: any[]) => (c[0] as any).type === 'user-message')

    beforeEach(() => {
      installSyncRequestAnimationFrame()
      // Reset chat state + textarea so the suite is independent.
      const m = M()
      if (m?.ChatState?.reset) m.ChatState.reset()
      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      if (ta) ta.value = ''
    })

    it('Scenario: a single Enter keypress in the textarea fires exactly ONE user-message frame', () => {
      const m = M()
      setActiveThread('thread-A')
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      ta.value = 'hi luna'
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))

      expect(userMessageSends(sendSpy).length).toBe(1)
    })

    it('Scenario: a single form-submit fires exactly ONE user-message frame', () => {
      const m = M()
      setActiveThread('thread-A')
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      ta.value = 'hi luna'
      document.getElementById('chat-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

      expect(userMessageSends(sendSpy).length).toBe(1)
    })

    it('Scenario: keydown Enter IMMEDIATELY followed by a synthetic form-submit fires exactly ONE user-message frame (WKWebView implicit-submission defence)', () => {
      const m = M()
      setActiveThread('thread-A')
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      ta.value = 'hi luna'
      // Simulate the worst case: both event paths fire from a single key press.
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      document.getElementById('chat-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

      expect(userMessageSends(sendSpy).length).toBe(1)
    })

    it('Scenario: calling ChatEngine.handleSubmit() synchronously twice fires exactly ONE user-message frame', () => {
      const m = M()
      setActiveThread('thread-A')
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      ta.value = 'hi luna'
      const evtA = new Event('submit', { bubbles: true, cancelable: true })
      const evtB = new Event('submit', { bubbles: true, cancelable: true })
      // Direct synchronous double-call (the failure mode the microtask guard
      // covers — fires that the empty-textarea downstream check could miss
      // for e.g. attachment-only sends or the no-active-thread branch).
      m.ChatEngine.handleSubmit(evtA)
      m.ChatEngine.handleSubmit(evtB)

      expect(userMessageSends(sendSpy).length).toBe(1)
    })

    it('Scenario: two intentional submits separated by a microtask DO both fire (guard self-clears)', async () => {
      const m = M()
      setActiveThread('thread-A')
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      ta.value = 'first'
      document.getElementById('chat-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      // queueMicrotask in handleSubmit clears the flag; wait one microtask.
      await Promise.resolve()
      ta.value = 'second'
      document.getElementById('chat-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

      const sends = userMessageSends(sendSpy)
      expect(sends.length).toBe(2)
      expect((sends[0][0] as any).text).toBe('first')
      expect((sends[1][0] as any).text).toBe('second')
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: Long-running turn timeline stays scrollable (CSS regression)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Long-running turn timeline stays scrollable (regression)', () => {
    // Layout regression guard. jsdom does NO layout, so we can't measure
    // scrollHeight/clientHeight here — this pins the CSS rule that fixes the bug.
    //
    // Bug: `.chat-messages` is `flex:1` AND a column flex container. Its children
    // default to flex-shrink:1, and a `.timeline` sets `overflow:hidden` (which
    // gives it an automatic minimum size of 0 per CSS Flexbox §4.5). So on a long
    // agentic turn, flexbox COMPRESSED the streaming timeline down to its one-line
    // "Working on it…" summary — clipping every tool step inside it and making
    // scrollHeight == clientHeight, so .chat-messages could not scroll at all.
    // The content was rendered but unreachable. Fix: pin the direct children to
    // flex-shrink:0 so each keeps its natural height and the overflow scrolls.
    // (Reproduced + fix verified in both WebKit and Blink via a Playwright layout
    // probe driving the real handleFrame pipeline; see the PR description.)
    //
    // We can't measure layout in jsdom, but jsdom DOES resolve getComputedStyle
    // through the `> *` combinator, so we assert the EFFECTIVE flex-shrink a real
    // direct child of `.chat-messages` would compute. This is cascade-aware (a
    // later rule that reset flex-shrink fails this), formatting-agnostic, and
    // robust to the stylesheet being split across multiple <style> blocks —
    // unlike a text/regex match.
    it('Scenario: a direct child of .chat-messages computes flex-shrink:0 (cannot be compressed away)', () => {
      // Pull EVERY <style> block out of the source and apply them all, PLUS
      // src/chat/message-list.css - the `.chat-messages > * { flex-shrink: 0 }`
      // rule this scenario pins moved there verbatim as part of the S15
      // ChatRenderer -> React conversion (see that file's module doc); a real
      // page load pulls it in via main-chat.tsx's `import "./chat/message-list.css"`,
      // which jsdom never sees unless we read the file directly like this.
      const messageListCss = fs.readFileSync(
        path.resolve(__dirname, '../frontend-react/src/chat/message-list.css'),
        'utf8',
      )
      const css = [...htmlContent.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
        .map((m) => m[1])
        .join('\n') + '\n' + messageListCss
      const styleEl = document.createElement('style')
      styleEl.textContent = css
      document.head.appendChild(styleEl)
      const probe = document.createElement('div')
      probe.innerHTML =
        '<div class="chat-messages"><div class="msg assistant" id="__flexshrink_probe__">x</div></div>'
      document.body.appendChild(probe)
      try {
        const child = document.getElementById('__flexshrink_probe__')!
        expect(getComputedStyle(child).flexShrink).toBe('0')
      } finally {
        styleEl.remove()
        probe.remove()
      }
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: thread reattach (subscribe watchdog, in-memory preference, restart-survival)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: thread reattach correctness', () => {
    const M = () => (window as any).__MoonInternals

    // The shared beforeEach Tauri mock has no `core.invoke`; give each test one.
    const stubInvoke = (impl?: (cmd: string, args?: any) => any) => {
      const invoke = vi.fn(impl ?? (() => Promise.resolve(null)))
      ;(window as any).__TAURI__.core = { invoke }
      return invoke
    }
    const fakeOpenSocket = () => ({ readyState: WebSocket.OPEN, send: vi.fn() })

    it('Scenario: syncThread prefers the in-memory thread over the Tauri last-thread file', async () => {
      const m = M()
      const invoke = stubInvoke(() => Promise.resolve('file-thread'))
      m.State.activeThreadId = 'live-thread'
      m.State.skipLastThreadFile = false
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      expect(invoke).not.toHaveBeenCalledWith('get_last_thread_id') // never touched the disk file
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'live-thread' })
    })

    it('Scenario: syncThread cold-start reads the Tauri file then subscribes directly (no list round-trip)', async () => {
      const m = M()
      const invoke = stubInvoke((cmd) =>
        Promise.resolve(cmd === 'get_last_thread_id' ? 'file-thread' : null),
      )
      m.State.activeThreadId = null
      m.State.skipLastThreadFile = false
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      // File is read on cold start.
      expect(invoke).toHaveBeenCalledWith('get_last_thread_id')
      // BLIND SUBSCRIBE: subscribes directly, no list round-trip. The server can
      // snapshot any thread by id regardless of recency, so a valid-but-old thread
      // (beyond a capped list window) resumes correctly without an advisory gate.
      expect(m.State.activeThreadId).toBe('file-thread')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'file-thread' })
      expect(sendSpy).not.toHaveBeenCalledWith({ type: 'list-threads' })
    })

    it('Scenario: bug #56 — a fast-path resubscribe also refreshes an already-open thread drawer', async () => {
      // Root cause: subscribe-only resync paths never sent list-threads, so a
      // drawer that was already open (persisted `luna.sidebar.open` pref, or
      // left open across a reconnect) never got fed a thread-list frame and
      // rendered "No threads yet." forever even though threads existed.
      const m = M()
      stubInvoke()
      setWs(m, fakeOpenSocket())          // WebSocketEngine.isConnected() must read true
      m.State.activeThreadId = 'live-thread'
      m.State.skipLastThreadFile = false
      m.State.threadDrawerOpen = true
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'live-thread' })
      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })
    })

    it('Scenario: a fast-path resubscribe leaves a CLOSED drawer alone (no spurious list-threads)', async () => {
      const m = M()
      stubInvoke()
      setWs(m, fakeOpenSocket())
      m.State.activeThreadId = 'live-thread'
      m.State.skipLastThreadFile = false
      m.State.threadDrawerOpen = false
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'live-thread' })
      expect(sendSpy).not.toHaveBeenCalledWith({ type: 'list-threads' })
    })

    it('Scenario: bug #56 — a cold-start file-based subscribe also refreshes an already-open thread drawer', async () => {
      const m = M()
      const invoke = stubInvoke((cmd) =>
        Promise.resolve(cmd === 'get_last_thread_id' ? 'file-thread' : null),
      )
      setWs(m, fakeOpenSocket())
      m.State.activeThreadId = null
      m.State.skipLastThreadFile = false
      m.State.threadDrawerOpen = true
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      expect(invoke).toHaveBeenCalledWith('get_last_thread_id')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'file-thread' })
      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })
    })

    it('Scenario: a server switch ignores BOTH the stale in-memory id and the file, listing fresh', async () => {
      const m = M()
      const invoke = stubInvoke(() => Promise.resolve('file-thread'))
      m.State.activeThreadId = 'stale-old-server-thread'
      m.State.skipLastThreadFile = true
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      expect(invoke).not.toHaveBeenCalledWith('get_last_thread_id')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })
      expect(m.State.skipLastThreadFile).toBe(false) // one-shot guard consumed
    })

    it('Scenario: the subscribe watchdog fires onReattachStalled when no snapshot arrives', () => {
      const m = M()
      stubInvoke()
      // Neutralize any pending auto-reconnect so connGen cannot shift under us.
      spyOnEngine(m, 'connect').mockImplementation(() => {})
      setWs(m, fakeOpenSocket()) // socket is fine; only the thread is missing
      const stalled = spyOnEngine(m, 'onReattachStalled').mockImplementation(() => {})

      m.WebSocketEngine.startSubscribeTimeout()
      expect(m.State.subscribeTimeout).not.toBeNull()

      vi.advanceTimersByTime(7000)

      expect(stalled).toHaveBeenCalledTimes(1)
      expect(m.State.subscribeTimeout).toBeNull()
    })

    it('Scenario: a thread-snapshot cancels the watchdog (success is not treated as stalled)', () => {
      const m = M()
      stubInvoke()
      spyOnEngine(m, 'connect').mockImplementation(() => {})
      setWs(m, fakeOpenSocket())
      m.State.activeThreadId = 'thread-xyz'
      const stalled = spyOnEngine(m, 'onReattachStalled').mockImplementation(() => {})

      m.WebSocketEngine.startSubscribeTimeout()
      m.handleFrame({ type: 'thread-snapshot', messages: [] })
      expect(m.State.subscribeTimeout).toBeNull()

      vi.advanceTimersByTime(7000)
      expect(stalled).not.toHaveBeenCalled()
    })

    it('Scenario: a thread-snapshot persists the thread id for restart-survival', () => {
      const m = M()
      const invoke = stubInvoke()
      setWs(m, fakeOpenSocket())
      m.State.activeThreadId = 'thread-xyz'

      m.handleFrame({ type: 'thread-snapshot', messages: [] })

      expect(invoke).toHaveBeenCalledWith('set_last_thread_id', { threadId: 'thread-xyz' })
    })

    it('Scenario: a stalled reattach self-heals by listing this server\'s threads (round 1)', () => {
      const m = M()
      stubInvoke()
      spyOnEngine(m, 'connect').mockImplementation(() => {})
      setWs(m, fakeOpenSocket())        // socket is fine; the stored thread is gone from THIS server
      m.State.activeThreadId = 'thread-pruned-from-this-server'
      m.State.reattachRound = 0
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      m.WebSocketEngine.startSubscribeTimeout()
      vi.advanceTimersByTime(7000)         // watchdog fires → real onReattachStalled recovers

      expect(m.State.reattachRound).toBe(1)
      expect(m.State.activeThreadId).toBeNull()                    // dropped the unresolvable id
      expect(m.State.stalledThreadId).toBe('thread-pruned-from-this-server')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })
      expect(m.State.subscribeTimeout).not.toBeNull()              // recovery subscribe is itself watched
    })

    it('Scenario: stalls surface "Reattach stalled" only after the retry budget is exhausted', () => {
      const m = M()
      stubInvoke()
      spyOnEngine(m, 'connect').mockImplementation(() => {})
      setWs(m, fakeOpenSocket())
      m.State.reattachRound = 3            // budget at the limit (MAX_REATTACH_ROUNDS = 3)
      const sendSpy = spyOnSend(m).mockImplementation(() => {})
      const statusSpy = spyOnEngine(m, 'updateStatus').mockImplementation(() => {})

      m.WebSocketEngine.onReattachStalled()

      expect(sendSpy).not.toHaveBeenCalledWith({ type: 'list-threads' })
      expect(statusSpy).toHaveBeenCalledWith('disconnected', 'Reattach stalled')
    })

    it('Scenario: a successful reattach refreshes the self-heal budget', () => {
      const m = M()
      spyOnEngine(m, 'updateStatus').mockImplementation(() => {})
      m.State.reattachRound = 2
      m.State.stalledThreadId = 'some-thread'

      m.WebSocketEngine.onReattached()

      expect(m.State.reattachRound).toBe(0)
      expect(m.State.stalledThreadId).toBeNull()
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: Phase-2 per-panel last-thread path (winLabel non-null, MoonSession loaded)
  //
  // The existing 'thread reattach' tests above all run with MoonSession absent
  // (moon-session.js not in the vendor load list) so they exercise Path 2:
  // the legacy get_last_thread_id fallback.  These tests load moon-session.js
  // and confirm that when winLabel is available (the production case —
  // mockMe.label = 'chat-test' so winLabel is 'chat-test') Path 1 runs instead.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Phase-2 per-panel last-thread path', () => {
    const M = () => (window as any).__MoonInternals

    const stubInvokeWithSession = (impl: (cmd: string, args?: any) => any) => {
      const invoke = vi.fn(impl)
      ;(window as any).__TAURI__.core = { invoke }
      return invoke
    }

    beforeEach(() => {
      // Load moon-session.js so MoonSession is available on globalThis.
      // The page script checks `typeof MoonSession !== 'undefined'` and this
      // makes that branch true, matching the production Tauri context.
      loadVendorInto(window, 'moon-session.js')
      const m = M()
      m.State.activeThreadId = null
      m.State.skipLastThreadFile = false
      m.State.pendingReattachId = null
      m.State.stalledThreadId = null
      m.State.stalledIdSet = new Set()
      m.State.pinnedThread = null
      m.State.reattachRound = 0
    })

    afterEach(() => {
      delete (window as any).MoonSession
    })

    it('Scenario: syncThread cold-start uses MoonSession.resolveBootThread (per-panel Path 1) when winLabel is set', async () => {
      // mockMe.label = 'chat-test' so the page script sets winLabel = 'chat-test'
      // at boot.  With MoonSession loaded, syncThread should call
      // get_panel_last_thread rather than get_last_thread_id.
      const m = M()
      const invoke = stubInvokeWithSession((cmd, args) => {
        if (cmd === 'get_panel_last_thread' && args?.panelId === 'chat-test') {
          return Promise.resolve('per-panel-thread-id')
        }
        // get_last_thread_id must NOT be reached when Path 1 succeeds.
        if (cmd === 'get_last_thread_id') {
          return Promise.resolve('legacy-thread-id')
        }
        return Promise.resolve(null)
      })
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      // Path 1 must fire.
      expect(invoke).toHaveBeenCalledWith('get_panel_last_thread', { panelId: 'chat-test' })
      // Subscribed to the per-panel id, not the legacy one.
      expect(m.State.activeThreadId).toBe('per-panel-thread-id')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'per-panel-thread-id' })
      // Legacy fallback must NOT be called when Path 1 succeeds.
      expect(invoke).not.toHaveBeenCalledWith('get_last_thread_id')
    })

    it('Scenario: syncThread falls back to legacy get_last_thread_id when MoonSession.resolveBootThread returns null', async () => {
      const m = M()
      const invoke = stubInvokeWithSession((cmd) => {
        if (cmd === 'get_panel_last_thread') return Promise.resolve(null)   // no slot yet
        if (cmd === 'get_last_thread_id') return Promise.resolve('legacy-fallback')
        return Promise.resolve(null)
      })
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      // Path 1 was tried but returned null → Path 2 fires.
      expect(invoke).toHaveBeenCalledWith('get_panel_last_thread', { panelId: 'chat-test' })
      expect(invoke).toHaveBeenCalledWith('get_last_thread_id')
      expect(m.State.activeThreadId).toBe('legacy-fallback')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'legacy-fallback' })
    })

    it('Scenario: thread-snapshot handler calls MoonSession.setPanelLastThread (not set_last_thread_id) when winLabel is set', () => {
      const m = M()
      const invoke = stubInvokeWithSession(() => Promise.resolve(undefined))
      const fakeWs = { readyState: WebSocket.OPEN, send: vi.fn() }
      setWs(m, fakeWs)
      m.State.activeThreadId = 'thread-snap-123'
      installSyncRequestAnimationFrame()

      m.handleFrame({ type: 'thread-snapshot', messages: [] })

      // Per-panel write must be called with the correct panel label and thread id.
      expect(invoke).toHaveBeenCalledWith('set_panel_last_thread', {
        panelId: 'chat-test',
        threadId: 'thread-snap-123',
      })
      // The legacy-only set_last_thread_id must NOT be called when the per-panel
      // path succeeds (set_panel_last_thread dual-writes the legacy file itself).
      expect(invoke).not.toHaveBeenCalledWith('set_last_thread_id', expect.anything())
    })

    it('Scenario: PINNED window with MoonSession present does NOT call get_panel_last_thread', async () => {
      const m = M()
      const invoke = stubInvokeWithSession(() => Promise.resolve(null))
      m.State.pinnedThread = 'pinned-xyz'
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      // Pinned windows skip both Path 1 and Path 2.
      expect(invoke).not.toHaveBeenCalledWith('get_panel_last_thread', expect.anything())
      expect(invoke).not.toHaveBeenCalledWith('get_last_thread_id')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'pinned-xyz' })
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: cold-start blind-subscribe + hardened self-heal
  //
  // These tests pin the Phase-1 (revised) design:
  //   - File-sourced ids are subscribed DIRECTLY on cold start — no advisory
  //     list-threads round-trip. The server can snapshot any thread by id
  //     regardless of recency, so a valid-but-old id (beyond a capped list
  //     window) resumes correctly. A truly-gone id stalls and is recovered by
  //     onReattachStalled → list-threads → most-recent / fresh.
  //   - Mid-session reconnect: fast path re-subscribes to in-memory id directly.
  //   - The self-heal is a BOUNDED retry loop (up to MAX_REATTACH_ROUNDS=3).
  //   - Tombstone threads (listed but never snapshot-able) are detected and
  //     skipped via stalledIdSet — handles multiple adjacent tombstones, not
  //     just the single most-recent one.
  //   - "Reattach stalled" is surfaced only when the server is genuinely
  //     unresponsive (no list reply, or budget exhausted).
  //   - PINNED_THREAD windows are always subscribed directly — never re-pointed.
  //     State.pinnedThread is injectable so the guard can be exercised in jsdom
  //     without a URL reload.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: cold-start blind-subscribe + hardened self-heal', () => {
    const M = () => (window as any).__MoonInternals

    const stubInvoke = (impl?: (cmd: string, args?: any) => any) => {
      const invoke = vi.fn(impl ?? (() => Promise.resolve(null)))
      ;(window as any).__TAURI__.core = { invoke }
      return invoke
    }
    const fakeOpenSocket = () => ({ readyState: WebSocket.OPEN, send: vi.fn() })

    beforeEach(() => {
      const m = M()
      m.State.activeThreadId = null
      m.State.pendingReattachId = null
      m.State.stalledThreadId = null
      m.State.stalledIdSet = new Set()
      m.State.pinnedThread = null
      m.State.reattachRound = 0
      m.State.skipLastThreadFile = false
      installSyncRequestAnimationFrame()
      m.ChatState.reset()
    })

    // ── Cold-start direct subscribe (CRITICAL fix: no advisory capped-list gate) ──

    it('Scenario: stored id on cold start → subscribes directly without a list round-trip', async () => {
      // This is the regression fix for the capped-list advisory bug:
      // a user with >50 threads whose stored id is not in the 50-most-recent
      // must still resume correctly. We blind-subscribe and let the watchdog
      // recover if the id is truly gone.
      const m = M()
      stubInvoke((cmd) => Promise.resolve(cmd === 'get_last_thread_id' ? 'th-stored' : null))
      const sendSpy = spyOnSend(m).mockImplementation(() => {})
      const statusSpy = spyOnEngine(m, 'updateStatus').mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      // Blind subscribe — no list-threads round-trip.
      expect(m.State.activeThreadId).toBe('th-stored')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'th-stored' })
      expect(sendSpy).not.toHaveBeenCalledWith({ type: 'list-threads' })
      // Never stalls (watchdog has not fired yet).
      expect(statusSpy).not.toHaveBeenCalledWith('disconnected', 'Reattach stalled')
    })

    it('Scenario: stored id truly gone on server → stalls, then recovers to most-recent, never surfaces "Reattach stalled"', async () => {
      // After blind-subscribe, if the server never sends a snapshot the watchdog
      // fires onReattachStalled → list-threads → most-recent without surfacing the
      // stalled status (within budget).
      const m = M()
      stubInvoke((cmd) => Promise.resolve(cmd === 'get_last_thread_id' ? 'th-gone' : null))
      spyOnEngine(m, 'connect').mockImplementation(() => {})
      setWs(m, fakeOpenSocket())
      const sendSpy = spyOnSend(m).mockImplementation(() => {})
      const statusSpy = spyOnEngine(m, 'updateStatus').mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()
      // Blind-subscribed; watchdog armed.
      expect(m.State.activeThreadId).toBe('th-gone')

      // Watchdog fires (no snapshot arrived).
      vi.advanceTimersByTime(7000)

      // onReattachStalled: recorded stalled id, sent list-threads (round 1).
      expect(m.State.stalledThreadId).toBe('th-gone')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })
      // NOT surfaced as stalled yet (within budget).
      expect(statusSpy).not.toHaveBeenCalledWith('disconnected', 'Reattach stalled')

      // Server replies with a list that does NOT include th-gone.
      m.handleFrame({ type: 'thread-list', threads: [{ id: 'th-recent' }, { id: 'th-old' }] })

      // Falls back to the most-recent thread.
      expect(m.State.activeThreadId).toBe('th-recent')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'th-recent' })
      // Never surfaced "Reattach stalled" — recovered cleanly.
      expect(statusSpy).not.toHaveBeenCalledWith('disconnected', 'Reattach stalled')
    })

    it('Scenario: empty server on cold start (no stored id) → mints a fresh thread, never stalls', async () => {
      const m = M()
      stubInvoke((cmd) => Promise.resolve(cmd === 'get_last_thread_id' ? null : null))
      const sendSpy = spyOnSend(m).mockImplementation(() => {})
      const statusSpy = spyOnEngine(m, 'updateStatus').mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      // No stored id → list-threads first.
      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })

      // Server has no threads at all.
      m.handleFrame({ type: 'thread-list', threads: [] })

      // Mints a fresh thread.
      expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'new-thread' }))
      // Never stalls.
      expect(statusSpy).not.toHaveBeenCalledWith('disconnected', 'Reattach stalled')
    })

    it('Scenario: mid-session reconnect (in-memory thread) → subscribes directly, no list round-trip', async () => {
      const m = M()
      const invoke = stubInvoke(() => Promise.resolve('file-thread'))
      m.State.activeThreadId = 'live-thread'    // session already running
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      await m.WebSocketEngine.syncThread()

      // Fast path: re-subscribes to in-memory thread without touching the file.
      expect(invoke).not.toHaveBeenCalledWith('get_last_thread_id')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'live-thread' })
      // No list sent.
      expect(sendSpy).not.toHaveBeenCalledWith({ type: 'list-threads' })
    })

    // ── Tombstone-advance path ────────────────────────────────────────────────

    it('Scenario: single tombstone (lists but no snapshot) → thread-list handler advances to next', () => {
      const m = M()
      stubInvoke()
      spyOnEngine(m, 'connect').mockImplementation(() => {})
      setWs(m, fakeOpenSocket())
      const sendSpy = spyOnSend(m).mockImplementation(() => {})
      const statusSpy = spyOnEngine(m, 'updateStatus').mockImplementation(() => {})

      // First round: subscribed to th-tombstone, stalled.
      m.State.activeThreadId = 'th-tombstone'
      m.State.reattachRound = 0
      m.WebSocketEngine.startSubscribeTimeout()
      vi.advanceTimersByTime(7000)

      // onReattachStalled recorded the stalled id in stalledIdSet and sent list-threads.
      expect(m.State.stalledThreadId).toBe('th-tombstone')
      expect(m.State.stalledIdSet.has('th-tombstone')).toBe(true)
      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })

      // Server sends list with tombstone still at position 0.
      m.handleFrame({ type: 'thread-list', threads: [{ id: 'th-tombstone' }, { id: 'th-good' }] })

      // Handler skips th-tombstone (in stalledIdSet) and subscribes to th-good.
      expect(m.State.activeThreadId).toBe('th-good')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'th-good' })
      expect(m.State.stalledThreadId).toBeNull()
      // Never surfaced "Reattach stalled" — recovered cleanly.
      expect(statusSpy).not.toHaveBeenCalledWith('disconnected', 'Reattach stalled')
    })

    it('Scenario: two adjacent tombstones → stalledIdSet skips both, converges on the good thread', () => {
      // Regression for the oscillation bug: with single-stalledThreadId tracking,
      // list=[A(tomb), B(tomb), C(good)] oscillated A↔B and never reached C.
      // With stalledIdSet accumulation, both A and B are skipped on round 2.
      const m = M()
      stubInvoke()
      spyOnEngine(m, 'connect').mockImplementation(() => {})
      setWs(m, fakeOpenSocket())
      const sendSpy = spyOnSend(m).mockImplementation(() => {})
      const statusSpy = spyOnEngine(m, 'updateStatus').mockImplementation(() => {})

      // Round 1: subscribe A → stall.
      m.State.activeThreadId = 'th-A'
      m.State.reattachRound = 0
      m.WebSocketEngine.startSubscribeTimeout()
      vi.advanceTimersByTime(7000)
      expect(m.State.stalledIdSet.has('th-A')).toBe(true)
      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })

      // List returns [A, B, C]. Handler skips A → subscribes B.
      m.handleFrame({ type: 'thread-list', threads: [{ id: 'th-A' }, { id: 'th-B' }, { id: 'th-C' }] })
      expect(m.State.activeThreadId).toBe('th-B')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'th-B' })

      // Round 2: B also stalls (tombstone).
      m.WebSocketEngine.startSubscribeTimeout()
      vi.advanceTimersByTime(7000)
      expect(m.State.stalledIdSet.has('th-A')).toBe(true)
      expect(m.State.stalledIdSet.has('th-B')).toBe(true)

      // List returns [A, B, C] again. Handler skips A and B → subscribes C.
      m.handleFrame({ type: 'thread-list', threads: [{ id: 'th-A' }, { id: 'th-B' }, { id: 'th-C' }] })
      expect(m.State.activeThreadId).toBe('th-C')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'th-C' })
      // Never surfaced "Reattach stalled".
      expect(statusSpy).not.toHaveBeenCalledWith('disconnected', 'Reattach stalled')
    })

    it('Scenario: server unresponsive (no list reply) → surfaces stalled after retry budget', () => {
      const m = M()
      stubInvoke()
      spyOnEngine(m, 'connect').mockImplementation(() => {})
      setWs(m, fakeOpenSocket())
      const statusSpy = spyOnEngine(m, 'updateStatus').mockImplementation(() => {})
      spyOnSend(m).mockImplementation(() => {})

      // Exhaust 3 rounds of stalls (server never replies to list-threads).
      m.State.reattachRound = 0
      m.WebSocketEngine.onReattachStalled()  // round 1
      expect(m.State.reattachRound).toBe(1)
      expect(statusSpy).not.toHaveBeenCalledWith('disconnected', 'Reattach stalled')

      m.WebSocketEngine.onReattachStalled()  // round 2
      expect(m.State.reattachRound).toBe(2)
      expect(statusSpy).not.toHaveBeenCalledWith('disconnected', 'Reattach stalled')

      m.WebSocketEngine.onReattachStalled()  // round 3
      expect(m.State.reattachRound).toBe(3)
      expect(statusSpy).not.toHaveBeenCalledWith('disconnected', 'Reattach stalled')

      m.WebSocketEngine.onReattachStalled()  // round 4 — exceeds budget
      expect(statusSpy).toHaveBeenCalledWith('disconnected', 'Reattach stalled')
    })

    it('Scenario: PINNED_THREAD window always subscribes its pinned id directly (never re-pointed)', async () => {
      // State.pinnedThread is injectable (set at boot from PINNED_THREAD URL param).
      // Tests set it directly to exercise the guard without a page reload.
      const m = M()
      stubInvoke((cmd) => Promise.resolve(cmd === 'get_last_thread_id' ? 'other-thread' : null))
      spyOnEngine(m, 'connect').mockImplementation(() => {})
      setWs(m, fakeOpenSocket())
      m.State.pinnedThread = 'pinned-id'
      const sendSpy = spyOnSend(m).mockImplementation(() => {})
      const statusSpy = spyOnEngine(m, 'updateStatus').mockImplementation(() => {})

      // syncThread with pinnedThread set: subscribes directly, never list-threads.
      await m.WebSocketEngine.syncThread()
      expect(m.State.activeThreadId).toBe('pinned-id')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'pinned-id' })
      expect(sendSpy).not.toHaveBeenCalledWith({ type: 'list-threads' })

      // onReattachStalled on a pinned window: surfaces stalled immediately (no recovery).
      sendSpy.mockClear()
      statusSpy.mockClear()
      m.WebSocketEngine.onReattachStalled()
      expect(statusSpy).toHaveBeenCalledWith('disconnected', 'Reattach stalled')
      // Never sent list-threads (pinned windows don't re-point).
      expect(sendSpy).not.toHaveBeenCalledWith({ type: 'list-threads' })
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: thread bootstrap — THE CHAT WINDOW OWNS THE THREAD now
  // (one-window-per-thread). thread-list/-created drive auto-subscribe and
  // auto-create exactly as the hub's connection did.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: thread bootstrap (window owns the thread)', () => {
    const M = () => (window as any).__MoonInternals

    beforeEach(() => {
      installSyncRequestAnimationFrame()
      M().ChatState.reset()
      M().State.activeThreadId = null
      M().State.pendingUserMessage = null
    })

    it('thread-list with threads and no active thread subscribes to the most recent', () => {
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      M().State.threadListAutoSelectPending = true
      M().handleFrame({ type: 'thread-list', threads: [{ id: 'th-new' }, { id: 'th-old' }] })
      expect(M().State.activeThreadId).toBe('th-new')
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'th-new' })
    })

    it('thread-list auto-select arms the subscribe watchdog for its subscribe', () => {
      // Every other subscribe path arms startSubscribeTimeout; this one did
      // not. On the archived-thread recovery path nothing armed it at all, so
      // a snapshot that never arrived hung forever; on the stall-recovery
      // path the watchdog was armed before the list round-trip, so a slow
      // list ate the subscribe's whole budget and false-stalled a healthy
      // thread. Arming here gives the subscribe its own full window.
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      const watchdog = spyOnEngine(M(), 'startSubscribeTimeout')
      M().State.threadListAutoSelectPending = true
      M().handleFrame({ type: 'thread-list', threads: [{ id: 'th-new' }] })
      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'th-new' })
      expect(watchdog).toHaveBeenCalledTimes(1)
      expect(M().State.subscribeTimeout).not.toBeNull()
    })

    it('thread-list with NO threads auto-creates one (new-thread frame)', () => {
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      M().State.threadListAutoSelectPending = true
      M().handleFrame({ type: 'thread-list', threads: [] })
      expect(sendSpy).toHaveBeenCalledWith({ type: 'new-thread' })
    })

    it('the new-thread frame carries the persisted model pick (luna_model)', () => {
      localStorage.setItem('luna_model', 'gemini-3-flash')
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      M().State.threadListAutoSelectPending = true
      M().handleFrame({ type: 'thread-list', threads: [] })
      expect(sendSpy).toHaveBeenCalledWith({ type: 'new-thread', model: 'gemini-3-flash' })
    })

    it('an existing active thread ignores a thread-list (no re-subscribe)', () => {
      M().State.activeThreadId = 'th-current'
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      M().handleFrame({ type: 'thread-list', threads: [{ id: 'th-other' }] })
      expect(sendSpy).not.toHaveBeenCalled()
      expect(M().State.activeThreadId).toBe('th-current')
    })

    it('thread-created subscribes and immediately flushes the queued user message when connected (task 41)', () => {
      // Task 41 root cause: the OLD code cleared State.pendingUserMessage as
      // soon as thread-created arrived and armed a blind setTimeout(..., 100)
      // to fire the real send. A socket drop inside that 100ms window landed
      // the send on a dead/superseded connection with no way to recover --
      // the message just vanished. The fix removes the timer entirely: send
      // synchronously, in the same tick as the subscribe, whenever a live
      // connection is already proven (which it is here -- this handler only
      // runs because a message just arrived on an open socket).
      const m = M()
      const rawSend = vi.fn()
      setWs(m, { readyState: WebSocket.OPEN, send: rawSend })
      // Both the subscribe and the flush go through WebSocketEngine.send
      // (#500 routed the flush through the engine; it used to reach for
      // State.ws directly, which PoolEngine never assigns). This spy forwards
      // to the raw socket so the wire assertion below still sees the frame.
      const engSend = spyOnSend(m).mockImplementation((frame: any) => {
        if (m.State.ws && m.State.ws.readyState === WebSocket.OPEN) {
          m.State.ws.send(JSON.stringify(frame))
        }
      })
      m.State.pendingUserMessage = { text: 'queued hello', attachments: undefined }
      m.State.threadCreateIntent = 'attach'
      m.handleFrame({ type: 'thread-created', thread: { id: 'th-fresh' } })
      expect(m.State.activeThreadId).toBe('th-fresh')
      expect(engSend).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'th-fresh' })
      expect(m.State.pendingUserMessage).toBeNull()
      // Raw wire saw the user-message with the minted thread id.
      const payloads = rawSend.mock.calls.map((c: any[]) => {
        try { return JSON.parse(String(c[0])) } catch { return null }
      })
      expect(payloads.some((p: any) => p && p.type === 'user-message' && p.threadId === 'th-fresh' && p.text === 'queued hello')).toBe(true)
    })

    it('M41 regression: a drop right as thread-created lands keeps the queued message queued (never silently dropped), and it is retried on the next thread-snapshot instead of a timer', () => {
      const m = M()
      // The socket is already gone by the time this connection's queued
      // thread-created is processed (e.g. a reconnect raced the mint). The
      // OLD code would still fire its setTimeout(..., 100) blindly and lose
      // the message on the dead socket. The fix must neither send on a dead
      // socket nor drop the stash -- it leaves it queued for the retry path.
      setWs(m, { readyState: WebSocket.CLOSED, send: vi.fn() })
      const engSend = spyOnSend(m).mockImplementation(() => {})
      m.State.pendingUserMessage = { text: 'queued while dropping', attachments: undefined }
      m.State.threadCreateIntent = 'attach'

      m.handleFrame({ type: 'thread-created', thread: { id: 'th-fresh' } })

      expect(engSend).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'user-message' }))
      expect(m.State.pendingUserMessage).not.toBeNull()
      expect(m.State.pendingUserMessage!.text).toBe('queued while dropping')
      // Bound to the mint even when flush was deferred (anti-misdelivery).
      expect((m.State.pendingUserMessage as any).threadId).toBe('th-fresh')

      // Reconnect resubscribes to the same (already-active) thread; the
      // server replays a thread-snapshot -- the next proof this connection
      // can deliver. That is what retries the stashed send now, not a timer.
      const rawSend = vi.fn()
      setWs(m, { readyState: WebSocket.OPEN, send: rawSend })
      engSend.mockClear()
      // thread-snapshot's restart-survival tail calls window.__TAURI__.core.invoke
      // when a core bridge is present (see the `stubInvoke` convention used
      // elsewhere in this file); stub it so that fire-and-forget call doesn't
      // throw in this jsdom harness.
      ;(window as any).__TAURI__.core = { invoke: vi.fn(() => Promise.resolve(null)) }
      m.handleFrame({ type: 'thread-snapshot', threadId: 'th-fresh', messages: [] })

      expect(m.State.pendingUserMessage).toBeNull()
      // Asserted on the ENGINE, not the raw socket. This used to read the raw
      // socket, which only worked because the flush bypassed the engine and
      // wrote to State.ws itself - the very thing that made it dead code under
      // PoolEngine (#500). Through the engine is both the fix and the stronger
      // assertion, since it is the path every other send already takes.
      expect(engSend).toHaveBeenCalledWith(expect.objectContaining({
        type: 'user-message', threadId: 'th-fresh', text: 'queued while dropping',
      }))
      expect(rawSend, 'the flush must not write to the socket behind the engine').not.toHaveBeenCalled()
    })

    it('M41: unbound stash refuses snapshot flush into an unrelated active thread (Devin misdelivery fix)', () => {
      const m = M()
      const rawSend = vi.fn()
      setWs(m, { readyState: WebSocket.OPEN, send: rawSend })
      // No thread-created yet - stash has text only, no target threadId.
      m.State.pendingUserMessage = { text: 'meant for a new chat', attachments: undefined }
      m.State.activeThreadId = 'th-older'
      ;(window as any).__TAURI__.core = { invoke: vi.fn(() => Promise.resolve(null)) }

      m.handleFrame({ type: 'thread-snapshot', threadId: 'th-older', messages: [] })

      // Must NOT inject the new-chat first message into th-older.
      expect(m.State.pendingUserMessage).not.toBeNull()
      expect(m.State.pendingUserMessage!.text).toBe('meant for a new chat')
      const payloads = rawSend.mock.calls.map((c: any[]) => {
        try { return JSON.parse(String(c[0])) } catch { return null }
      })
      expect(payloads.some((p: any) => p && p.type === 'user-message')).toBe(false)
    })

    it('M41: stash bound to th-fresh refuses flush into th-other', () => {
      const m = M()
      const rawSend = vi.fn()
      setWs(m, { readyState: WebSocket.OPEN, send: rawSend })
      m.State.pendingUserMessage = {
        text: 'for fresh only',
        attachments: undefined,
        threadId: 'th-fresh',
      }
      m.State.activeThreadId = 'th-other'
      ;(window as any).__TAURI__.core = { invoke: vi.fn(() => Promise.resolve(null)) }

      // Snapshot for active th-other - must not steal the th-fresh stash.
      m.handleFrame({ type: 'thread-snapshot', threadId: 'th-other', messages: [] })

      expect(m.State.pendingUserMessage).not.toBeNull()
      expect((m.State.pendingUserMessage as any).threadId).toBe('th-fresh')
      const payloads = rawSend.mock.calls.map((c: any[]) => {
        try { return JSON.parse(String(c[0])) } catch { return null }
      })
      expect(payloads.some((p: any) => p && p.type === 'user-message')).toBe(false)
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: hello extras — build identity, the availableModels cache the
  // settings.connection panel reads, and the protocol version-skew defence.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: hello — buildSha + availableModels cache + protocol skew', () => {
    const M = () => (window as any).__MoonInternals

    beforeEach(() => {
      installSyncRequestAnimationFrame()
      M().ChatState.reset()
    })

    it('hello caches advertised model list (with label + efforts) to luna_available_models', () => {
      M().handleFrame({
        type: 'hello', protocolVersion: 2, capabilities: {},
        availableModels: [{ id: 'm-1', label: 'One', efforts: ['low', 'max'] }, { id: 'm-2' }, { bogus: true }],
      })
      const cached = JSON.parse(localStorage.getItem('luna_available_models')!)
      // New cache shape: array of {id, label, efforts} objects (not plain id strings).
      expect(cached).toHaveLength(2)
      expect(cached[0]).toEqual({ id: 'm-1', label: 'One', efforts: ['low', 'max'] })
      // m-2 has no label or efforts — defaults applied.
      expect(cached[1]).toEqual({ id: 'm-2', label: 'm-2', efforts: [] })
    })

    it('hello with a buildSha reveals the header build label; absent hides it again', () => {
      M().handleFrame({ type: 'hello', protocolVersion: 2, capabilities: {}, buildSha: 'abc1234' })
      const el = document.getElementById('build-sha') as HTMLElement
      expect(el.hidden).toBe(false)
      expect(el.textContent).toBe('build abc1234')
      M().handleFrame({ type: 'hello', protocolVersion: 2, capabilities: {} })
      expect(el.hidden).toBe(true)
    })

    // The hard version-mismatch banner used to be a raw DOM node with a
    // fixed id ("protocol-mismatch-banner") the vanilla code checked for
    // idempotency; the S15 conversion moved that idempotency check onto the
    // reducer state itself (ChatState.turns.some(banner-with-this-text)) and
    // renders the banner through the normal ChatEngine.appendMessage path
    // (see chat.html's showVersionMismatch), so it no longer carries any id.
    // These assert the same OBSERVABLE behavior via its text instead.
    const versionMismatchBanners = () =>
      Array.from(document.querySelectorAll('#chat-messages .msg.assistant'))
        .filter((n) => n.textContent!.includes('Version mismatch'))

    it('a protocol-version MISMATCH warns loudly but keeps chatting enabled (idempotent banner)', () => {
      M().handleFrame({ type: 'hello', protocolVersion: 99, capabilities: {} })
      const statusEl = document.getElementById('connection-status')!
      expect(statusEl.className).toBe('version-warning')
      expect(statusEl.textContent).toContain('v99')
      expect(versionMismatchBanners().length).toBe(1)
      // Reconnects re-deliver hello — no duplicate banners.
      M().handleFrame({ type: 'hello', protocolVersion: 99, capabilities: {} })
      expect(versionMismatchBanners().length).toBe(1)
    })

    it('an older server with NO protocolVersion gets one soft note, never a hard banner', () => {
      M().handleFrame({ type: 'hello', capabilities: {} })
      M().handleFrame({ type: 'hello', capabilities: {} })
      expect(versionMismatchBanners().length).toBe(0)
      const notes = Array.from(document.querySelectorAll('#chat-messages .msg.assistant'))
        .filter((n) => n.textContent!.includes('older server'))
      expect(notes.length).toBe(1)
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Behavioral Feature: Voice — transcript routing into the EXACT send path
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Voice transcript routing', () => {
    const M = () => (window as any).__MoonInternals
    // Transcripts only flow while voice is live (handleTranscript gates on
    // mode/micPaused — see the stop-while-transcribing scenarios below).
    const voiceLive = () => {
      const V = M().VoiceEngine
      V.available = true
      V.mode = 'auto'
      V._ownsVoice = true   // this window started the capture
      V.micPaused = false
      return V
    }

    it('Scenario: empty composer -> transcript fills and auto-sends via the EXACT existing send path (client info included)', () => {
      voiceLive()
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      M().State.activeThreadId = 'th-voice'
      setWs(M(), { readyState: WebSocket.OPEN, send: vi.fn() })   // connected: the auto-send delivers, so the composer clears
      const input = document.getElementById('message-input') as HTMLTextAreaElement
      input.value = ''

      M().VoiceEngine.handleTranscript('what time is it')

      // Sent through handleSubmit: input cleared, user bubble appended.
      expect(input.value).toBe('')
      const userMsgs = document.querySelectorAll('#chat-messages .msg.user')
      expect(userMsgs.length).toBe(1)
      expect(userMsgs[0].querySelector('.msg-body')!.textContent).toBe('what time is it')
      // The same user-message frame the send button produces, incl. client info.
      expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({
        type: 'user-message',
        threadId: 'th-voice',
        text: 'what time is it',
        client: expect.objectContaining({ name: 'luna-moon' }),
      }))
    })

    it('Scenario: non-empty draft -> transcript appends with a space and does NOT send', () => {
      voiceLive()
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      const input = document.getElementById('message-input') as HTMLTextAreaElement
      input.value = 'remind me to'

      M().VoiceEngine.handleTranscript('water the plants')

      expect(input.value).toBe('remind me to water the plants')
      expect(sendSpy).not.toHaveBeenCalled()
      expect(document.querySelectorAll('#chat-messages .msg.user').length).toBe(0)
    })

    it('Scenario: a blank transcript is a no-op', () => {
      voiceLive()
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      M().VoiceEngine.handleTranscript('   ')
      expect(sendSpy).not.toHaveBeenCalled()
      expect(document.querySelectorAll('#chat-messages .msg.user').length).toBe(0)
    })

    // Regression (finding: stop-while-transcribing still auto-sent): a
    // transcript event that arrives AFTER voice was switched off — whisper
    // finished mid-teardown, or the event was already over the IPC bridge —
    // must be dropped, never auto-sent.
    it('Scenario: transcript arriving after voice was turned OFF is dropped', () => {
      const V = voiceLive()
      V.mode = 'off'
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      const input = document.getElementById('message-input') as HTMLTextAreaElement
      input.value = ''

      V.handleTranscript('captured speech the user stopped')

      expect(input.value).toBe('')
      expect(sendSpy).not.toHaveBeenCalled()
      expect(document.querySelectorAll('#chat-messages .msg.user').length).toBe(0)
    })

    it('Scenario: transcript arriving after the mic-pause click is dropped', () => {
      const V = voiceLive()
      V.micPaused = true   // the pause click is exactly "stop listening NOW"
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      const input = document.getElementById('message-input') as HTMLTextAreaElement
      input.value = ''

      V.handleTranscript('captured while pausing')

      expect(input.value).toBe('')
      expect(sendSpy).not.toHaveBeenCalled()
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Behavioral Feature: Voice — persisted settings load
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Voice settings persistence', () => {
    const M = () => (window as any).__MoonInternals

    // The Settings → Voice controls (mode segment, speak-replies toggle,
    // silence slider, voice picker) moved to the standalone voice panel —
    // covered in test/panel-voice.test.ts. The hub still owns loadSettings()
    // (localStorage → VoiceEngine state at boot), pinned here.

    it('Scenario: a stored out-of-range silence hang is clamped on load', () => {
      localStorage.setItem('luna_voice_silence_hang_ms', '99999')
      M().VoiceEngine.loadSettings()
      expect(M().VoiceEngine.silenceHangMs).toBe(1200)
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Behavioral Feature: Voice — spoken replies pipeline + interrupts
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Voice spoken replies pipeline', () => {
    const M = () => (window as any).__MoonInternals

    function voiceOn() {
      const invoke = vi.fn().mockResolvedValue(null)
      ;(window as any).__TAURI__.core = { invoke }
      const V = M().VoiceEngine
      V.available = true
      V.mode = 'auto'
      V._ownsVoice = true   // this window started the conversation
      V.speakReplies = true
      return { invoke, V }
    }
    const spoken = (invoke: any) =>
      invoke.mock.calls.filter((c: any[]) => c[0] === 'speak_text').map((c: any[]) => c[1].text)
    const called = (invoke: any, cmd: string) =>
      invoke.mock.calls.some((c: any[]) => c[0] === cmd)

    it('Scenario: cumulative deltas speak each sentence as it completes; assistant-done flushes the remainder', () => {
      const { invoke } = voiceOn()
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Hello there. How' })
      expect(spoken(invoke)).toEqual(['Hello there.'])
      // CUMULATIVE wire contract: the next delta re-sends the prefix.
      M().handleFrame({ type: 'assistant-delta', turnId: 't1', text: 'Hello there. How are you? I' })
      expect(spoken(invoke)).toEqual(['Hello there.', 'How are you?'])
      M().handleFrame({ type: 'assistant-done', turnId: 't1' })
      expect(spoken(invoke)).toEqual(['Hello there.', 'How are you?', 'I'])
    })

    it('Scenario: a code fence streams as one chunk and is spoken as the announcement', () => {
      const { invoke } = voiceOn()
      M().handleFrame({
        type: 'assistant-delta', turnId: 't1',
        text: 'Look at this. ```js\nfoo(); // first. second\n``` All done. ',
      })
      expect(spoken(invoke)).toEqual([
        'Look at this.',
        "I've put the code in the chat. All done.",
      ])
    })

    it('Scenario: turn-complete is a safety flush for anything still buffered', () => {
      const { invoke } = voiceOn()
      M().handleFrame({ type: 'assistant-delta', turnId: 't2', text: 'Partial answer without ending' })
      expect(spoken(invoke)).toEqual([])
      M().handleFrame({ type: 'turn-complete' })
      expect(spoken(invoke)).toEqual(['Partial answer without ending'])
    })

    it('Scenario: nothing is spoken when speakReplies is off or mode is off', () => {
      const { invoke, V } = voiceOn()
      V.speakReplies = false
      M().handleFrame({ type: 'assistant-delta', turnId: 't3', text: 'Quiet please. More' })
      V.speakReplies = true
      V.mode = 'off'
      M().handleFrame({ type: 'assistant-delta', turnId: 't3', text: 'Quiet please. More words. Tail' })
      expect(spoken(invoke)).toEqual([])
    })

    it('Scenario: a new user send stops speaking (voice_stop_speaking) and drops queued speech', () => {
      const { invoke, V } = voiceOn()
      M().handleFrame({ type: 'assistant-delta', turnId: 't4', text: 'Old answer still buffering' })
      const input = document.getElementById('message-input') as HTMLTextAreaElement
      input.value = 'never mind'
      document.getElementById('chat-form')!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      )
      expect(called(invoke, 'voice_stop_speaking')).toBe(true)
      // The superseded turn's buffer was dropped: a later flush speaks nothing.
      M().handleFrame({ type: 'turn-complete' })
      expect(spoken(invoke)).toEqual([])
      expect(V.state).toBeDefined()
    })

    it('Scenario: Esc stops the spoken reply while speaking', () => {
      const { invoke, V } = voiceOn()
      V.state = 'speaking'
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      expect(called(invoke, 'voice_stop_speaking')).toBe(true)
    })

    // Regression (finding: Esc gated on state==='speaking'): after a pipeline
    // error the thread is dead and NOTHING re-emits 'speaking', yet
    // speak_text still plays replies — Esc must stay able to silence them
    // (VOICE.md lists Esc unconditionally in the stop-speaking triad).
    it('Scenario: Esc stops speech regardless of reported state (pipeline-error case)', () => {
      const { invoke, V } = voiceOn()
      V.state = 'error'
      // Direct call (window dispatch would also wake superseded script runs
      // from earlier tests, which share this jsdom window).
      V.handleEscape()
      expect(called(invoke, 'voice_stop_speaking')).toBe(true)
    })

    it('Scenario: Esc is a no-op only when voice is unavailable', () => {
      const { invoke, V } = voiceOn()
      V.available = false
      V.handleEscape()
      expect(called(invoke, 'voice_stop_speaking')).toBe(false)
    })

    // Regression (finding: TABLE_MSG once per row): rows with sentence
    // punctuation inside cells stream as ONE chunk → ONE announcement.
    it('Scenario: a streamed markdown table is announced ONCE, not once per row', () => {
      const { invoke } = voiceOn()
      M().handleFrame({
        type: 'assistant-delta', turnId: 'tt',
        text: 'Here you go.\n| a | first. row |\n| b | second. row |\nDone now. ',
      })
      expect(spoken(invoke)).toEqual([
        'Here you go.',
        "There's a table in the chat. Done now.",
      ])
    })

    it('Scenario: composer ships a dictate mic + voice waveform + menu caret (hidden until the voice probe lands)', () => {
      const cluster = document.getElementById('voice-cluster') as HTMLElement
      const mic = document.getElementById('voice-mic-btn') as HTMLButtonElement
      const wave = document.getElementById('voice-mode-btn') as HTMLButtonElement
      const caret = document.getElementById('voice-menu-btn') as HTMLButtonElement
      const menu = document.getElementById('voice-menu') as HTMLElement
      expect(cluster).not.toBeNull()
      expect(mic).not.toBeNull()
      expect(wave).not.toBeNull()
      expect(caret).not.toBeNull()
      expect(menu).not.toBeNull()
      // No __TAURI__.core in this boot → voice unavailable → cluster hidden.
      expect(cluster.hidden).toBe(true)
      // Menu must never submit the chat form; mic + caret are non-submit too.
      expect(mic.getAttribute('type')).toBe('button')
      expect(wave.getAttribute('type')).toBe('button')
      expect(caret.getAttribute('type')).toBe('button')
    })

    it('Scenario: voice-error surfaces a non-blocking transcript banner', () => {
      voiceOn()
      M().VoiceEngine.onVoiceError({ message: 'Microphone permission denied' })
      expect(document.getElementById('chat-messages')!.textContent)
        .toContain('Voice: Microphone permission denied')
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Behavioral Feature: Voice — availability probe + boot wiring (chat window).
  // Voice events arrive WINDOW-TARGETED here (getCurrentWindow().listen), not
  // via the global event API — they are broadcast app-wide by the Rust core.
  // Composer mic is gone: boot/hub force luna_voice_mode off (no hands-free re-arm).
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Voice availability + boot wiring (chat window)', () => {
    const M = () => (window as any).__MoonInternals

    it('Scenario: without a Tauri voice backend the window degrades (mic cluster hidden, engine unavailable)', () => {
      // The shared beforeEach has no __TAURI__.core: VoiceEngine.init() lands
      // in "unavailable" synchronously at boot.
      expect(M().VoiceEngine.available).toBe(false)
      expect((document.getElementById('voice-cluster') as HTMLElement).hidden).toBe(true)
    })

    it('Scenario: a Rust core whose voice_status REJECTS (older build) degrades silently, no throw', async () => {
      const invoke = vi.fn().mockRejectedValue(new Error('unknown command voice_status'))
      ;(window as any).__TAURI__.core = { invoke }
      await M().VoiceEngine.init()
      expect(M().VoiceEngine.available).toBe(false)
      expect((document.getElementById('voice-cluster') as HTMLElement).hidden).toBe(true)
      // Only the probe was attempted — no follow-up voice commands to spam.
      expect(invoke.mock.calls.map((c) => c[0]).filter(c => c !== 'list_widget_windows')).toEqual(['voice_status'])
    })

    it('Scenario: with a voice backend, boot probes status, forces mode off even if persisted auto, subscribes WINDOW-TARGETED events', async () => {
      localStorage.setItem('luna_voice_mode', 'auto')
      localStorage.setItem('luna_voice_silence_hang_ms', '800')
      const invoke = vi.fn(async (cmd: string) => {
        if (cmd === 'voice_status') return { state: 'idle', mode: 'off', modelPresent: true }
        return null
      })
      ;(window as any).__TAURI__.core = { invoke }

      await M().VoiceEngine.init()

      expect(invoke).toHaveBeenCalledWith('voice_status')
      expect(invoke).toHaveBeenCalledWith('voice_set_mode', { mode: 'off' })
      expect(invoke).toHaveBeenCalledWith('voice_set_config', { silenceHangMs: 800 })
      expect(localStorage.getItem('luna_voice_mode')).toBe('off')
      expect(M().VoiceEngine.mode).toBe('off')
      // Voice events ride getCurrentWindow().listen — window-targeted,
      // including model progress for the menu's inline Download row.
      expect(Object.keys(windowEventHandlers)).toEqual(expect.arrayContaining([
        'voice-state', 'voice-transcript', 'voice-error', 'voice-model-progress',
      ]))
      // Probe landed → the mic cluster unhides.
      expect((document.getElementById('voice-cluster') as HTMLElement).hidden).toBe(false)

      // A captured voice-transcript event routes through the real send path
      // only when mode is live (Settings can still arm auto mid-session).
      setWs(M(), { readyState: WebSocket.OPEN, send: () => {} })
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      M().State.activeThreadId = 'th-boot'
      M().VoiceEngine.setMode('auto')   // a local user action: this window owns the capture
      M().VoiceEngine.micPaused = false
      windowEventHandlers['voice-transcript']({ payload: { text: 'hello from voice', final: true } })
      expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({
        type: 'user-message', text: 'hello from voice',
      }))
    })

    it('Scenario: voice-state events drive MoonFace AND the mic state wash', () => {
      const V = M().VoiceEngine
      const mic = document.getElementById('voice-mic-btn') as HTMLElement
      const face = M().MoonFace
      const setVoice = vi.spyOn(face, 'setVoice')
      const wave = document.getElementById('voice-mode-btn') as HTMLElement
      V.onStateEvent({ state: 'listening', mode: 'auto', level: 0.5 })
      expect(setVoice).toHaveBeenCalledWith('listening')
      expect(mic.dataset.voiceState).toBe('listening')
      expect(wave.dataset.voiceState).toBe('listening')
      V.onStateEvent({ state: 'speaking', mode: 'auto' })
      expect(setVoice).toHaveBeenCalledWith('speaking')
      expect(mic.dataset.voiceState).toBe('speaking')
      expect(wave.dataset.voiceState).toBe('speaking')
      V.onStateEvent({ state: 'off', mode: 'off' })
      expect(setVoice).toHaveBeenCalledWith('')
      expect(mic.dataset.voiceState).toBe('')
      expect(wave.dataset.voiceState).toBe('')
    })

    // Task #59 pin (kept): boot forces luna_voice_mode off even if the
    // settings window last wrote auto — the mic's presence changes nothing.
    it('Scenario: luna_voice_mode is off after init even if previously auto', async () => {
      localStorage.setItem('luna_voice_mode', 'auto')
      const invoke = vi.fn(async (cmd: string) =>
        cmd === 'voice_status' ? { state: 'off', mode: 'off', modelPresent: true } : null)
      ;(window as any).__TAURI__.core = { invoke }
      await M().VoiceEngine.init()
      expect(M().VoiceEngine.mode).toBe('off')
      expect(localStorage.getItem('luna_voice_mode')).toBe('off')
      expect(invoke).toHaveBeenCalledWith('voice_set_mode', { mode: 'off' })
    })

    it('Scenario: with no persisted preference, voice boots OFF', async () => {
      expect(localStorage.getItem('luna_voice_mode')).toBeNull()
      const invoke = vi.fn(async (cmd: string) =>
        cmd === 'voice_status' ? { state: 'off', mode: 'off', modelPresent: true } : null)
      ;(window as any).__TAURI__.core = { invoke }
      await M().VoiceEngine.init()
      expect(M().VoiceEngine.mode).toBe('off')
      expect(invoke).toHaveBeenCalledWith('voice_set_mode', { mode: 'off' })
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Behavioral Feature: Voice composer — ChatGPT's dictate/voice pair + the
  // quick-setup menu. The mic is Dictate (tap captures into the composer via
  // ptt mode; tap again stops); the waveform is the one-click hands-free
  // conversation (auto mode). A blocked start detours into the menu instead
  // of silently failing — the menu carries mode, reply-engine, the Fish key
  // field, and the model download row.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Voice composer dictate + voice + quick-setup menu', () => {
    const M = () => (window as any).__MoonInternals
    const cluster = () => document.getElementById('voice-cluster') as HTMLElement
    const mic = () => document.getElementById('voice-mic-btn') as HTMLButtonElement
    const wave = () => document.getElementById('voice-mode-btn') as HTMLButtonElement
    const caret = () => document.getElementById('voice-menu-btn') as HTMLButtonElement
    const menu = () => document.getElementById('voice-menu') as HTMLElement
    const seg = (mode: string) =>
      menu().querySelector(`[data-voice-mode="${mode}"]`) as HTMLButtonElement
    const eng = (engine: string) =>
      menu().querySelector(`[data-voice-engine="${engine}"]`) as HTMLButtonElement

    // Boot bound the UI (init() ran with no core → unavailable); simulate the
    // probe having landed so the cluster is usable.
    function voiceReady(opts: { modelPresent?: boolean; engine?: string; fishKey?: boolean } = {}) {
      const invoke = vi.fn(async (cmd: string, args?: any) => {
        if (cmd === 'voice_tts_info') {
          return { engine: opts.engine || 'system', engines: ['system', 'fish'],
                   fishKeyConfigured: opts.fishKey === true }
        }
        // Rust echoes the effective VoiceStatus (what the real command returns).
        if (cmd === 'voice_set_mode') return { mode: args.mode, state: 'idle' }
        return null
      })
      ;(window as any).__TAURI__.core = { invoke }
      const V = M().VoiceEngine
      V.setAvailable(true)
      V.modelPresent = opts.modelPresent !== false
      V.ttsEngine = opts.engine || 'system'
      V.fishKeyConfigured = opts.fishKey === true
      V.mode = 'off'
      V._ptt = false
      V._ownsVoice = false
      V._holdTimer = null
      V._holdStarted = false
      V._ignoreNextMicClick = false
      V.micPaused = false
      V.paintMic()
      V.paintVoiceMenu()
      return { invoke, V }
    }

    it('Scenario: probe unhides the cluster; waveform click with no blocker flips to hands-free', () => {
      const { invoke, V } = voiceReady()
      expect(cluster().hidden).toBe(false)
      wave().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(invoke).toHaveBeenCalledWith('voice_set_mode', { mode: 'auto' })
      expect(V.mode).toBe('auto')
      expect(localStorage.getItem('luna_voice_mode')).toBe('auto')
      expect(wave().classList.contains('active')).toBe(true)
    })

    it('Scenario: mic click starts dictating (ptt mode, then capture once Rust confirmed), click again stops', async () => {
      const { invoke, V } = voiceReady()
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(invoke).toHaveBeenCalledWith('voice_set_mode', { mode: 'ptt' })
      await vi.waitFor(() => expect(called(invoke, 'voice_ptt_down')).toBe(true))
      expect(V.mode).toBe('ptt')
      expect(V._ptt).toBe(true)
      expect(mic().classList.contains('armed')).toBe(true)
      // Second click ends the capture; the dictate chip stays armed.
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(called(invoke, 'voice_ptt_up')).toBe(true)
      expect(V._ptt).toBe(false)
      expect(V.mode).toBe('ptt')
      // Third click disarms — dictate fully off.
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(invoke).toHaveBeenCalledWith('voice_set_mode', { mode: 'off' })
      expect(V.mode).toBe('off')
    })

    it('Scenario: mic click while blocked (no speech model) opens the menu instead of a silent no-op', () => {
      const { invoke, V } = voiceReady({ modelPresent: false })
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(menu().classList.contains('open')).toBe(true)
      expect(invoke.mock.calls.filter((c: any[]) => c[0] === 'voice_set_mode')).toEqual([])
      expect(V.mode).toBe('off')
      // …and the blocker is what the menu is showing.
      expect((document.getElementById('voice-model-row') as HTMLElement).hidden).toBe(false)
    })

    it('Scenario: waveform click while blocked (fish engine, no key) opens the menu on the key field', () => {
      const { V } = voiceReady({ engine: 'fish', fishKey: false })
      wave().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(menu().classList.contains('open')).toBe(true)
      expect(V.mode).toBe('off')
      expect((document.getElementById('voice-fish-section') as HTMLElement).hidden).toBe(false)
      expect((document.getElementById('voice-model-row') as HTMLElement).hidden).toBe(true)
    })

    it('Scenario: a missing fish key never blocks Dictate — it only gates spoken replies', async () => {
      const { invoke, V } = voiceReady({ engine: 'fish', fishKey: false })
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(menu().classList.contains('open')).toBe(false)
      await vi.waitFor(() => expect(called(invoke, 'voice_ptt_down')).toBe(true))
      expect(V.mode).toBe('ptt')
    })

    it('Scenario: waveform click while the conversation is live stops it; a paused chip retries', () => {
      const { invoke, V } = voiceReady()
      V.mode = 'auto'
      V.micPaused = false
      V.paintMic()
      wave().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(invoke).toHaveBeenCalledWith('voice_set_mode', { mode: 'off' })
      expect(V.mode).toBe('off')
      // micPaused (e.g. Rust refused a previous arm) → click retries auto.
      V.mode = 'auto'
      V.micPaused = true
      wave().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(invoke.mock.calls.filter((c: any[]) => c[0] === 'voice_set_mode' && c[1]?.mode === 'auto').length).toBeGreaterThan(0)
    })

    it('Scenario: a real tap (pointerdown/up + click) starts dictate and does not immediately stop', async () => {
      const { invoke, V } = voiceReady()
      // Real browser order: pointerdown, pointerup, click.
      mic().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      mic().dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(called(invoke, 'voice_ptt_down')).toBe(true))
      expect(called(invoke, 'voice_ptt_up')).toBe(false)
      expect(V._ptt).toBe(true)
      expect(V.mode).toBe('ptt')
    })

    it('Scenario: a hold released OFF the mic leaves no stale click-swallow — the next real tap still disarms', async () => {
      const { invoke, V } = voiceReady()
      V.mode = 'ptt'
      V._ownsVoice = true
      mic().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(200)
      expect(V._holdStarted).toBe(true)
      // Release lands outside the button — no trailing click exists, so
      // the swallow flag must not stand.
      document.body.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
      expect(called(invoke, 'voice_ptt_up')).toBe(true)
      expect(V._ignoreNextMicClick).toBe(false)
      mic().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      mic().dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(invoke).toHaveBeenCalledWith('voice_set_mode', { mode: 'off' })
      expect(V.mode).toBe('off')
    })

    it('Scenario: a right/Ctrl+click in ptt mode never arms a hold capture', async () => {
      const { invoke, V } = voiceReady()
      V.mode = 'ptt'
      V._ownsVoice = true
      mic().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2 }))
      mic().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: true }))
      await vi.advanceTimersByTimeAsync(250)
      expect(called(invoke, 'voice_ptt_down')).toBe(false)
      expect(V._holdStarted).toBeFalsy()
    })

    it('Scenario: a real tap while armed (not capturing) disarms without a capture flicker', () => {
      const { invoke, V } = voiceReady()
      V.mode = 'ptt'
      mic().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      window.dispatchEvent(new MouseEvent('pointerup'))
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(called(invoke, 'voice_ptt_down')).toBe(false)
      expect(V.mode).toBe('off')
    })

    it('Scenario: ptt mode — press-and-hold drives voice_ptt_down/up', async () => {
      const { invoke, V } = voiceReady()
      V.mode = 'ptt'
      V._ownsVoice = true
      mic().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      expect(called(invoke, 'voice_ptt_down')).toBe(false)
      await vi.advanceTimersByTimeAsync(180)
      expect(called(invoke, 'voice_ptt_down')).toBe(true)
      window.dispatchEvent(new MouseEvent('pointerup'))
      expect(called(invoke, 'voice_ptt_up')).toBe(true)
    })

    it('Scenario: caret opens the menu, re-probes voice_tts_info, and paints mode/engine picks', async () => {
      const { invoke, V } = voiceReady()
      caret().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(menu().classList.contains('open')).toBe(true)
      expect(menu().getAttribute('aria-hidden')).toBe('false')
      expect(caret().getAttribute('aria-expanded')).toBe('true')
      await vi.waitFor(() => expect(called(invoke, 'voice_tts_info')).toBe(true))
      expect(seg('off').classList.contains('active')).toBe(true)
      expect(eng('system').classList.contains('active')).toBe(true)
      expect((document.getElementById('voice-fish-section') as HTMLElement).hidden).toBe(true)
    })

    it('Scenario: a second caret click closes the menu (the popover never swallows its trigger)', () => {
      const { V } = voiceReady()
      caret().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(menu().classList.contains('open')).toBe(true)
      caret().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(menu().classList.contains('open')).toBe(false)
      expect(caret().getAttribute('aria-expanded')).toBe('false')
    })

    it('Scenario: menu mode buttons drive setMode (same path as the mic)', () => {
      const { invoke, V } = voiceReady()
      V.openVoiceMenu()
      seg('ptt').dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(V.mode).toBe('ptt')
      expect(invoke).toHaveBeenCalledWith('voice_set_mode', { mode: 'ptt' })
      expect(seg('ptt').classList.contains('active')).toBe(true)
    })

    it('Scenario: a blocked arm from the menu seg (fish, no key) does not arm', () => {
      const { invoke, V } = voiceReady({ engine: 'fish', fishKey: false })
      V.openVoiceMenu()
      seg('auto').dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(V.mode).toBe('off')
      expect(invoke).not.toHaveBeenCalledWith('voice_set_mode', { mode: 'auto' })
      expect((document.getElementById('voice-fish-section') as HTMLElement).hidden).toBe(false)
    })

    it('Scenario: picking Fish Audio switches engine, persists it, and reveals the key field', async () => {
      const { invoke, V } = voiceReady()
      V.openVoiceMenu()
      eng('fish').dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(V.ttsEngine).toBe('fish')
      expect(localStorage.getItem('luna_voice_tts_engine')).toBe('fish')
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('voice_set_tts_engine', { engine: 'fish' }))
      expect((document.getElementById('voice-fish-section') as HTMLElement).hidden).toBe(false)
    })

    it('Scenario: saving a Fish key calls voice_fish_set_key, wipes the input, and repaints from tts_info', async () => {
      const invoke = vi.fn(async (cmd: string) =>
        cmd === 'voice_tts_info'
          ? { engine: 'fish', engines: ['system', 'fish'], fishKeyConfigured: true }
          : null)
      ;(window as any).__TAURI__.core = { invoke }
      const V = M().VoiceEngine
      V.setAvailable(true)
      V.ttsEngine = 'fish'
      V.fishKeyConfigured = false
      V.paintVoiceMenu()

      const input = document.getElementById('voice-fish-key') as HTMLInputElement
      input.value = 'fa-test-key-123'
      document.getElementById('voice-fish-save')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('voice_fish_set_key', { key: 'fa-test-key-123' }))
      await vi.waitFor(() => expect(V.fishKeyConfigured).toBe(true))
      expect(input.value).toBe('')            // the key never lingers in the DOM
      expect((document.getElementById('voice-fish-clear') as HTMLElement).hidden).toBe(false)
      expect(localStorage.getItem('luna_voice_fish_key')).toBeNull() // never persisted to webview storage
    })

    it('Scenario: a failed Fish key save keeps the typed key and paints the error', async () => {
      const invoke = vi.fn(async (cmd: string) => {
        if (cmd === 'voice_fish_set_key') throw new Error('write denied')
        return { engine: 'fish', engines: ['system', 'fish'], fishKeyConfigured: false }
      })
      ;(window as any).__TAURI__.core = { invoke }
      const V = M().VoiceEngine
      V.setAvailable(true)
      V.ttsEngine = 'fish'
      V.fishKeyConfigured = false
      V.openVoiceMenu()
      const input = document.getElementById('voice-fish-key') as HTMLInputElement
      input.value = 'fa-key-that-fails'
      document.getElementById('voice-fish-save')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(V._fishSaveError).toBeTruthy())
      const status = document.getElementById('voice-fish-status') as HTMLElement
      expect(status.textContent).toBe('Save failed — try again')
      expect(status.classList.contains('err')).toBe(true)
      expect(input.value).toBe('fa-key-that-fails')  // the typed key is not lost
      expect(V.fishKeyConfigured).toBe(false)
    })

    it('Scenario: Clear sends a blank key and re-probes', async () => {
      const { invoke, V } = voiceReady({ engine: 'fish', fishKey: true })
      V.openVoiceMenu()
      document.getElementById('voice-fish-clear')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('voice_fish_set_key', { key: '' }))
    })

    it('Scenario: fish.audio link opens the api-keys page via open_external_url', () => {
      const { invoke, V } = voiceReady({ engine: 'fish' })
      V.openVoiceMenu()
      document.getElementById('voice-fish-link')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(invoke).toHaveBeenCalledWith('open_external_url', { url: 'https://fish.audio/app/api-keys/' })
    })

    it('Scenario: Download row calls voice_ensure_model and progress events repaint the label', async () => {
      const { invoke, V } = voiceReady({ modelPresent: false })
      V.openVoiceMenu()
      const btn = document.getElementById('voice-model-download') as HTMLButtonElement
      const text = document.getElementById('voice-model-text') as HTMLElement
      expect(text.textContent).toBe('Speech model required')
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(called(invoke, 'voice_ensure_model')).toBe(true)
      // Progress stream drives the percent label.
      V.onModelProgress({ downloadedBytes: 256, totalBytes: 1024 })
      expect(text.textContent).toBe('Downloading 25%')
      V.onModelProgress({ done: true })
      expect(V.modelPresent).toBe(true)
      expect((document.getElementById('voice-model-row') as HTMLElement).hidden).toBe(true)
    })

    it('Scenario: voice_ensure_model rejection re-enables Download (no stuck spinner)', async () => {
      const invoke = vi.fn(async (cmd: string) => {
        if (cmd === 'voice_ensure_model') throw new Error('disk full')
        return null
      })
      ;(window as any).__TAURI__.core = { invoke }
      const V = M().VoiceEngine
      V.setAvailable(true)
      V.modelPresent = false
      V.paintVoiceMenu()
      V.openVoiceMenu()
      const btn = document.getElementById('voice-model-download') as HTMLButtonElement
      const text = document.getElementById('voice-model-text') as HTMLElement
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(btn.disabled).toBe(false))
      expect(V.modelPresent).toBe(false)
      expect((document.getElementById('voice-model-row') as HTMLElement).hidden).toBe(false)
      expect(text.textContent).toBe('Download failed')
    })

    it('Scenario: model progress streamed from another window still disables Download', () => {
      const { V } = voiceReady({ modelPresent: false })
      V.openVoiceMenu()
      const btn = document.getElementById('voice-model-download') as HTMLButtonElement
      const text = document.getElementById('voice-model-text') as HTMLElement
      // A download started in settings.voice broadcasts here — the button
      // must not offer a second download over it.
      V.onModelProgress({ downloadedBytes: 512, totalBytes: 1024 })
      expect(V._modelDownloading).toBe(true)
      expect(btn.disabled).toBe(true)
      expect(text.textContent).toBe('Downloading 50%')
    })

    it('Scenario: Esc closes an open voice menu; a second Esc still reaches stopSpeaking', () => {
      const { V } = voiceReady()
      V.openVoiceMenu()
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      expect(menu().classList.contains('open')).toBe(false)
      expect(caret().getAttribute('aria-expanded')).toBe('false')
    })

    it('Scenario: Esc in the Fish key field closes the menu and wipes the typed key', () => {
      const { V } = voiceReady({ engine: 'fish' })
      V.openVoiceMenu()
      const input = document.getElementById('voice-fish-key') as HTMLInputElement
      input.value = 'typed-secret-must-not-linger'
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      expect(menu().classList.contains('open')).toBe(false)
      expect(input.value).toBe('')
    })

    it('Scenario: an outside click closes the menu; clicks inside stay open', () => {
      const { V } = voiceReady()
      V.openVoiceMenu()
      menu().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(menu().classList.contains('open')).toBe(true)
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(menu().classList.contains('open')).toBe(false)
    })

    it('Scenario: closing the menu wipes a typed-but-unsaved Fish key', () => {
      const { V } = voiceReady({ engine: 'fish' })
      V.openVoiceMenu()
      const input = document.getElementById('voice-fish-key') as HTMLInputElement
      input.value = 'typed-but-never-saved'
      V.closeVoiceMenu()
      expect(input.value).toBe('')
    })

    it('Scenario: settings.voice edits in the other window repaint via the storage fan-out', () => {
      const { V } = voiceReady()
      window.dispatchEvent(new StorageEvent('storage', { key: 'luna_voice_mode', newValue: 'auto' }))
      expect(V.mode).toBe('auto')
      window.dispatchEvent(new StorageEvent('storage', { key: 'luna_voice_tts_engine', newValue: 'fish' }))
      expect(V.ttsEngine).toBe('fish')
      expect((document.getElementById('voice-fish-section') as HTMLElement).hidden).toBe(false)
    })

    // Regression (review F1): the mode preference is mirrored across windows,
    // but the Rust transcript stream is app-wide. A window that did not start
    // the capture must not auto-send the utterance into its own thread.
    it('Scenario: a mode mirrored from another window never consumes transcripts or speaks replies', () => {
      const { V } = voiceReady()
      const sendSpy = spyOnSend(M()).mockImplementation(() => {})
      window.dispatchEvent(new StorageEvent('storage', { key: 'luna_voice_mode', newValue: 'ptt' }))
      expect(V.mode).toBe('ptt')
      const input = document.getElementById('message-input') as HTMLTextAreaElement
      input.value = ''
      V.handleTranscript('deploy it')
      expect(input.value).toBe('')
      expect(sendSpy).not.toHaveBeenCalled()
      expect(document.querySelectorAll('#chat-messages .msg.user').length).toBe(0)
      expect(V.shouldSpeak()).toBe(false)
      // A local user action takes ownership back.
      V.setMode('ptt')
      expect(V.shouldSpeak()).toBe(true)
    })

    it('Scenario: another window taking over the mode releases this window ownership', () => {
      const { V } = voiceReady()
      V.setMode('auto')
      expect(V._ownsVoice).toBe(true)
      window.dispatchEvent(new StorageEvent('storage', { key: 'luna_voice_mode', newValue: 'ptt' }))
      expect(V._ownsVoice).toBe(false)
    })

    it('Scenario: a hold in a mirrored window (does not own the voice) starts no capture', async () => {
      const { invoke, V } = voiceReady()
      window.dispatchEvent(new StorageEvent('storage', { key: 'luna_voice_mode', newValue: 'ptt' }))
      expect(V.mode).toBe('ptt')
      mic().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(200)
      expect(called(invoke, 'voice_ptt_down')).toBe(false)
      expect(V._ptt).toBe(false)
      window.dispatchEvent(new MouseEvent('pointerup'))
    })

    it('Scenario: another window re-picking the SAME stored mode still releases this window ownership', () => {
      const { V } = voiceReady()
      V.setMode('ptt')
      expect(V._ownsVoice).toBe(true)
      // Window B setMode('ptt') while storage already says 'ptt': no mode
      // event fires, only the unique ownership claim does.
      window.dispatchEvent(new StorageEvent('storage', { key: 'luna_voice_owner', newValue: 'b-1' }))
      expect(V._ownsVoice).toBe(false)
      expect(V.mode).toBe('ptt')
    })

    it('Scenario: every setMode writes a fresh ownership claim to storage', () => {
      const { V } = voiceReady()
      V.setMode('ptt')
      const a = localStorage.getItem('luna_voice_owner')
      V.setMode('ptt')
      const b = localStorage.getItem('luna_voice_owner')
      expect(a).toBeTruthy()
      expect(b).not.toBe(a)
    })

    // Regression (review F2): set_mode and ptt_down are separate async IPC
    // commands; ptt_down sent before the pipeline exists is dropped by Rust.
    it('Scenario: the first Dictate tap sends voice_ptt_down only AFTER voice_set_mode resolved', async () => {
      const { V } = voiceReady()
      let release: () => void = () => {}
      const order: string[] = []
      const invoke = vi.fn((cmd: string, args?: any) => {
        order.push(cmd)
        if (cmd === 'voice_set_mode') {
          return new Promise((res) => { release = () => { order.push('set_mode:resolved'); res({ mode: args.mode, state: 'idle' }) } })
        }
        return Promise.resolve(null)
      })
      ;(window as any).__TAURI__.core = { invoke }
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
      expect(called(invoke, 'voice_ptt_down')).toBe(false)
      expect(V._ptt).toBe(false)
      release()
      await vi.waitFor(() => expect(called(invoke, 'voice_ptt_down')).toBe(true))
      expect(order.indexOf('set_mode:resolved')).toBeLessThan(order.indexOf('voice_ptt_down'))
      expect(V._ptt).toBe(true)
    })

    it('Scenario: Dictate does not capture when Rust refuses ptt (effective mode off)', async () => {
      const { V } = voiceReady()
      const invoke = vi.fn(async (cmd: string) => (cmd === 'voice_set_mode' ? { mode: 'off', state: 'off' } : null))
      ;(window as any).__TAURI__.core = { invoke }
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(V.micPaused).toBe(true))
      expect(called(invoke, 'voice_ptt_down')).toBe(false)
      expect(V._ptt).toBe(false)
    })

    it('Scenario: a refused Voice arm repaints the waveform inactive (no dead live chip)', async () => {
      const { V } = voiceReady()
      const invoke = vi.fn(async (cmd: string) => (cmd === 'voice_set_mode' ? { mode: 'off', state: 'off' } : null))
      ;(window as any).__TAURI__.core = { invoke }
      wave().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(V.micPaused).toBe(true))
      expect(wave().classList.contains('active')).toBe(false)
      expect(wave().title).toBe('Voice')
    })

    // Regression (review F3): _ptt must not outlive the ptt pipeline.
    it('Scenario: switching to Voice (auto) mid-dictation clears the capture flag and the armed mic', async () => {
      const { invoke, V } = voiceReady()
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(V._ptt).toBe(true))
      wave().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(V.mode).toBe('auto')
      expect(V._ptt).toBe(false)
      expect(mic().classList.contains('armed')).toBe(false)
      expect(mic().title).toBe('Dictate')
      expect(wave().classList.contains('active')).toBe(true)
      // The next mic tap starts a fresh dictation instead of a no-op ptt_up.
      invoke.mockClear()
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(called(invoke, 'voice_ptt_up')).toBe(false)
      expect(invoke).toHaveBeenCalledWith('voice_set_mode', { mode: 'ptt' })
    })

    // Regression: voice-error also carries faults that do not end a capture
    // (Fish TTS worker failure, unavailable saved voice, global PTT shortcut
    // registration). Dropping _ptt there left Rust held=true, so the next tap
    // went to setMode(off) and lost the utterance.
    it('Scenario: a TTS voice-error during ptt capture leaves the capture flag alone', async () => {
      const { invoke, V } = voiceReady()
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(V._ptt).toBe(true))
      V.onVoiceError({ message: 'fish TTS request failed: 500' })
      expect(V._ptt).toBe(true)
      expect(mic().title).toBe('Stop dictating')
      // The next tap still ends the capture with ptt_up, not setMode(off).
      invoke.mockClear()
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(called(invoke, 'voice_ptt_up')).toBe(true)
      expect(invoke).not.toHaveBeenCalledWith('voice_set_mode', { mode: 'off' })
    })

    it('Scenario: an errored/off pipeline state clears the dictate capture flag', async () => {
      const { V } = voiceReady()
      mic().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await vi.waitFor(() => expect(V._ptt).toBe(true))
      expect(mic().title).toBe('Stop dictating')
      V.onStateEvent({ state: 'error', mode: 'ptt' })
      expect(V._ptt).toBe(false)
      expect(mic().title).not.toBe('Stop dictating')

      V._ptt = true
      V.onStateEvent({ state: 'error', mode: 'ptt' })
      expect(V._ptt).toBe(false)

      V._ptt = true
      V.onStateEvent({ state: 'off', mode: 'off' })
      expect(V._ptt).toBe(false)
      // A healthy listening state leaves an active capture alone.
      V._ptt = true
      V.onStateEvent({ state: 'listening', mode: 'ptt', level: 0.2 })
      expect(V._ptt).toBe(true)
    })

    it('Scenario: "Voice settings" opens the settings.voice widget and closes the menu', () => {
      const { invoke, V } = voiceReady()
      V.openVoiceMenu()
      document.getElementById('voice-settings-link')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(invoke).toHaveBeenCalledWith('open_widget', { kind: 'settings.voice' })
      expect(menu().classList.contains('open')).toBe(false)
    })
  })

  const called = (invoke: any, cmd: string) =>
    invoke.mock.calls.some((c: any[]) => c[0] === cmd)

  // ───────────────────────────────────────────────────────────────────────────
  // Behavioral Feature: Composer chrome — voice cluster + Grok-style + attach
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Composer chrome (voice cluster, + attach menu)', () => {
    it('Scenario: #voice-cluster present (no #scope-btn in the DOM)', () => {
      expect(document.getElementById('voice-cluster')).not.toBeNull()
      expect(document.getElementById('scope-btn')).toBeNull()
    })

    it('Scenario: + opens the attach menu and Attachment triggers the file input', () => {
      const plus = document.getElementById('attach-plus-btn')!
      const menu = document.getElementById('attach-menu')!
      const item = document.getElementById('attach-menu-attachment')!
      const fileInput = document.getElementById('file-input') as HTMLInputElement
      expect(plus).not.toBeNull()
      expect(plus.getAttribute('type')).toBe('button')
      expect(menu.classList.contains('open')).toBe(false)

      plus.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(menu.classList.contains('open')).toBe(true)
      expect(plus.getAttribute('aria-expanded')).toBe('true')

      const clickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => {})
      item.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(clickSpy).toHaveBeenCalled()
      expect(menu.classList.contains('open')).toBe(false)
      clickSpy.mockRestore()
    })

    it('Scenario: Esc closes an open attach menu the same way other popovers close', () => {
      const plus = document.getElementById('attach-plus-btn')!
      const menu = document.getElementById('attach-menu')!
      plus.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(menu.classList.contains('open')).toBe(true)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      expect(menu.classList.contains('open')).toBe(false)
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Behavioral Feature: Voice — hidden-attribute CSS overrides (regression)
  // .voice-cluster{display:flex} hits the same trap .setting-item did — the
  // [hidden] overrides must be pinned in source.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Voice hidden-attribute CSS overrides', () => {
    // jsdom computes no layout, so the DOM-property assertions elsewhere
    // cannot catch this class of bug: the UA's `[hidden] {display:none}` is
    // NON-important, so ANY author `display:` rule on the same element wins
    // by cascade — .setting-item{display:flex} kept the "Voice isn't available"
    // note visible in every real (WebKit) build. Assert the !important override
    // exists in the stylesheet source.
    it('settings rows: .setting-item[hidden] forces display:none over display:flex', () => {
      expect(htmlContent).toMatch(/\.setting-item\[hidden\]\s*\{\s*display:\s*none\s*!important/)
    })

    it('composer voice cluster: .voice-cluster[hidden] forces display:none over display:flex', () => {
      expect(htmlContent).toMatch(/\.voice-cluster\[hidden\]\s*\{\s*display:\s*none\s*!important/)
    })

    it('menu model row: .voice-model-row[hidden] forces display:none over display:flex', () => {
      expect(htmlContent).toMatch(/\.voice-model-row\[hidden\]\s*\{\s*display:\s*none\s*!important/)
    })

    // The composer reserves the voice cluster's width ONLY once the probe
    // lands — a fixed padding-right on .chat-input wraps text ~76px early
    // in every voice-less build.
    it('composer input: cluster width is reserved via :has(.voice-cluster:not([hidden]))', () => {
      expect(htmlContent).toMatch(/\.composer-input-wrap:has\(\.voice-cluster:not\(\[hidden\]\)\)\s+\.chat-input\s*\{\s*padding-right:\s*120px/)
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Behavioral Feature: Artifacts panel (PRD Part C W1)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Artifacts panel', () => {
    const M = () => (window as any).__MoonInternals
    const sentFrames: any[] = []

    beforeEach(() => {
      sentFrames.length = 0
      const m = M()
      m.WebSocketEngine.send = (f: any) => { sentFrames.push(f) }
      setWs(m, { readyState: WebSocket.OPEN })
      m.State.pinnedArtifacts = []
      m.State.sessionArtifacts = []
      m.State.artifactsPanelOpen = false
      m.State.serverSupportsArtifacts = false
      m.ArtifactsEngine._selectedId = null
      // Ensure the panel is closed and button is hidden at the start of each test.
      const panel = document.getElementById('artifacts-panel')
      if (panel) panel.hidden = true
      const btn = document.getElementById('artifacts-btn')
      if (btn) (btn as HTMLElement).hidden = true
    })

    it('(a) applyPinned populates State and render() lists them in the pinned section', () => {
      const m = M()
      // The panel must be open for the list to be rendered.
      m.ArtifactsEngine.openPanel()

      m.ArtifactsEngine.applyPinned([
        { id: 'pin-1', kind: 'code', title: 'My Script', lang: 'python', content: 'print("hi")',
          origin: null, version: 2, pinnedAt: 1, updatedAt: 1 },
        { id: 'pin-2', kind: 'markdown', title: 'Notes', lang: null, content: '# Hello',
          origin: null, version: 1, pinnedAt: 1, updatedAt: 1 },
      ])

      expect(m.State.pinnedArtifacts).toHaveLength(2)
      const pinnedSection = document.getElementById('artifacts-pinned-section')!
      expect(pinnedSection.hidden).toBe(false)
      const rows = document.querySelectorAll('#artifacts-pinned-list .artifact-row')
      expect(rows.length).toBe(2)
      expect(rows[0]!.textContent).toContain('My Script')
      expect(rows[0]!.textContent).toContain('code')
      expect(rows[0]!.textContent).toContain('v2')
      expect(rows[1]!.textContent).toContain('Notes')

      // NOTE: the header pinned-count badge + its toggle button were removed in
      // the top-bar redesign (the free space now hosts Luna's quip/suggestion).
      // render() still guards on `if (DOM.artifactsBadge)`, so the count update
      // is a no-op when the badge is absent — the panel list above is the
      // surviving surface, and it renders both rows.
    })

    it('(b) clicking Pin in the session list sends an artifact-pin frame', () => {
      const m = M()
      m.ArtifactsEngine.openPanel()

      // Inject a session artifact via the frame pipeline.
      m.ArtifactsEngine.applySession({
        type: 'artifacts-extracted',
        threadId: 'th-1',
        messageId: 'msg-1',
        messageSeq: 0,
        artifacts: [
          { id: 'msg-1:0', source: 'code-fence', path: null, lang: 'js',
            title: 'Snippet', content: 'console.log(42)' },
        ],
      })

      const sessionList = document.getElementById('artifacts-session-list')!
      const pinBtn = sessionList.querySelector('.artifact-row-btn') as HTMLButtonElement
      expect(pinBtn).not.toBeNull()
      expect(pinBtn.textContent).toBe('Pin')
      pinBtn.click()

      expect(sentFrames).toHaveLength(1)
      expect(sentFrames[0]).toMatchObject({
        type: 'artifact-pin',
        id: 'msg-1:0',
        title: 'Snippet',
        content: 'console.log(42)',
        lang: 'js',
      })
    })

    it('(c) applyCapability(false) clears pinned/session state and closes the panel', () => {
      const m = M()
      // First seed some state.
      m.ArtifactsEngine.applyCapability(true)
      m.ArtifactsEngine.applyPinned([
        { id: 'x', kind: 'code', title: 'X', lang: null, content: 'a', origin: null, version: 1, pinnedAt: 1, updatedAt: 1 },
      ])
      m.ArtifactsEngine.applySession({
        type: 'artifacts-extracted', threadId: 't', messageId: 'msg-x', messageSeq: 0,
        artifacts: [{ id: 'msg-x:0', source: 'code-fence', path: null, lang: 'sh', title: 'sh', content: 'ls' }],
      })
      m.ArtifactsEngine.openPanel()
      expect(m.State.pinnedArtifacts).toHaveLength(1)
      expect(m.State.sessionArtifacts).toHaveLength(1)
      expect(m.State.artifactsPanelOpen).toBe(true)

      // NOTE: the artifacts header toggle button was removed in the top-bar
      // redesign; applyCapability still drives the panel + engine state below,
      // and the null-guarded `if (DOM.artifactsBtn)` makes the removed button a
      // no-op. So this now asserts the surviving state transitions only.

      // Simulate connecting to an old server without artifacts support.
      m.handleFrame({ type: 'hello', protocolVersion: 2, kinds: [],
        capabilities: { chat: true, streamingDeltas: true } })

      expect(m.State.serverSupportsArtifacts).toBe(false)
      expect(m.State.pinnedArtifacts).toHaveLength(0)
      expect(m.State.sessionArtifacts).toHaveLength(0)
      expect(m.State.artifactsPanelOpen).toBe(false)
    })

    it('(d) applySession dedups by messageId prefix — re-delivered turns replace their own artifacts', () => {
      const m = M()
      // First delivery: msg-2 produces 2 artifacts.
      m.ArtifactsEngine.applySession({
        type: 'artifacts-extracted', threadId: 't', messageId: 'msg-2', messageSeq: 0,
        artifacts: [
          { id: 'msg-2:0', source: 'code-fence', path: null, lang: 'py', title: 'v1', content: 'a' },
          { id: 'msg-2:1', source: 'code-fence', path: null, lang: 'py', title: 'v1b', content: 'b' },
        ],
      })
      expect(m.State.sessionArtifacts).toHaveLength(2)

      // Second delivery: same messageId — replaces both prior.
      m.ArtifactsEngine.applySession({
        type: 'artifacts-extracted', threadId: 't', messageId: 'msg-2', messageSeq: 0,
        artifacts: [
          { id: 'msg-2:0', source: 'code-fence', path: null, lang: 'py', title: 'v2', content: 'c' },
        ],
      })
      // Only 1 artifact remains — the re-delivered msg-2:0 with title 'v2'.
      expect(m.State.sessionArtifacts).toHaveLength(1)
      expect(m.State.sessionArtifacts[0].title).toBe('v2')

      // A different messageId is NOT affected by the dedup.
      m.ArtifactsEngine.applySession({
        type: 'artifacts-extracted', threadId: 't', messageId: 'msg-3', messageSeq: 1,
        artifacts: [
          { id: 'msg-3:0', source: 'code-fence', path: null, lang: 'ts', title: 'other', content: 'd' },
        ],
      })
      expect(m.State.sessionArtifacts).toHaveLength(2)
      expect(m.State.sessionArtifacts.map((a: any) => a.id)).toEqual(['msg-2:0', 'msg-3:0'])
    })

    it('(e) pop-out button on a pinned artifact invokes open_artifact_widget when Tauri is present', async () => {
      const m = M()
      // Snap-on-open (Rust) positions the pop-out; the click just fires the
      // open with {artifactId, title} — no deck census, no cascade math.
      const invokeMock = vi.fn(async () => undefined)
      ;(window as any).__TAURI__ = {
        ...(window as any).__TAURI__,
        core: { invoke: invokeMock },
      }

      m.ArtifactsEngine.openPanel()
      m.ArtifactsEngine.applyPinned([
        { id: 'pin-pop', kind: 'code', title: 'deploy.sh', lang: 'sh', content: 'echo hi',
          origin: null, version: 3, pinnedAt: 1, updatedAt: 1 },
      ])

      const pinnedList = document.getElementById('artifacts-pinned-list')!
      const popBtn = pinnedList.querySelector('[data-action="pop-out"]') as HTMLButtonElement
      expect(popBtn).not.toBeNull()
      expect(popBtn.textContent).toBe('⤢')

      popBtn.click()

      expect(invokeMock).toHaveBeenCalledWith('open_artifact_widget', {
        artifactId: 'pin-pop',
        title: 'deploy.sh',
      })
      // No deck census, no cascade: exactly one invoke, never list_widget_windows.
      expect(invokeMock).toHaveBeenCalledTimes(1)
      expect(invokeMock).not.toHaveBeenCalledWith('list_widget_windows')
    })

    it('(f) pop-out button on a session artifact PINS it, then opens the widget; no-ops without Tauri', async () => {
      const m = M()

      // Part 1 — with Tauri present.
      const invokeMock = vi.fn(async () => undefined)
      ;(window as any).__TAURI__ = {
        ...(window as any).__TAURI__,
        core: { invoke: invokeMock },
      }

      m.ArtifactsEngine.openPanel()
      m.ArtifactsEngine.applySession({
        type: 'artifacts-extracted', threadId: 't', messageId: 'msg-pop', messageSeq: 0,
        artifacts: [
          { id: 'msg-pop:0', source: 'code-fence', path: null, lang: 'py',
            title: 'snippet.py', content: 'print(1)' },
        ],
      })

      const sessionList = document.getElementById('artifacts-session-list')!
      const popBtn = sessionList.querySelector('[data-action="pop-out"]') as HTMLButtonElement
      expect(popBtn).not.toBeNull()

      popBtn.click()

      // Widget windows render PINNED artifacts: popping out a session row
      // pins it first (artifact-pin rides the WS), then opens a native window.
      expect(invokeMock).toHaveBeenCalledWith('open_artifact_widget', {
        artifactId: 'msg-pop:0',
        title: 'snippet.py',
      })
      // No deck census IPC — AppKit owns independent window placement.
      expect(invokeMock).not.toHaveBeenCalledWith('list_widget_windows')

      // Part 2 — without Tauri (browser env): clicking must NOT throw.
      ;(window as any).__TAURI__ = undefined
      m.ArtifactsEngine.applySession({
        type: 'artifacts-extracted', threadId: 't', messageId: 'msg-pop2', messageSeq: 1,
        artifacts: [
          { id: 'msg-pop2:0', source: 'code-fence', path: null, lang: 'ts',
            title: 'foo.ts', content: 'const x = 1' },
        ],
      })
      const popBtn2 = sessionList.querySelector('[data-action="pop-out"]:last-of-type') as HTMLButtonElement
      // Clicking should not throw even without Tauri.
      expect(() => { popBtn2?.click() }).not.toThrow()
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Behavioral Feature: Workflows gallery panel (PRD Part C W3)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Workflows — /workflows command opens the panel window', () => {
    // The in-chat WorkflowsEngine overlay was retired: the gallery lives in
    // its own system panel window (open_widget kind 'workflows', rendered by
    // panels/workflows.js — covered by panel-workflows.test.ts). The chat
    // window keeps exactly two responsibilities, pinned here: gate the
    // /workflows slash command on the hello `workflows` capability, and
    // summon the panel window when the command dispatches.
    const M = () => (window as any).__MoonInternals

    beforeEach(() => {
      M().State.serverSupportsWorkflows = false
    })

    const helloWith = (capabilities: Record<string, boolean>) =>
      M().handleFrame({
        type: 'hello',
        protocolVersion: 2,
        kinds: [],
        capabilities: { chat: true, streamingDeltas: true, setup: false, ...capabilities },
      })

    it('(a) hello with the workflows capability surfaces the /workflows command', () => {
      helloWith({ workflows: true })
      expect(M().State.serverSupportsWorkflows).toBe(true)
      const ids = M().SlashMenu.buildCommands().map((c: any) => c.id)
      expect(ids).toContain('workflows')
    })

    it('(b) hello without the workflows capability hides the /workflows command', () => {
      helloWith({})
      expect(M().State.serverSupportsWorkflows).toBe(false)
      const ids = M().SlashMenu.buildCommands().map((c: any) => c.id)
      expect(ids).not.toContain('workflows')
    })

    it('(c) dispatching /workflows opens the workflows panel window via open_widget', () => {
      const invoke = vi.fn().mockResolvedValue('panel-workflows')
      ;(window as any).__TAURI__.core = { invoke }
      helloWith({ workflows: true })

      M().SlashMenu.dispatch('workflows', '')

      expect(invoke).toHaveBeenCalledWith('open_widget', { kind: 'workflows' })
    })

    it('(d) the retired in-chat overlay is really gone (no engine, no panel DOM)', () => {
      expect(M().WorkflowsEngine).toBeUndefined()
      expect(document.getElementById('workflows-panel')).toBeNull()
    })

    it('(e) dispatching /workflows off-Tauri (no __TAURI__.core) degrades to a no-op without throwing', () => {
      delete ((window as any).__TAURI__ as any).core
      helloWith({ workflows: true })
      expect(() => M().SlashMenu.dispatch('workflows', '')).not.toThrow()
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: widget-window chrome + the hub-event return channel. The window
  // follows panel.html's native-drag convention and acts on targeted events.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: widget-window chrome + hub-event return channel', () => {
    const M = () => (window as any).__MoonInternals

    beforeEach(() => {
      installSyncRequestAnimationFrame()
      M().ChatState.reset()
    })

    it('the GEAR opens the settings launcher widget', () => {
      const invoke = vi.fn(async () => null)
      ;(window as any).__TAURI__.core = { invoke }
      document.getElementById('toggle-settings')!.click()
      expect(invoke).toHaveBeenCalledWith('open_widget', { kind: 'settings' })
    })

    it('the GEAR degrades to a no-op off-Tauri (no core) without throwing', () => {
      expect(() => document.getElementById('toggle-settings')!.click()).not.toThrow()
    })

    it("hub-event 'fresh-thread' addressed to THIS window starts a new conversation", async () => {
      const m = M()
      m.State.activeThreadId = 'th-old'
      expect(windowEventHandlers['hub-event']).toBeTypeOf('function')
      windowEventHandlers['hub-event']({ payload: { for: 'chat-test', name: 'fresh-thread' } })
      await Promise.resolve()
      await Promise.resolve()
      expect(m.State.activeThreadId).toBeNull()
      expect(document.getElementById('chat-messages')!.textContent)
        .toContain('New conversation started')
    })

    it('hub-events addressed to OTHER windows are ignored (for-discipline)', async () => {
      const m = M()
      m.State.activeThreadId = 'th-keep'
      windowEventHandlers['hub-event']({ payload: { for: 'chat-other', name: 'fresh-thread' } })
      await Promise.resolve()
      await Promise.resolve()
      expect(m.State.activeThreadId).toBe('th-keep')
    })

    it('an unknown hub-event name is ignored without throwing', async () => {
      expect(() => {
        windowEventHandlers['hub-event']({ payload: { for: 'chat-test', name: 'mystery-action' } })
      }).not.toThrow()
      await Promise.resolve()
    })

    // F2 (opus review, rework round on plan Step 1c): if the
    // window.loadConnectionAndConnect bridge is ever missing at fire time
    // (the same swallow shape as the ReferenceError bug this bridge fixed),
    // the handler must NEVER be a silent warn-only no-op - it logs an ERROR
    // naming the consequence and drives the status pill to a visible
    // failure.
    it("hub-event 'profile-changed' with the loadConnectionAndConnect bridge missing logs an ERROR naming the consequence and drives the status pill to 'Reconnect failed'", async () => {
      const m = M()
      m.State.activeThreadId = 'th-should-still-clear'
      const errorSpy = vi.spyOn(console, 'error')
      // Simulate the bridge being unavailable at fire time by deleting the
      // BARE global wiring.ts actually reads (assignBridge normally
      // populates it synchronously during boot). Deleting the
      // __MoonInternals mirror instead (as this test used to) would not
      // simulate production at all - production never populates that
      // mirror in the first place (see wiring.ts's read-site comment), so
      // this branch always fires there regardless of what this test deletes.
      delete (window as any).loadConnectionAndConnect

      windowEventHandlers['hub-event']({ payload: { for: 'chat-test', name: 'profile-changed' } })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      // State reset still runs (harmless hygiene) even though the reconnect
      // itself cannot proceed.
      expect(m.State.activeThreadId).toBeNull()

      expect(errorSpy).toHaveBeenCalled()
      const loggedText = errorSpy.mock.calls.flat().map((a) => String(a)).join(' ')
      expect(loggedText).toContain('loadConnectionAndConnect is unavailable')
      expect(loggedText).toContain('OLD credentials after a profile switch')

      const pill = document.getElementById('connection-status')!
      expect(pill.className).toBe('disconnected')
      expect(pill.textContent).toBe('Reconnect failed')
    })

    // Step 1c Part 2 (opus review, plan Step 1c): Rust now fans
    // profile-changed/connection-changed out to EVERY open window, not just
    // main+panel-chat - so a PARALLEL chat instance (panel-chat-<hash>
    // label) can receive this event for the first time. wiring.ts's guarded
    // listener already handles it correctly (winLabel-driven, not
    // hardcoded), but nothing ever exercised it with a hashed label before
    // this plan's fan-out widen made it reachable.
    it("hub-event 'profile-changed' addressed to a panel-chat-<hash> instance tears down thread state and re-runs the connect waterfall", async () => {
      // Re-boot with a parallel-chat-panel label so winLabel becomes the
      // hashed label instead of the default 'chat-test'.
      mockMe.label = 'panel-chat-a1b2c3'
      const invoke = vi.fn(async (cmd: string) => {
        if (cmd === 'load_connection') return { wsUrl: 'ws://migrated.host:4753/ui', wsToken: 'tok' }
        return null
      })
      ;(window as any).__TAURI__.core = { invoke }
      htmlContent = readChatHtml()
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      await Promise.resolve()
      await Promise.resolve()

      // MODEL PRODUCTION, NOT THE HARNESS (found auditing plan Step 3): this
      // is the SECOND boot in this test, so window.__MoonInternals already
      // exists from the FIRST boot (beforeEach's own
      // evalChatInlineScriptWithBridge call) - which means THIS boot's
      // internal assignBridge call mirrors loadConnectionAndConnect onto it
      // too, purely as a side effect of the double-boot shape. A real
      // window only ever boots ONCE, and production never creates
      // __MoonInternals at all, so that mirror never exists there. Deleting
      // it here (while the BARE window.loadConnectionAndConnect global -
      // the one assignBridge sets unconditionally - stays present) is what
      // actually reproduces the single-boot production shape; without this
      // line the assertions below would pass even if wiring.ts regressed to
      // reading the __MoonInternals mirror again.
      delete (window as any).__MoonInternals.loadConnectionAndConnect

      const m = M()
      m.State.activeThreadId = 'th-old-on-parallel-instance'
      invoke.mockClear()

      expect(windowEventHandlers['hub-event']).toBeTypeOf('function')
      windowEventHandlers['hub-event']({
        payload: { for: 'panel-chat-a1b2c3', name: 'profile-changed' },
      })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()

      // The instance ACTED: thread state torn down (same effect the main
      // window's hub-event handler already produces) ...
      expect(m.State.activeThreadId).toBeNull()
      // ... and the connect waterfall actually re-ran (loadConnectionAndConnect
      // invokes load_connection fresh) - not a no-op that merely reset state.
      // This is the load-bearing assertion: it only passes if the handler
      // reached window.loadConnectionAndConnect WITHOUT going through the
      // now-deleted __MoonInternals mirror.
      // Assert the COMMAND was invoked, not an exact argument tuple. The
      // waterfall calls invoke('load_connection', undefined) - an explicit
      // second arg that toHaveBeenCalledWith('load_connection') treats as a
      // mismatch, so this failed on the caller's arity rather than on the
      // behavior under test (that the waterfall re-ran at all).
      expect(invoke.mock.calls.some((c: unknown[]) => c[0] === 'load_connection')).toBe(true)
    })

    it('window wiring hands title-bar gestures directly to native dragging', () => {
      document.getElementById('title-bar')!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      )
      expect(mockMe.startDragging).toHaveBeenCalledTimes(1)
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: attachments composer (Phase-1 uploads, copied engine). FileReader
  // paths run under REAL timers — jsdom delivers reader events async.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: attachments composer', () => {
    const M = () => (window as any).__MoonInternals
    const A = () => M().Attachments

    beforeEach(() => {
      installSyncRequestAnimationFrame()
      M().ChatState.reset()
      A().items = []
      A().setError(null)
      A().render()
    })

    it('classify() routes images / text / pdf / binary correctly', () => {
      expect(A().classify({ type: 'image/png', name: 'shot.png' })).toBe('image')
      expect(A().classify({ type: '', name: 'main.ts' })).toBe('text')
      expect(A().classify({ type: 'text/plain', name: 'notes' })).toBe('text')
      expect(A().classify({ type: 'application/pdf', name: 'doc.pdf' })).toBe('pdf')
      expect(A().classify({ type: '', name: 'paper.pdf' })).toBe('pdf')
      expect(A().classify({ type: 'application/octet-stream', name: 'blob.bin' })).toBe('binary')
    })

    it('an unsupported binary is declined with a visible error (no item staged)', async () => {
      vi.useRealTimers()
      await A().addFiles([new File(['x'], 'blob.bin', { type: 'application/octet-stream' })])
      const err = document.getElementById('attach-error') as HTMLElement
      expect(err.hidden).toBe(false)
      expect(err.textContent).toContain("can't read blob.bin")
      expect(A().items).toHaveLength(0)
    })

    it('a text file stages a chip, folds into the WIRE text, and stays out of the visible bubble', async () => {
      vi.useRealTimers()
      await A().addFiles([new File(['const x = 1'], 'snippet.ts', { type: 'text/plain' })])
      expect(A().items).toHaveLength(1)

      const strip = document.getElementById('attachments-strip') as HTMLElement
      expect(strip.hidden).toBe(false)
      expect(strip.querySelectorAll('.attachment-chip').length).toBe(1)
      expect(strip.textContent).toContain('snippet.ts')

      const m = M()
      m.State.threadCreateIntent = 'attach'
      m.handleFrame({ type: 'thread-created', thread: { id: 'th-att' } })
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })   // connected: the send delivers, so the bubble paints + composer clears
      const sendSpy = spyOnSend(m).mockImplementation(() => {})
      const ta = document.getElementById('message-input') as HTMLTextAreaElement
      ta.value = 'see attached'
      document.getElementById('chat-form')!.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }))

      const um = sendSpy.mock.calls.find((c) => (c[0] as any).type === 'user-message')![0] as any
      expect(um.text).toContain('see attached')
      expect(um.text).toContain('<attached-file name="snippet.ts">')
      expect(um.text).toContain('const x = 1')
      // The visible bubble shows only the typed text + a preview chip.
      const bubble = document.querySelector('#chat-messages .msg.user')!
      expect(bubble.textContent).not.toContain('const x = 1')
      expect(bubble.querySelector('.attachment-chip')).not.toBeNull()
      // Composer state cleared after send.
      expect(A().items).toHaveLength(0)
      expect((document.getElementById('attachments-strip') as HTMLElement).hidden).toBe(true)
    })

    it('the × chip button removes a staged attachment', () => {
      A().items = [{ id: 'att_1', kind: 'text', name: 'a.txt', text: 'hi' }]
      A().render()
      const strip = document.getElementById('attachments-strip') as HTMLElement
      expect(strip.querySelectorAll('.attachment-chip').length).toBe(1)
      ;(strip.querySelector('.att-remove') as HTMLButtonElement).click()
      expect(A().items).toHaveLength(0)
      expect(strip.hidden).toBe(true)
    })

    it('the per-turn cap (8) rejects the 9th file with a visible error', async () => {
      vi.useRealTimers()
      A().items = Array.from({ length: 8 }, (_, i) => ({
        id: 'att_' + i, kind: 'text', name: i + '.txt', text: 'x',
      }))
      await A().addFiles([new File(['y'], 'ninth.txt', { type: 'text/plain' })])
      expect(A().items).toHaveLength(8)
      expect(document.getElementById('attach-error')!.textContent).toContain('Max 8 attachments')
    })

    it('wireAttachments() carries images/PDFs; textBlock() folds text files in XML tags', () => {
      A().items = [
        { id: '1', kind: 'image', name: 'p.png', mediaType: 'image/png', data: 'AAAA' },
        { id: '2', kind: 'pdf', name: 'd.pdf', mediaType: 'application/pdf', data: 'BBBB' },
        { id: '3', kind: 'text', name: 'n.md', text: '# hi' },
      ]
      expect(A().wireAttachments()).toEqual([
        { mediaType: 'image/png', data: 'AAAA' },
        { mediaType: 'application/pdf', data: 'BBBB' },
      ])
      expect(A().textBlock()).toBe('<attached-file name="n.md">\n# hi\n</attached-file>')
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: Subagent (Agent tool) rendering
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Subagent (Agent tool) rendering', () => {
    const M = () => (window as any).__MoonInternals

    beforeEach(() => {
      installSyncRequestAnimationFrame()
      M().ChatState.reset()
      const chat = document.getElementById('chat-messages')!
    })

    // ── ChatState.applyToolCall preserves parentToolUseId ────────────────────
    it('applyToolCall stores parentToolUseId on the segment when present', () => {
      const state = M().ChatState
      state.applyToolCall('t1', 'tc-1', 'Agent', { description: 'do stuff', prompt: 'x' }, 'parent-42')
      const seg = state.turns[0].segments[0]
      expect(seg.kind).toBe('tool')
      expect(seg.name).toBe('Agent')
      expect(seg.parentToolUseId).toBe('parent-42')
    })

    it('applyToolCall without parentToolUseId leaves the field absent (no undefined key)', () => {
      const state = M().ChatState
      state.applyToolCall('t1', 'tc-1', 'Read', { file_path: '/etc/hosts' })
      const seg = state.turns[0].segments[0]
      expect(seg.kind).toBe('tool')
      expect('parentToolUseId' in seg).toBe(false)
    })

    // ── appendToolCallCard: Agent label with description ─────────────────────
    // ChatRenderer.buildToolStep (a pure seg->card renderer) has no
    // replacement post-S15 - MessageList.tsx's ToolCard only renders as part
    // of the full reducer-driven turn tree (see chatModel.ts's module doc).
    // These cases now drive the same OBSERVABLE behavior through the real
    // bridge: appendToolCallCard(frame) dispatches applyToolCall + flushes,
    // then returns the rendered `.tool-call-card` by data-tool-call-id -
    // exactly what buildToolStep(seg, turnId) used to hand back directly.
    function buildToolStep(seg: any, turnId: string) {
      return M().appendToolCallCard({
        turnId,
        toolCallId: seg.id,
        name: seg.name,
        input: seg.input,
        ...(seg.parentToolUseId ? { parentToolUseId: seg.parentToolUseId } : {}),
      })
    }

    it('buildToolStep renders "Agent — <description>" for an Agent tool call with a description', () => {
      const seg = {
        kind: 'tool',
        id: 'tc-agent',
        name: 'Agent',
        input: { description: 'Research lunar cycles', prompt: 'look it up' },
        result: null,
      }
      const card = buildToolStep(seg, 'turn-1')
      const nameEl = card.querySelector('.tool-card-name')!
      expect(nameEl.textContent).toBe('Agent — Research lunar cycles')
    })

    it('buildToolStep renders "Agent — <description>" for a Task (legacy alias) tool call', () => {
      const seg = {
        kind: 'tool',
        id: 'tc-task',
        name: 'Task',
        input: { description: 'Compile the report', prompt: 'do it' },
        result: null,
      }
      const card = buildToolStep(seg, 'turn-1')
      const nameEl = card.querySelector('.tool-card-name')!
      expect(nameEl.textContent).toBe('Agent — Compile the report')
    })

    it('buildToolStep renders just the tool name for Agent/Task when input has no description', () => {
      const seg = {
        kind: 'tool',
        id: 'tc-noDesc',
        name: 'Agent',
        input: { prompt: 'do something' },
        result: null,
      }
      const card = buildToolStep(seg, 'turn-1')
      const nameEl = card.querySelector('.tool-card-name')!
      expect(nameEl.textContent).toBe('Agent')
    })

    it('buildToolStep appends a muted subagent_type span when subagent_type is present', () => {
      const seg = {
        kind: 'tool',
        id: 'tc-sub',
        name: 'Agent',
        input: { description: 'Analyze code', prompt: 'x', subagent_type: 'codebase-analyzer' },
        result: null,
      }
      const card = buildToolStep(seg, 'turn-1')
      const nameEl = card.querySelector('.tool-card-name')!
      expect(nameEl.textContent).toBe('Agent — Analyze code')
      const sub = card.querySelector('.tool-card-subtype')!
      expect(sub).not.toBeNull()
      expect(sub.textContent).toBe('codebase-analyzer')
    })

    // ── ↳ prefix for parented (nested subagent) segments ────────────────────
    it('buildToolStep prefixes the label with "↳ " when seg.parentToolUseId is set', () => {
      const seg = {
        kind: 'tool',
        id: 'tc-nested',
        name: 'Read',
        input: { file_path: '/etc/hosts' },
        result: null,
        parentToolUseId: 'parent-agent-id',
      }
      const card = buildToolStep(seg, 'turn-1')
      const nameEl = card.querySelector('.tool-card-name')!
      expect(nameEl.textContent).toBe('↳ Read')
    })

    it('buildToolStep prefixes "↳ Agent — <desc>" when a parented Agent has a description', () => {
      const seg = {
        kind: 'tool',
        id: 'tc-nested-agent',
        name: 'Agent',
        input: { description: 'Sub-task', prompt: 'do it' },
        result: null,
        parentToolUseId: 'outer-agent-call',
      }
      const card = buildToolStep(seg, 'turn-1')
      const nameEl = card.querySelector('.tool-card-name')!
      expect(nameEl.textContent).toBe('↳ Agent — Sub-task')
    })

    it('buildToolStep does NOT add the "↳ " prefix when parentToolUseId is absent', () => {
      const seg = {
        kind: 'tool',
        id: 'tc-top',
        name: 'Bash',
        input: { command: 'ls' },
        result: null,
      }
      const card = buildToolStep(seg, 'turn-1')
      const nameEl = card.querySelector('.tool-card-name')!
      expect(nameEl.textContent).toBe('Bash')
      expect(nameEl.textContent).not.toContain('↳')
    })

    // ── Input-dump clamp for long string values ──────────────────────────────
    it('buildToolStep elides a string field over 400 chars in the input dump', () => {
      const longPrompt = 'x'.repeat(600)
      const seg = {
        kind: 'tool',
        id: 'tc-long',
        name: 'Agent',
        input: { description: 'big task', prompt: longPrompt },
        result: null,
      }
      const card = buildToolStep(seg, 'turn-1')
      const inputEl = card.querySelector('.tool-card-input')!
      expect(inputEl.textContent).toContain('… (+200 chars)')
      // The full value must not appear (it was elided).
      expect(inputEl.textContent).not.toContain(longPrompt)
      // The first 400 chars should appear.
      expect(inputEl.textContent).toContain('x'.repeat(400))
    })

    it('buildToolStep does NOT elide string fields at or under 400 chars', () => {
      const borderline = 'y'.repeat(400)
      const seg = {
        kind: 'tool',
        id: 'tc-border',
        name: 'Read',
        input: { file_path: borderline },
        result: null,
      }
      const card = buildToolStep(seg, 'turn-1')
      const inputEl = card.querySelector('.tool-card-input')!
      expect(inputEl.textContent).not.toContain('… (+')
      expect(inputEl.textContent).toContain(borderline)
    })

    it('buildToolStep clamp applies to ALL tools, not just Agent (a large Bash command is also elided)', () => {
      const bigCmd = 'z'.repeat(500)
      const seg = {
        kind: 'tool',
        id: 'tc-bash-long',
        name: 'Bash',
        input: { command: bigCmd },
        result: null,
      }
      const card = buildToolStep(seg, 'turn-1')
      const inputEl = card.querySelector('.tool-card-input')!
      expect(inputEl.textContent).toContain('… (+100 chars)')
      expect(inputEl.textContent).not.toContain(bigCmd)
    })

    // ── End-to-end via handleFrame (regression guard) ────────────────────────
    it('a tool-call frame with name=Agent renders "Agent — <description>" in the timeline', () => {
      M().handleFrame({
        type: 'tool-call',
        turnId: 't1',
        toolCallId: 'tc-agent',
        name: 'Agent',
        input: { description: 'Run the search', prompt: 'find stuff' },
      })
      const nameEl = document.querySelector('.tool-card-name')!
      expect(nameEl).not.toBeNull()
      expect(nameEl.textContent).toBe('Agent — Run the search')
    })

    it('a tool-call frame with parentToolUseId stores the id in ChatState and renders "↳ " prefix', () => {
      M().handleFrame({
        type: 'tool-call',
        turnId: 't1',
        toolCallId: 'tc-nested',
        name: 'Read',
        input: { file_path: '/tmp/x' },
        parentToolUseId: 'parent-call-id',
      })
      // Reducer stored it.
      const seg = M().ChatState.turns[0].segments[0]
      expect(seg.parentToolUseId).toBe('parent-call-id')
      // Renderer showed the ↳ prefix.
      const nameEl = document.querySelector('.tool-card-name')!
      expect(nameEl.textContent).toBe('↳ Read')
    })

    it('an old server frame without parentToolUseId renders exactly as before (no prefix, no breakage)', () => {
      M().handleFrame({
        type: 'tool-call',
        turnId: 't1',
        toolCallId: 'tc-plain',
        name: 'Bash',
        input: { command: 'echo hi' },
      })
      const nameEl = document.querySelector('.tool-card-name')!
      expect(nameEl.textContent).toBe('Bash')
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: S4 Agents-panel jump link (clickable card + luna:// prose links)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: S4 Agents-panel jump link', () => {
    const M = () => (window as any).__MoonInternals

    it('a top-level Agent card shows a "view ↗" link that opens the agents panel for the active thread', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      M().State.activeThreadId = 'thr-1'
      const card = M().appendToolCallCard({
        type: 'tool-call', threadId: 'thr-1', turnId: 'turn-1', toolCallId: 'ag1',
        name: 'Agent', input: { description: 'map the repo' },
      })
      const link = card.querySelector('.agent-view-link') as HTMLButtonElement
      expect(link).not.toBeNull()
      link.click()
      expect(invoke).toHaveBeenCalledWith('open_widget', { kind: 'agents', params: { thread: 'thr-1' } })
    })

    it('a NESTED Agent step (parentToolUseId set) has NO view link — nested spawns share one panel', () => {
      const card = M().appendToolCallCard({
        type: 'tool-call', threadId: 'thr-1', turnId: 'turn-1', toolCallId: 'ag2',
        name: 'Agent', input: { description: 'sub' }, parentToolUseId: 'ag1',
      })
      expect(card.querySelector('.agent-view-link')).toBeNull()
    })

    it('clicking the view link does not toggle the <details> (stopPropagation)', () => {
      ;(window as any).__TAURI__.core = { invoke: vi.fn().mockResolvedValue(undefined) }
      M().State.activeThreadId = 'thr-1'
      const card = M().appendToolCallCard({
        type: 'tool-call', threadId: 'thr-1', turnId: 'turn-1', toolCallId: 'ag1',
        name: 'Agent', input: { description: 'x' },
      })
      const details = card.querySelector('details') as HTMLDetailsElement
      const before = details.open
      ;(card.querySelector('.agent-view-link') as HTMLButtonElement).click()
      expect(details.open).toBe(before)
    })

    it('a luna:// link in an assistant message opens the named widget via open_widget', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      const chat = document.getElementById('chat-messages')!
      // Render an assistant body with a luna:// markdown link (real renderer).
      const bubble = document.createElement('div')
      bubble.innerHTML = M().renderMarkdown('[open the agents panel](luna://widget/agents?thread=thr-1)')
      chat.appendChild(bubble)
      const a = chat.querySelector('a[data-luna-link]') as HTMLAnchorElement
      expect(a).not.toBeNull()
      a.click()
      expect(invoke).toHaveBeenCalledWith('open_widget', { kind: 'agents', params: { thread: 'thr-1' } })
    })

    it('a non-luna markdown link is NOT tagged and routes to open_external_url (not open_widget)', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      const chat = document.getElementById('chat-messages')!
      const bubble = document.createElement('div')
      bubble.innerHTML = M().renderMarkdown('[docs](https://example.com)')
      chat.appendChild(bubble)
      expect(chat.querySelector('a[data-luna-link]')).toBeNull()
      const a = chat.querySelector('a') as HTMLAnchorElement
      a.click()
      expect(invoke).not.toHaveBeenCalledWith('open_widget', expect.anything())
      expect(invoke).toHaveBeenCalledWith('open_external_url', { url: a.href })
    })

    it('an external https link opens the system browser via open_external_url', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      const chat = document.getElementById('chat-messages')!
      const bubble = document.createElement('div')
      bubble.innerHTML = M().renderMarkdown('[PR #123](https://github.com/fourcolors/luna/pull/123)')
      chat.appendChild(bubble)
      const a = chat.querySelector('a[href]') as HTMLAnchorElement
      expect(a).not.toBeNull()
      a.click()
      expect(invoke).toHaveBeenCalledWith('open_external_url', { url: a.href })
    })

    it('an http:// (non-https) link is prevented from navigating but NOT handed to the opener', () => {
      // The JS scheme gate mirrors the Rust open_external_url allowlist (https +
      // mailto only). http:// is refused by Rust, so it is dropped in JS after
      // preventDefault rather than wasting an IPC round-trip + logging a warn.
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      const chat = document.getElementById('chat-messages')!
      const bubble = document.createElement('div')
      bubble.innerHTML = M().renderMarkdown('[insecure](http://example.com/x)')
      chat.appendChild(bubble)
      const a = chat.querySelector('a[href]') as HTMLAnchorElement
      expect(a).not.toBeNull()
      expect(a.hasAttribute('data-luna-link')).toBe(false)
      // Dispatch a cancelable click so we can assert the webview is not navigated.
      const ev = new window.MouseEvent('click', { bubbles: true, cancelable: true })
      a.dispatchEvent(ev)
      expect(ev.defaultPrevented).toBe(true) // anti-navigation preserved
      expect(invoke).not.toHaveBeenCalledWith('open_external_url', expect.anything()) // no wasted IPC / warn
    })

    it('a luna://artifact/<id> link reopens the pinned artifact via open_artifact_widget (title from cache)', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      M().State.pinnedArtifacts = [{ id: 'widget:pr-tracker', title: 'PR Tracker', kind: 'widget' }]
      const chat = document.getElementById('chat-messages')!
      const bubble = document.createElement('div')
      bubble.innerHTML = M().renderMarkdown('[reopen the tracker](luna://artifact/widget:pr-tracker)')
      chat.appendChild(bubble)
      const a = chat.querySelector('a[data-luna-link]') as HTMLAnchorElement
      expect(a).not.toBeNull()
      a.click()
      expect(invoke).toHaveBeenCalledWith('open_artifact_widget', {
        artifactId: 'widget:pr-tracker',
        title: 'PR Tracker',
      })
    })

    it('a luna://artifact/<id> link still opens (empty title) when the id is not in the pinned cache', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      M().State.pinnedArtifacts = []
      const chat = document.getElementById('chat-messages')!
      const bubble = document.createElement('div')
      bubble.innerHTML = M().renderMarkdown('[reopen](luna://artifact/widget:unknown)')
      chat.appendChild(bubble)
      ;(chat.querySelector('a[data-luna-link]') as HTMLAnchorElement).click()
      expect(invoke).toHaveBeenCalledWith('open_artifact_widget', {
        artifactId: 'widget:unknown',
        title: '',
      })
    })

    it('a luna://artifact link with a malformed id is ignored (no throw, no open)', () => {
      const invoke = vi.fn().mockResolvedValue(undefined)
      ;(window as any).__TAURI__.core = { invoke }
      const chat = document.getElementById('chat-messages')!
      const bubble = document.createElement('div')
      // "%E0%" is malformed percent-encoding — decodeURIComponent throws on it.
      bubble.innerHTML = M().renderMarkdown('[broken](luna://artifact/%E0%)')
      chat.appendChild(bubble)
      const a = chat.querySelector('a[data-luna-link]') as HTMLAnchorElement
      expect(a).not.toBeNull()
      expect(() => a.click()).not.toThrow()
      expect(invoke).not.toHaveBeenCalledWith('open_artifact_widget', expect.anything())
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: top-bar redesign — animated Luna face + free-space quip/suggestion
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: top-bar — animated Luna face + free-space bar', () => {
    const M = () => (window as any).__MoonInternals
    const face = () => document.getElementById('luna-face') as HTMLElement
    const quip = () => document.getElementById('luna-quip') as HTMLElement
    const chip = () => document.getElementById('luna-suggestion') as HTMLButtonElement
    const chipText = () => document.getElementById('luna-suggestion-text') as HTMLElement

    it('MoonFace.setConnection maps status classes to face states', () => {
      M().MoonFace.setConnection('connecting')
      expect(face().dataset.state).toBe('connecting')
      M().MoonFace.setConnection('disconnected')
      expect(face().dataset.state).toBe('offline')
      M().MoonFace.setConnection('connected')
      expect(face().dataset.state).toBe('')              // awake / idle
      M().MoonFace.setConnection('version-warning')
      expect(face().dataset.state).toBe('')              // still chatting → awake
    })

    it('MoonFace resolves by priority: connection > thinking > suggesting', () => {
      M().MoonFace.setConnection('connected')
      M().MoonFace.setSuggesting(true)
      expect(face().dataset.state).toBe('suggesting')
      M().MoonFace.setBusy(true)
      expect(face().dataset.state).toBe('busy')          // thinking beats suggesting
      M().MoonFace.setConnection('disconnected')
      expect(face().dataset.state).toBe('offline')       // connection beats all
      M().MoonFace.setBusy(false)
      M().MoonFace.setSuggesting(false)
      M().MoonFace.setConnection('connected')
      expect(face().dataset.state).toBe('')
    })

    it('updateStatus drives the face: open → awake, drop → offline', () => {
      M().WebSocketEngine.updateStatus('connected', 'Connected')
      expect(face().dataset.state).toBe('')
      M().WebSocketEngine.updateStatus('disconnected', 'Disconnected')
      expect(face().dataset.state).toBe('offline')
    })

    it('a turn in flight makes the face think; turn-complete settles it', () => {
      M().WebSocketEngine.updateStatus('connected', 'Connected')
      M().MoonFace.setBusy(true)
      expect(face().dataset.state).toBe('busy')
      M().handleFrame({ type: 'turn-complete', turnId: 't-1' })
      expect(face().dataset.state).toBe('')
    })

    it('MoonBar.showSuggestion swaps the quip for a chip; clearSuggestion restores it', () => {
      M().MoonBar.showSuggestion({ id: 'a1', title: 'Draft a reply to Sarah' })
      expect(chip().hidden).toBe(false)
      expect(quip().hidden).toBe(true)
      expect(chipText().textContent).toBe('Draft a reply to Sarah')
      M().MoonBar.clearSuggestion()
      expect(chip().hidden).toBe(true)
      expect(quip().hidden).toBe(false)
    })

    it('a proposed suggested-action surfaces in the bar + happy face; the docked panel opens only on chip click', () => {
      M().WebSocketEngine.updateStatus('connected', 'Connected')
      M().State.activeThreadId = 'th-1'
      M().SuggestedActionsEngine.applyCapability(true)
      M().SuggestedActionsEngine.applySet({
        type: 'suggested-action-set', threadId: 'th-1',
        actions: [{ id: 'act-1', threadId: 'th-1', actionType: 'task', title: 'Book the flight', status: 'proposed', createdAt: 1 }],
      })
      expect(chip().hidden).toBe(false)
      expect(chipText().textContent).toBe('Book the flight')
      expect(face().dataset.state).toBe('suggesting')

      const panel = document.getElementById('suggested-action-panel') as HTMLElement
      expect(panel.hidden).toBe(true)                    // bar is the teaser; panel is on-demand
      chip().click()
      expect(panel.hidden).toBe(false)                   // chip click reveals the full panel
      expect(panel.dataset.actionId).toBe('act-1')
    })

    it('dismissing the only proposed action clears the chip and resets the face', () => {
      M().WebSocketEngine.updateStatus('connected', 'Connected')
      M().State.activeThreadId = 'th-2'
      M().SuggestedActionsEngine.applyCapability(true)
      M().SuggestedActionsEngine.applySet({
        type: 'suggested-action-set', threadId: 'th-2',
        actions: [{ id: 'act-2', threadId: 'th-2', actionType: 'research', title: 'Compare prices', status: 'proposed', createdAt: 1 }],
      })
      expect(chip().hidden).toBe(false)
      M().SuggestedActionsEngine._respond('act-2', 'dismiss')
      expect(chip().hidden).toBe(true)
      expect(face().dataset.state).toBe('')
    })

    it('the suggestion chip exposes the title as its accessible name', () => {
      M().MoonBar.showSuggestion({ id: 'a9', title: 'Book the flight' })
      // A static aria-label would mask the visible title from screen readers;
      // showSuggestion must fold the title into the accessible name.
      expect(chip().getAttribute('aria-label')).toContain('Book the flight')
    })

    it('the liveness watchdog settles a stuck "thinking" face into reconnecting', () => {
      M().WebSocketEngine.updateStatus('connected', 'Connected')
      M().State.activeTurnId = 't-w'
      M().MoonFace.setBusy(true)
      expect(face().dataset.state).toBe('busy')
      M().WebSocketEngine.startTurnTimeout()
      vi.advanceTimersByTime(90000)
      // Dead link → recover it. The face reports reconnecting rather than
      // going quietly idle with no explanation.
      expect(face().dataset.state).toBe('connecting')
    })

    it('disconnect() clears a stuck "thinking" so it cannot resurface on reconnect', () => {
      M().WebSocketEngine.updateStatus('connected', 'Connected')
      M().MoonFace.setBusy(true)
      expect(face().dataset.state).toBe('busy')
      // disconnect() does not touch _conn, so without the busy-clear the face
      // would still resolve to 'busy'; the fix settles it.
      M().WebSocketEngine.disconnect()
      expect(face().dataset.state).toBe('')
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: window chrome (collapse into moon) - moved. The Luna-specific
  // workspace-collapse action is now a React-mounted Astryx Button
  // (frontend-react/src/chat/chat-chrome-mount.tsx, reusing widget.html's
  // CollapseMoonButton verbatim), not static markup with an inline listener,
  // so its "clicking it invokes collapse_to_moon" behavior is verified at
  // the component level in chat-chrome.test.tsx instead of by clicking
  // #collapse-moon-btn (that id no longer exists - see chat-chrome.test.tsx's
  // markup assertions).
  // ───────────────────────────────────────────────────────────────────────────
  // Feature: drawer "+ New" button — mints a fresh thread IN THIS window
  // (single-window model), and is disarmed entirely in pinned windows
  // (one-thread-forever invariant). The title bar's duplicate + button was
  // removed; #thread-drawer-new is the only new-thread affordance left.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: drawer "+ New" button (new thread in place)', () => {
    const M = () => (window as any).__MoonInternals

    it('Scenario: clicking "+ New" in a normal window calls newConversation and never open_widget', () => {
      const m = M()
      const invoke = vi.fn(async () => null)
      ;(window as any).__TAURI__.core = { invoke }
      const newConv = vi.spyOn(m.ChatEngine, 'newConversation').mockImplementation(() => {})
      document.getElementById('thread-drawer-new')!.click()
      expect(newConv).toHaveBeenCalledTimes(1)
      expect(invoke).not.toHaveBeenCalledWith('open_widget', expect.anything())
    })

    it('Scenario: clicking "+ New" preserves the typed draft and staged attachments (they carry into the fresh thread)', () => {
      const m = M()
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })
      const input = document.getElementById('message-input') as HTMLTextAreaElement
      input.value = 'draft that must survive'
      input.style.height = '120px'
      m.Attachments.items = [{ id: 'att_x', kind: 'text', name: 'notes.txt', text: 'notes' }]
      m.Attachments.render()
      const sendNewThread = spyOnEngine(m, 'sendNewThread').mockImplementation(() => {})

      document.getElementById('thread-drawer-new')!.click()

      expect(sendNewThread).toHaveBeenCalledTimes(1)
      expect(input.value).toBe('draft that must survive')
      expect(input.style.height).toBe('120px')
      expect(m.Attachments.items).toHaveLength(1)
      expect((document.getElementById('attachments-strip') as HTMLElement).hidden).toBe(false)
    })

    it('Scenario: the online "+ New" waits for thread-created before arming the snapshot watchdog', () => {
      const m = M()
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })
      const watchdog = spyOnEngine(m, 'startSubscribeTimeout')

      document.getElementById('thread-drawer-new')!.click()

      expect(watchdog).not.toHaveBeenCalled()
      m.handleFrame({ type: 'thread-created', thread: { id: 'fresh-thread' } })
      expect(watchdog).toHaveBeenCalledTimes(1)
      expect(m.State.subscribeTimeout).not.toBeNull()
    })

    it('Scenario: an in-flight informational thread-list cannot attach the previous latest thread while "+ New" is minting', () => {
      const m = M()
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })
      m.State.activeThreadId = 'current-thread'
      const send = spyOnSend(m).mockImplementation(() => {})

      document.getElementById('thread-drawer-new')!.click()
      m.handleFrame({ type: 'thread-list', threads: [{ id: 'previous-latest' }] })

      expect(m.State.activeThreadId).toBeNull()
      expect(send).not.toHaveBeenCalledWith({ type: 'subscribe', threadId: 'previous-latest' })
    })

    it('Scenario: thread-create-error stays on the fresh surface and never falls back to the previous latest thread', () => {
      const m = M()
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })
      const send = spyOnSend(m).mockImplementation(() => {})

      document.getElementById('thread-drawer-new')!.click()
      m.handleFrame({ type: 'thread-create-error', message: 'Could not create the thread. Please try again.' })
      m.handleFrame({ type: 'thread-list', threads: [{ id: 'previous-latest' }] })

      expect(m.State.activeThreadId).toBeNull()
      expect(send).not.toHaveBeenCalledWith({ type: 'subscribe', threadId: 'previous-latest' })
      expect(document.getElementById('chat-messages')!.textContent).toContain('Could not create the thread')
    })

    it('Scenario: double-clicking "+ New" emits only one new-thread request while creation is pending', () => {
      const m = M()
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })
      const send = spyOnSend(m).mockImplementation(() => {})

      document.getElementById('thread-drawer-new')!.click()
      document.getElementById('thread-drawer-new')!.click()

      const creates = send.mock.calls.filter(([frame]) => frame.type === 'new-thread')
      expect(creates).toHaveLength(1)
    })

    it('Scenario: choosing an existing row while creation is pending wins over the late thread-created ack', () => {
      const m = M()
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })
      const send = spyOnSend(m).mockImplementation(() => {})

      document.getElementById('thread-drawer-new')!.click()
      m.ThreadDrawerEngine.onRowClick('chosen-thread')
      m.handleFrame({ type: 'thread-created', thread: { id: 'late-fresh-thread' } })

      expect(m.State.activeThreadId).toBe('chosen-thread')
      expect(send).not.toHaveBeenCalledWith({ type: 'subscribe', threadId: 'late-fresh-thread' })
    })

    it('Scenario: a stale snapshot from a previous subscription cannot overwrite the newly active thread', () => {
      const m = M()
      m.State.activeThreadId = 'fresh-thread'
      m.ChatState.reset()
      m.ChatState.appendBanner('fresh surface')
      m.ChatLoop.flush()

      m.handleFrame({
        type: 'thread-snapshot',
        threadId: 'previous-latest',
        messages: [{ role: 'assistant', text: 'old thread history' }],
      })

      expect(m.State.activeThreadId).toBe('fresh-thread')
      expect(document.getElementById('chat-messages')!.textContent).toContain('fresh surface')
      expect(document.getElementById('chat-messages')!.textContent).not.toContain('old thread history')
    })

    it('Scenario: under the PoolEngine dark flag a connected "+ New" mints immediately (engine-aware gate)', () => {
      // Re-boot the page with the pool vendor + dark flag so the delegation
      // block is live - the pool path never assigns State.ws, so a raw
      // readyState gate would wrongly take the offline branch here.
      loadVendorInto(window, 'pool-engine.js')
      localStorage.setItem('luna_pool_engine', '1')
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      const m = M()
      expect(m.USE_POOL_ENGINE).toBe(true)
      setWs(m, null)
      m.PoolEngine._isConnected = true
      const mint = vi.spyOn(m.PoolEngine, 'sendNewThread').mockImplementation(() => {})

      document.getElementById('thread-drawer-new')!.click()

      expect(mint).toHaveBeenCalledTimes(1)
      expect(m.State.pendingFreshThread).toBe(false)
      localStorage.removeItem('luna_pool_engine')
    })

    it('Scenario: the PoolEngine path shares the one-create-at-a-time intent guard and adopts its ack', () => {
      loadVendorInto(window, 'pool-engine.js')
      localStorage.setItem('luna_pool_engine', '1')
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      const m = M()
      m.PoolEngine._isConnected = true
      const send = vi.spyOn(m.PoolEngine, 'send').mockImplementation(() => {})

      document.getElementById('thread-drawer-new')!.click()
      document.getElementById('thread-drawer-new')!.click()
      expect(send.mock.calls.filter(([frame]) => frame.type === 'new-thread')).toHaveLength(1)

      m.handleFrame({ type: 'thread-created', thread: { id: 'pool-fresh' } })
      expect(m.State.activeThreadId).toBe('pool-fresh')
      expect(send).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'pool-fresh' })
      expect(m.State.subscribeTimeout).not.toBeNull()
      localStorage.removeItem('luna_pool_engine')
    })

    it('Scenario: offline "+ New" then reconnect mints a fresh thread instead of restoring the persisted thread', async () => {
      const m = M()
      const invoke = vi.fn((cmd: string) => Promise.resolve(cmd === 'get_last_thread_id' ? 'persisted-thread' : null))
      ;(window as any).__TAURI__.core = { invoke }
      setWs(m, null)
      m.State.activeThreadId = 'current-thread'
      const sendSpy = spyOnSend(m).mockImplementation(() => {})

      document.getElementById('thread-drawer-new')!.click()

      expect(sendSpy).not.toHaveBeenCalled()
      expect(m.State.activeThreadId).toBeNull()
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })

      await m.WebSocketEngine.syncThread()

      expect(sendSpy).toHaveBeenCalledWith({ type: 'new-thread' })
      expect(sendSpy).not.toHaveBeenCalledWith({ type: 'subscribe', threadId: 'persisted-thread' })
      expect(sendSpy).not.toHaveBeenCalledWith({ type: 'list-threads' })
      expect(invoke).not.toHaveBeenCalledWith('get_last_thread_id')
      expect(m.State.pendingFreshThread).toBe(false)
    })

    it('Scenario: in a pinned window the "+ New" click is a no-op (does not mint a thread)', () => {
      const m = M()
      m.State.pinnedThread = 't-pinned'
      const newConv = vi.spyOn(m.ChatEngine, 'newConversation').mockImplementation(() => {})
      document.getElementById('thread-drawer-new')!.click()
      expect(newConv).not.toHaveBeenCalled()
    })

    it('Scenario: the removed title-bar + button is gone from the markup', () => {
      // Regression guard: new-thread has ONE affordance now (the drawer's
      // "+ New"); the duplicate title-bar + must not come back.
      expect(document.getElementById('new-thread-btn')).toBeNull()
      expect(htmlContent).not.toContain('newthread-btn')
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: Thread drawer (left slide-out thread switcher)
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: Thread drawer', () => {
    // Most drawer scenarios exercise list mechanics. With a fixed Main chat in
    // play one thread would leave the list for the card, so those scenarios
    // opt out; the Main chat scenarios below run the real resolution.
    const noMainChat = () =>
      vi.spyOn((window as any).__MoonInternals.ThreadDrawerEngine, '_mainThreadId').mockReturnValue(null)
    const M = () => (window as any).__MoonInternals
    const sampleThreads = [
      { id: 'a', title: 'Alpha', lastMessagePreview: 'first',  lastMessageAt: 3000 },
      { id: 'b', title: 'Beta',  lastMessagePreview: 'second', lastMessageAt: 2000 },
      { id: 'c', title: 'Gamma', lastMessagePreview: 'third',  lastMessageAt: 1000 },
    ]
    // Route a thread-list frame through the REAL handler → drawer applyList.
    const seed = () => M().handleFrame({ type: 'thread-list', threads: sampleThreads })
    // Cross-Ctor pointer factory (jsdom may lack PointerEvent → MouseEvent has
    // every prop the gesture reads except pointerId, which the code guards).
    const pointer = (type: string, props: any) => {
      const Ctor = (window as any).PointerEvent || (window as any).MouseEvent
      return new Ctor(type, { bubbles: true, ...props })
    }

    it('Scenario: opening the sidebar gives it a width + aria-hidden and requests the thread list', () => {
      const m = M()
      setWs(m, { readyState: 1, send: () => {} }) // WebSocket.OPEN
      const send = spyOnSend(m)
      const drawer = document.getElementById('thread-drawer')!
      expect(m.State.sidebarWidth).toBe(0)
      m.ThreadDrawerEngine.openPanel()
      expect(m.State.threadDrawerOpen).toBe(true)
      expect(m.State.sidebarWidth).toBeGreaterThan(0)
      expect(drawer.getAttribute('aria-hidden')).toBe('false')
      expect(send).toHaveBeenCalledWith({ type: 'list-threads' })
    })

    it('Scenario: requestList is a true no-op when the drawer is closed (State.threadDrawerOpen false)', () => {
      const m = M()
      setWs(m, { readyState: 1, send: () => {} })
      m.State.threadDrawerOpen = false
      const send = spyOnSend(m)

      m.ThreadDrawerEngine.requestList()

      expect(send).not.toHaveBeenCalled()
    })

    it('Scenario: under the PoolEngine dark flag requestList still sends list-threads when drawer is open', () => {
      // The pool path never assigns State.ws, so a raw readyState gate would
      // silently skip the list request and the sidebar would render empty.
      loadVendorInto(window, 'pool-engine.js')
      localStorage.setItem('luna_pool_engine', '1')
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      const m = M()
      expect(m.USE_POOL_ENGINE).toBe(true)
      setWs(m, null)
      m.PoolEngine._isConnected = true
      m.State.threadDrawerOpen = true
      const send = vi.spyOn(m.PoolEngine, 'send').mockImplementation(() => {})

      m.ThreadDrawerEngine.requestList()

      expect(send).toHaveBeenCalledWith({ type: 'list-threads' })
      localStorage.removeItem('luna_pool_engine')
    })

    it('Scenario: under the PoolEngine dark flag a fast-path resubscribe refreshes an already-open thread drawer (State.threadDrawerOpen true)', async () => {
      loadVendorInto(window, 'pool-engine.js')
      localStorage.setItem('luna_pool_engine', '1')
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      const m = M()
      expect(m.USE_POOL_ENGINE).toBe(true)
      setWs(m, null)
      m.PoolEngine._isConnected = true
      m.State.activeThreadId = 'live-thread'
      m.State.skipLastThreadFile = false
      m.State.threadDrawerOpen = true
      const sendSpy = vi.spyOn(m.PoolEngine, 'send').mockImplementation(() => {})

      await m.PoolEngine.syncThread()

      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'live-thread' })
      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })
      localStorage.removeItem('luna_pool_engine')
    })

    it('Scenario: under the PoolEngine dark flag a fast-path resubscribe leaves a CLOSED drawer alone (State.threadDrawerOpen false)', async () => {
      loadVendorInto(window, 'pool-engine.js')
      localStorage.setItem('luna_pool_engine', '1')
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      const m = M()
      expect(m.USE_POOL_ENGINE).toBe(true)
      setWs(m, null)
      m.PoolEngine._isConnected = true
      m.State.activeThreadId = 'live-thread'
      m.State.skipLastThreadFile = false
      m.State.threadDrawerOpen = false
      const sendSpy = vi.spyOn(m.PoolEngine, 'send').mockImplementation(() => {})

      await m.PoolEngine.syncThread()

      expect(sendSpy).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'live-thread' })
      expect(sendSpy).not.toHaveBeenCalledWith({ type: 'list-threads' })
      localStorage.removeItem('luna_pool_engine')
    })

    it('Scenario: under the PoolEngine dark flag fallback listing sends list-threads when drawer is closed (State.threadDrawerOpen false)', async () => {
      loadVendorInto(window, 'pool-engine.js')
      localStorage.setItem('luna_pool_engine', '1')
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      const m = M()
      expect(m.USE_POOL_ENGINE).toBe(true)
      setWs(m, null)
      m.PoolEngine._isConnected = true
      m.State.activeThreadId = null
      m.State.skipLastThreadFile = true
      m.State.threadDrawerOpen = false
      const sendSpy = vi.spyOn(m.PoolEngine, 'send').mockImplementation(() => {})

      await m.PoolEngine.syncThread()

      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })
      expect(m.State.threadListAutoSelectPending).toBe(true)
      localStorage.removeItem('luna_pool_engine')
    })

    it('Scenario: under the PoolEngine dark flag fallback listing sends list-threads when drawer is open (State.threadDrawerOpen true)', async () => {
      loadVendorInto(window, 'pool-engine.js')
      localStorage.setItem('luna_pool_engine', '1')
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      const m = M()
      expect(m.USE_POOL_ENGINE).toBe(true)
      setWs(m, null)
      m.PoolEngine._isConnected = true
      m.State.activeThreadId = null
      m.State.skipLastThreadFile = true
      m.State.threadDrawerOpen = true
      const sendSpy = vi.spyOn(m.PoolEngine, 'send').mockImplementation(() => {})

      await m.PoolEngine.syncThread()

      expect(sendSpy).toHaveBeenCalledWith({ type: 'list-threads' })
      expect(m.State.threadListAutoSelectPending).toBe(true)
      localStorage.removeItem('luna_pool_engine')
    })

    it('Scenario: setSidebarWidth clamps to resting values and snaps small drags collapsed', () => {
      const m = M()
      const eng = m.ThreadDrawerEngine
      eng.setSidebarWidth(240)
      expect(m.State.sidebarWidth).toBe(240)
      eng.setSidebarWidth(50)           // below COLLAPSE_AT -> collapse
      expect(m.State.sidebarWidth).toBe(0)
      eng.setSidebarWidth(140)          // between collapse and MIN_W -> snaps up to MIN_W
      expect(m.State.sidebarWidth).toBe(eng.MIN_W)
      eng.togglePanel()                 // open -> collapse
      expect(m.State.sidebarWidth).toBe(0)
      eng.togglePanel()                 // collapse -> reopen at last width
      expect(m.State.sidebarWidth).toBeGreaterThan(0)
    })

    it('Scenario: _maxWidth caps by the chat panel width (not the whole window)', () => {
      const m = M()
      const panel = document.getElementById('chat-panel')!
      // Panel is only 400px wide even though the window is far larger.
      vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ width: 400, left: 0 } as DOMRect)
      // 400 * 0.7 = 280; a 600px request must clamp to that, not window.innerWidth.
      m.ThreadDrawerEngine.setSidebarWidth(600)
      expect(m.State.sidebarWidth).toBe(280)
    })

    it('Scenario: shrinking the window re-clamps an over-wide open sidebar (resize listener)', () => {
      installSyncRequestAnimationFrame()
      const m = M()
      const panel = document.getElementById('chat-panel')!
      const rect = vi.spyOn(panel, 'getBoundingClientRect')
      rect.mockReturnValue({ width: 1000, left: 0 } as DOMRect) // roomy: 700 cap
      m.ThreadDrawerEngine.setSidebarWidth(600)
      expect(m.State.sidebarWidth).toBe(600)
      // Window shrinks: panel is now 400px wide → cap drops to 280.
      rect.mockReturnValue({ width: 400, left: 0 } as DOMRect)
      window.dispatchEvent(new Event('resize'))
      expect(m.State.sidebarWidth).toBe(280)
      // aria-valuenow/max on the divider track the clamped state for AT users.
      const divider = document.getElementById('thread-divider')!
      expect(divider.getAttribute('aria-valuenow')).toBe('280')
      expect(divider.getAttribute('aria-valuemax')).toBe('280')
    })

    it('Scenario: a collapsed sidebar is left untouched by a window resize', () => {
      installSyncRequestAnimationFrame()
      const m = M()
      expect(m.State.sidebarWidth).toBe(0)
      window.dispatchEvent(new Event('resize'))
      expect(m.State.sidebarWidth).toBe(0)
    })

    it('Scenario: the divider is keyboard-operable (arrows resize, Home/End, Enter toggles)', () => {
      const m = M()
      const divider = document.getElementById('thread-divider')!
      const key = (k: string) => divider.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))
      expect(divider.getAttribute('tabindex')).toBe('0')
      // From collapsed, ArrowRight opens toward MIN_W.
      key('ArrowRight')
      expect(m.State.sidebarWidth).toBe(m.ThreadDrawerEngine.MIN_W)
      // End opens to the max.
      key('End')
      expect(m.State.sidebarWidth).toBe(m.ThreadDrawerEngine._maxWidth())
      // Home collapses.
      key('Home')
      expect(m.State.sidebarWidth).toBe(0)
      // Enter toggles open, again to collapse.
      key('Enter')
      expect(m.State.sidebarWidth).toBeGreaterThan(0)
      key('Enter')
      expect(m.State.sidebarWidth).toBe(0)
    })

    it('Scenario: pressing on the divider focuses it so click-then-keyboard resize works', () => {
      M()
      const divider = document.getElementById('thread-divider')!
      // A mouse user presses the divider (which preventDefaults to avoid text
      // selection); focus must still land so a following Arrow/Home/End resizes.
      divider.dispatchEvent(pointer('pointerdown', { button: 0, pointerId: 1, clientX: 5, clientY: 100 }))
      expect(document.activeElement).toBe(divider)
    })

    it('Scenario: a sub-threshold drag never pollutes lastOpenWidth (reopen stays usable)', () => {
      const m = M()
      const eng = m.ThreadDrawerEngine
      eng.setSidebarWidth(300)               // a real resting open width is remembered
      expect(m.State.lastOpenWidth).toBe(300)
      // Live drag down to a sub-COLLAPSE_AT width, then pointerup snaps it collapsed.
      eng._applyWidth(80)                    // raw drag frame below COLLAPSE_AT
      eng.setSidebarWidth(m.State.sidebarWidth)
      expect(m.State.sidebarWidth).toBe(0)
      expect(m.State.lastOpenWidth).toBe(300) // NOT overwritten by the 80px drag frame
      eng.openPanel()                        // the toggle / grabber must reopen to a real width
      expect(m.State.sidebarWidth).toBe(300)
    })

    it('Scenario: initSidebar clamps an oversized persisted width to the panel cap at boot', () => {
      const m = M()
      const panel = document.getElementById('chat-panel')!
      vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ width: 400, left: 0 } as DOMRect)
      localStorage.setItem('luna.sidebar.w', '900') // preferred width saved when the window was large
      localStorage.setItem('luna.sidebar.open', '1')
      m.ThreadDrawerEngine.initSidebar()
      expect(m.State.sidebarWidth).toBe(280)        // DISPLAY clamped: 400 * 0.7, never the raw 900
      expect(m.State.lastOpenWidth).toBe(900)       // PREFERRED width kept un-clamped for a later grow
      // A persisted collapsed flag still boots collapsed (default behavior preserved).
      localStorage.setItem('luna.sidebar.open', '0')
      m.ThreadDrawerEngine.initSidebar()
      expect(m.State.sidebarWidth).toBe(0)
    })

    it('Scenario: a transient window shrink+grow restores the preferred width (not the clamped one)', () => {
      // Deferred rAF so the resize handler's throttle guard clears between events
      // (mirrors real async rAF; a synchronous mock would stick the guard truthy).
      let rafCbs: FrameRequestCallback[] = []
      ;(window as any).requestAnimationFrame = (cb: FrameRequestCallback) => { rafCbs.push(cb); return rafCbs.length }
      const flushRAF = () => { const cbs = rafCbs; rafCbs = []; cbs.forEach((cb) => cb(0)) }
      const m = M()
      const panel = document.getElementById('chat-panel')!
      const rect = vi.spyOn(panel, 'getBoundingClientRect')
      rect.mockReturnValue({ width: 1000, left: 0 } as DOMRect) // roomy: 700 cap
      m.ThreadDrawerEngine.setSidebarWidth(600)
      expect(m.State.sidebarWidth).toBe(600)
      expect(m.State.lastOpenWidth).toBe(600)
      // Shrink: DISPLAY clamps to the 280 cap, but the preferred 600 is preserved
      // and NOT persisted over — luna.sidebar.w still records the user's choice.
      rect.mockReturnValue({ width: 400, left: 0 } as DOMRect)
      window.dispatchEvent(new Event('resize')); flushRAF()
      expect(m.State.sidebarWidth).toBe(280)
      expect(m.State.lastOpenWidth).toBe(600)
      expect(localStorage.getItem('luna.sidebar.w')).toBe('600')
      // Grow back: the sidebar restores toward the user's preferred 600.
      rect.mockReturnValue({ width: 1000, left: 0 } as DOMRect)
      window.dispatchEvent(new Event('resize')); flushRAF()
      expect(m.State.sidebarWidth).toBe(600)
    })

    it('Scenario: the open/collapsed flag and preferred width persist across boot', () => {
      const m = M()
      m.ThreadDrawerEngine.setSidebarWidth(320)     // explicit open gesture
      expect(localStorage.getItem('luna.sidebar.w')).toBe('320')
      expect(localStorage.getItem('luna.sidebar.open')).toBe('1')
      m.ThreadDrawerEngine.closePanel()             // collapse flips the flag, keeps the preferred width
      expect(localStorage.getItem('luna.sidebar.w')).toBe('320')
      expect(localStorage.getItem('luna.sidebar.open')).toBe('0')
      // Re-boot collapsed: the preferred width is remembered but stays closed.
      m.ThreadDrawerEngine.initSidebar()
      expect(m.State.sidebarWidth).toBe(0)
      expect(m.State.lastOpenWidth).toBe(320)
      // Re-open honours the persisted preferred width.
      m.ThreadDrawerEngine.openPanel()
      expect(m.State.sidebarWidth).toBe(320)
    })

    it('Scenario: a collapsed resize refreshes the divider aria-valuemax for AT', () => {
      installSyncRequestAnimationFrame()
      const m = M()
      const panel = document.getElementById('chat-panel')!
      const rect = vi.spyOn(panel, 'getBoundingClientRect')
      rect.mockReturnValue({ width: 400, left: 0 } as DOMRect)
      expect(m.State.sidebarWidth).toBe(0)          // collapsed
      window.dispatchEvent(new Event('resize'))
      const divider = document.getElementById('thread-divider')!
      expect(m.State.sidebarWidth).toBe(0)          // still collapsed, untouched
      expect(divider.getAttribute('aria-valuemax')).toBe('280') // but max is fresh
    })

    it('Scenario: a thread-list frame renders one row per thread, sorted newest-first', () => {
      noMainChat() // list mechanics under test, not the Main chat card
      M().State.activeThreadId = 'keep' // handler early-returns (no auto-subscribe)
      seed()
      const rows = [...document.querySelectorAll('#thread-drawer-list .thread-row')]
      expect(rows.length).toBe(3)
      expect(rows.map((r) => r.querySelector('.thread-row-title')!.textContent)).toEqual(['Alpha', 'Beta', 'Gamma'])
      expect((document.getElementById('thread-drawer-empty') as HTMLElement).style.display).toBe('none')
    })

    it('Scenario: search filters rows by title/preview', () => {
      M().State.activeThreadId = 'keep'
      seed()
      M().ThreadDrawerEngine.setSearch('bet')
      const rows = [...document.querySelectorAll('#thread-drawer-list .thread-row')]
      expect(rows.length).toBe(1)
      expect(rows[0].querySelector('.thread-row-title')!.textContent).toBe('Beta')
    })

    it('Scenario: on first run the open chat becomes the Main chat card', () => {
      const m = M()
      m.State.activeThreadId = 'b'
      seed()
      expect(document.querySelector('#thread-drawer-list .thread-row[data-thread-id="b"]')).toBeNull()
      const card = document.getElementById('main-chat-card') as HTMLElement
      expect(card.hidden).toBe(false)
      expect(document.getElementById('main-chat-title')!.textContent).toBe('Beta')
      expect(card.getAttribute('aria-label')).toBe('Main chat: Beta')
      expect(card.classList.contains('active')).toBe(true)
      expect(localStorage.getItem('luna.mainThreadId')).toBe('b')
    })

    it('Scenario: opening another chat does NOT move the Main chat card', () => {
      const m = M()
      localStorage.setItem('luna.mainThreadId', 'b')
      m.State.activeThreadId = 'a'
      seed()
      const card = document.getElementById('main-chat-card') as HTMLElement
      // The Main chat stays Beta even though Alpha is open.
      expect(document.getElementById('main-chat-title')!.textContent).toBe('Beta')
      expect(card.classList.contains('active')).toBe(false)
      // The open chat stays in the Chats list, highlighted; Main is not listed.
      const rowA = document.querySelector('#thread-drawer-list .thread-row[data-thread-id="a"]')!
      expect(rowA.classList.contains('active')).toBe(true)
      expect(document.querySelector('#thread-drawer-list .thread-row[data-thread-id="b"]')).toBeNull()
      expect(localStorage.getItem('luna.mainThreadId')).toBe('b')
    })

    it('Scenario: when the Main chat is archived a replacement is adopted', () => {
      const m = M()
      localStorage.setItem('luna.mainThreadId', 'gone')
      m.State.activeThreadId = 'c'
      seed()
      expect(document.getElementById('main-chat-title')!.textContent).toBe('Gamma')
      expect(localStorage.getItem('luna.mainThreadId')).toBe('c')
    })

    // Live subagents nest under their thread's row instead of the server
    // popping a separate Agents window (Mr. Cobb, 2026-08-26). The unit pins
    // live in test/thread-agent-rows.test.ts; these two drive the REAL frame
    // handler, so the whole path — subagent-tree frame → State →
    // ThreadDrawerEngine.render → DOM — is covered, not just its two ends.
    const subagent = (over: any = {}) => ({
      id: 'n1', parentId: null, name: 'researcher', description: 'look it up',
      status: 'running', tool: 'Grep', toolCount: 2, ...over,
    })

    it('Scenario: a subagent-tree frame nests the running agents under that thread only', () => {
      noMainChat() // list mechanics under test, not the Main chat card
      const m = M()
      m.State.activeThreadId = 'keep'
      m.State.threadDrawerOpen = true // the repaint is gated on a VISIBLE drawer
      seed()
      m.handleFrame({ type: 'subagent-tree', threadId: 'b', agents: [subagent()] })
      const nested = [...document.querySelectorAll('#thread-drawer-list .thread-agent-row')]
      expect(nested.length).toBe(1)
      expect(nested[0].querySelector('.thread-agent-name')!.textContent).toBe('researcher')
      // Directly after ITS OWN thread's row, not floating elsewhere in the list.
      expect(nested[0].previousElementSibling!.getAttribute('data-thread-id')).toBe('b')
      // And the .thread-row list redock indexes positionally is untouched.
      expect(document.querySelectorAll('#thread-drawer-list .thread-row').length).toBe(3)
    })

    it('Scenario: the end-of-turn all-done tree clears the nested rows', () => {
      const m = M()
      m.State.activeThreadId = 'keep'
      m.State.threadDrawerOpen = true
      seed()
      m.handleFrame({ type: 'subagent-tree', threadId: 'b', agents: [subagent()] })
      expect(document.querySelectorAll('.thread-agent-row').length).toBe(1)
      // The bridge's LAST broadcast of a turn: every node done. Nothing
      // follows it, so this frame is the only chance to clear the rows.
      m.handleFrame({
        type: 'subagent-tree', threadId: 'b', agents: [subagent({ status: 'done' })],
      })
      expect(document.querySelectorAll('.thread-agent-row').length).toBe(0)
    })

    it('Scenario: agents delegated from the Main chat nest under the Main chat card', () => {
      // The Main chat is filtered out of the strip, so before this its
      // agents rendered nowhere at all.
      const m = M()
      localStorage.setItem('luna.mainThreadId', 'b')
      m.State.activeThreadId = 'a'
      m.State.threadDrawerOpen = true
      seed()
      const host = document.getElementById('main-chat-agents') as HTMLElement
      expect(host.hidden).toBe(true)
      m.handleFrame({ type: 'subagent-tree', threadId: 'b', agents: [subagent()] })
      expect(host.hidden).toBe(false)
      expect(host.querySelectorAll('.thread-agent-row').length).toBe(1)
      expect(document.querySelectorAll('#thread-drawer-list .thread-agent-row').length).toBe(0)
      m.handleFrame({
        type: 'subagent-tree', threadId: 'b', agents: [subagent({ status: 'done' })],
      })
      expect(host.querySelectorAll('.thread-agent-row').length).toBe(0)
      expect(host.hidden).toBe(true)
    })

    it('Scenario: a thread-snapshot asks for THAT thread\'s live subagent tree', () => {
      // codex review of #613: this request used to ride `hello`, where
      // activeThreadId is still null on a cold boot (syncThread assigns it
      // later) — so it asked for nothing in exactly the mid-turn reload case
      // it existed to cover. A snapshot means "attached to this thread",
      // which is true on cold boot, reconnect AND thread switch.
      const m = M()
      const sendSpy = spyOnSend(m).mockImplementation(() => {})
      m.handleFrame({ type: 'thread-snapshot', threadId: 'b', messages: [], throughSeq: 0 })
      expect(sendSpy.mock.calls.map((c: any[]) => c[0])).toContainEqual({
        type: 'subagent-tree-request', threadId: 'b',
      })
    })

    it('Scenario: a finished tree is EVICTED from state, not retained forever', () => {
      // Every connection receives every thread's broadcast, so keeping the
      // terminal tree would grow this map by one dead entry per thread the
      // window ever observes (codex review of #613).
      const m = M()
      m.handleFrame({
        type: 'subagent-tree', threadId: 'b',
        agents: [{ id: 'n1', parentId: null, name: 'r', description: '', status: 'running', tool: null, toolCount: 0 }],
      })
      expect(m.State.subagentsByThread['b']).toBeTruthy()
      m.handleFrame({
        type: 'subagent-tree', threadId: 'b',
        agents: [{ id: 'n1', parentId: null, name: 'r', description: '', status: 'done', tool: null, toolCount: 0 }],
      })
      expect(m.State.subagentsByThread['b']).toBeUndefined()
    })

    it('Scenario: a reconnect drops stale trees so no phantom agents survive it', () => {
      // codex review of #613, round 2: a background thread mid-delegation at
      // disconnect gets no terminal frame from the old server, so without
      // this its agents would read as "running" forever.
      const m = M()
      m.State.threadDrawerOpen = true
      m.handleFrame({
        type: 'subagent-tree', threadId: 'b',
        agents: [{ id: 'n1', parentId: null, name: 'r', description: '', status: 'running', tool: null, toolCount: 0 }],
      })
      expect(m.State.subagentsByThread['b']).toBeTruthy()
      m.handleFrame({ type: 'hello', protocolVersion: 1, kinds: [] })
      expect(m.State.subagentsByThread['b']).toBeUndefined()
    })

    it('Scenario: a collapsed drawer is NOT rebuilt on every subagent frame', () => {
      // These arrive per tool call, per subagent, for threads this window is
      // not even looking at. Rebuilding a hidden 500-row list each time is
      // pure churn (codex review of #613, round 2).
      const m = M()
      m.State.threadDrawerOpen = false
      const renderSpy = vi.spyOn(m.ThreadDrawerEngine, 'render')
      m.handleFrame({
        type: 'subagent-tree', threadId: 'b',
        agents: [{ id: 'n1', parentId: null, name: 'r', description: '', status: 'running', tool: null, toolCount: 0 }],
      })
      expect(renderSpy).not.toHaveBeenCalled()
      // State is still updated, so opening the drawer paints the live team.
      expect(m.State.subagentsByThread['b']).toBeTruthy()
      renderSpy.mockRestore()
    })

    it('Scenario: clicking a row subscribes to that thread and KEEPS the sidebar open (split-pane)', () => {
      const m = M()
      setWs(m, { readyState: 1, send: () => {} })
      m.State.activeThreadId = 'other'
      m.ThreadDrawerEngine.openPanel()
      const send = spyOnSend(m)
      m.ThreadDrawerEngine.onRowClick('b')
      expect(send).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'b' })
      expect(m.State.threadDrawerOpen).toBe(true)          // stays open, unlike the old overlay drawer
      expect(m.State.sidebarWidth).toBeGreaterThan(0)
    })

    it('Scenario: clicking a row arms the subscribe watchdog so a lost snapshot self-heals', () => {
      const m = M()
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })
      m.State.activeThreadId = 'other'
      spyOnSend(m).mockImplementation(() => {})
      const watchdog = spyOnEngine(m, 'startSubscribeTimeout')

      m.ThreadDrawerEngine.onRowClick('b')

      expect(watchdog).toHaveBeenCalledTimes(1)
      expect(m.State.subscribeTimeout).not.toBeNull()
    })

    it('Scenario: clicking a row cancels a deferred "+ New" so reconnect resubscribes instead of minting', async () => {
      const m = M()
      // Offline "+ New" defers the mint…
      setWs(m, null)
      m.State.pendingFreshThread = true
      // …then the user picks an existing thread before reconnecting.
      m.ThreadDrawerEngine.onRowClick('b')
      expect(m.State.pendingFreshThread).toBe(false)
      expect(m.State.activeThreadId).toBe('b')
      // Reconnect honors the newer intent: fast-path resubscribe, no mint.
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })
      const send = spyOnSend(m).mockImplementation(() => {})
      const mint = spyOnEngine(m, 'sendNewThread')
      await m.WebSocketEngine.syncThread()
      expect(mint).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'b' })
    })

    it('Scenario: clicking the already-active thread does not re-subscribe and keeps the sidebar open', () => {
      const m = M()
      setWs(m, { readyState: 1, send: () => {} })
      m.State.activeThreadId = 'b'
      m.ThreadDrawerEngine.openPanel()
      const send = spyOnSend(m)
      m.ThreadDrawerEngine.onRowClick('b')
      expect(send).not.toHaveBeenCalledWith({ type: 'subscribe', threadId: 'b' })
      expect(m.State.threadDrawerOpen).toBe(true)
    })

    it('Scenario: A→B→A paints from ThreadCache instantly and still re-subscribes for a fresh snapshot', () => {
      // Regression: server used to no-op re-subscribe, and the client wiped
      // ChatState with no cache — switch-back left an empty transcript.
      const m = M()
      setWs(m, { readyState: WebSocket.OPEN, send: vi.fn() })
      m.State.activeThreadId = 'a'
      m.ThreadCache.put('a', [
        { role: 'user', text: 'hello from A', ts: 1 },
        { role: 'assistant', text: 'reply A', ts: 2 },
      ], 2)
      m.ThreadCache.put('b', [
        { role: 'user', text: 'hello from B', ts: 3 },
      ], 1)
      const send = spyOnSend(m).mockImplementation(() => {})

      m.ThreadDrawerEngine.onRowClick('b')
      expect(m.State.activeThreadId).toBe('b')
      expect(m.ChatState.turns.some((t: { role: string; segments?: { raw?: string }[] }) =>
        t.role === 'user' && t.segments?.some((s) => s.raw === 'hello from B'),
      )).toBe(true)
      expect(send).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'b' })

      m.ThreadDrawerEngine.onRowClick('a')
      expect(m.State.activeThreadId).toBe('a')
      expect(m.ChatState.turns.some((t: { role: string; segments?: { raw?: string }[] }) =>
        t.role === 'user' && t.segments?.some((s) => s.raw === 'hello from A'),
      )).toBe(true)
      expect(send).toHaveBeenCalledWith({ type: 'subscribe', threadId: 'a' })
    })

    it('Scenario: thread-snapshot fills ThreadCache even when it is not the active thread', () => {
      const m = M()
      m.State.activeThreadId = 'active'
      m.handleFrame({
        type: 'thread-snapshot',
        threadId: 'background',
        throughSeq: 4,
        messages: [{ role: 'user', text: 'bg', ts: 9 }],
      })
      const entry = m.ThreadCache.get('background')
      expect(entry).toBeTruthy()
      expect(entry.messages[0].text).toBe('bg')
      // Active transcript must NOT have been overwritten by a background snapshot.
      expect(m.State.activeThreadId).toBe('active')
    })

    it('Scenario: background assistant-delta marks the thread busy; turn-complete clears it', () => {
      const m = M()
      m.State.activeThreadId = 'viewing'
      m.State.threads = [
        { id: 'viewing', title: 'V', lastMessagePreview: '', lastActiveAt: Date.now() },
        { id: 'bg', title: 'BG', lastMessagePreview: '', lastActiveAt: Date.now() },
      ]
      m.ThreadDrawerEngine.openPanel()
      m.handleFrame({
        type: 'assistant-delta',
        threadId: 'bg',
        turnId: 't1',
        text: 'still working…',
      })
      expect(m.ThreadCache.isBusy('bg')).toBe(true)
      const row = document.querySelector('.thread-row[data-thread-id="bg"]')
      expect(row?.classList.contains('busy')).toBe(true)

      m.handleFrame({ type: 'turn-complete', threadId: 'bg' })
      expect(m.ThreadCache.isBusy('bg')).toBe(false)
    })

    // These three EXTEND (plan Step 3), not invert: window.ViewMode is not
    // verbose in any of them (a fresh boot's default), so params carries no
    // 'viewMode' key at all - openInNewWindow only ever ADDS the key, never
    // adds it as false/undefined. Together with Scenario 6 below (a verbose
    // source window), these three now also pin the omitted-when-disabled
    // shape: a regression that always stamped viewMode would fail these.
    it('Scenario: openInNewWindow invokes open_widget with the thread param', async () => {
      const m = M()
      m.State.winLabel = null // no owner stamp in this baseline case
      const invoke = vi.fn().mockResolvedValue('panel-chat-abc')
      ;(window as unknown as { __TAURI__: { core: { invoke: typeof invoke } } }).__TAURI__ = {
        core: { invoke },
      }
      await m.ThreadDrawerEngine.openInNewWindow('thr-42')
      expect(invoke).toHaveBeenCalledWith('open_widget', {
        kind: 'chat',
        params: { thread: 'thr-42' },
      })
    })

    it('Scenario: openInNewWindow stamps redockTo + optional drop coords (#380)', async () => {
      const m = M()
      m.State.winLabel = 'panel-chat'
      const invoke = vi.fn().mockResolvedValue('panel-chat-xyz')
      ;(window as unknown as { __TAURI__: { core: { invoke: typeof invoke } } }).__TAURI__ = {
        core: { invoke },
      }
      await m.ThreadDrawerEngine.openInNewWindow('thr-99', 120.4, 340.6)
      expect(invoke).toHaveBeenCalledWith('open_widget', {
        kind: 'chat',
        params: { thread: 'thr-99', redockTo: 'panel-chat' },
        x: 120,
        y: 341,
      })
    })

    it('Scenario: openInNewWindow can suppress focus for mid-drag follow', async () => {
      const m = M()
      m.State.winLabel = 'panel-chat'
      const invoke = vi.fn().mockResolvedValue('panel-chat-xyz')
      ;(window as unknown as { __TAURI__: { core: { invoke: typeof invoke } } }).__TAURI__ = {
        core: { invoke },
      }
      await m.ThreadDrawerEngine.openInNewWindow('thr-99', 10, 20, { focus: false })
      expect(invoke).toHaveBeenCalledWith('open_widget', {
        kind: 'chat',
        params: { thread: 'thr-99', redockTo: 'panel-chat' },
        x: 10,
        y: 20,
        focus: false,
      })
    })

    it('Scenario: sidebar rows use pointer pull-out (not HTML5 drag) (#380)', () => {
      noMainChat() // list mechanics under test, not the Main chat card
      const m = M()
      m.State.threads = [
        { id: 'a', title: 'Alpha', lastMessagePreview: 'hello', lastActiveAt: Date.now() },
      ]
      m.ThreadDrawerEngine.openPanel()
      m.ThreadDrawerEngine.render()
      const row = document.querySelector('.thread-row[data-thread-id="a"]') as HTMLElement | null
      expect(row).toBeTruthy()
      // Global * { -webkit-user-drag: none } kills HTML5 DnD in WKWebView;
      // pull-out is pointer-capture based with a card ghost + ThreadDragSession.
      expect(row?.draggable).toBe(false)
      // These read src/chat/threadDrawer.ts, not chat.html: stack23 S19j
      // moved ThreadDrawerEngine out. Same assertions, correct file - the
      // sibling ThreadDragSession test below already did this after S17f.
      const drawerSrc = fs.readFileSync(
        path.resolve(__dirname, '../frontend-react/src/chat/threadDrawer.ts'),
        'utf8',
      )
      expect(drawerSrc).toMatch(/thread-drag-ghost/)
      expect(drawerSrc).toMatch(/threadDragActive/)
      expect(drawerSrc).toMatch(/setPointerCapture/)
      expect(drawerSrc).toMatch(/LunaThreadDrag/)
      expect(drawerSrc).toMatch(/_seedFloaterCache/)
      expect((window as any).LunaThreadDrag?.createSession).toBeTypeOf('function')
      const ghost = m.ThreadDrawerEngine._makeGhost({
        id: 'a',
        title: 'Alpha',
        lastMessagePreview: 'hello',
      })
      expect(ghost.className).toBe('thread-drag-ghost')
      expect(ghost.querySelector('.thread-drag-ghost-title')?.textContent).toBe('Alpha')
      expect(ghost.querySelector('.thread-drag-ghost-preview')?.textContent).toBe('hello')
      ghost.remove()
    })

    it('Scenario: Attached path seeds cache via shared localStorage (Phase C)', () => {
      const m = M()
      // Must use localStorage - sessionStorage is isolated per Tauri webview.
      m.ThreadCache.put('thr-seed', [{ role: 'user', text: 'hi' }], 3)
      m.ThreadDrawerEngine._seedFloaterCache('thr-seed')
      const raw = localStorage.getItem('luna.threadSeed.thr-seed')
      expect(raw).toBeTruthy()
      const seed = JSON.parse(raw!)
      expect(seed.messages).toEqual([{ role: 'user', text: 'hi' }])
      expect(seed.throughSeq).toBe(3)
      // Floater boot path consumes via LunaThreadDrag.consumeThreadSeed(localStorage)
      const consumed = (window as any).LunaThreadDrag.consumeThreadSeed(localStorage, 'thr-seed')
      expect(consumed).toEqual({ messages: [{ role: 'user', text: 'hi' }], throughSeq: 3 })
      expect(localStorage.getItem('luna.threadSeed.thr-seed')).toBeNull()
    })

    it('Scenario: Phase C seed is invisible across isolated Storage (why not sessionStorage)', () => {
      // Two Storage contexts (owner webview vs floater webview):
      // sessionStorage-like isolation means write on A is invisible on B.
      const LTD = (window as any).LunaThreadDrag
      const makeStore = () => {
        const map = new Map<string, string>()
        return {
          getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
          setItem: (k: string, v: string) => { map.set(k, v) },
          removeItem: (k: string) => { map.delete(k) },
        }
      }
      const ownerSession = makeStore() // isolated (sessionStorage analog)
      const floaterSession = makeStore()
      const sharedLocal = makeStore() // shared (localStorage analog)

      expect(LTD.writeThreadSeed(ownerSession, 't-iso', {
        messages: [{ role: 'user', text: 'x' }],
        throughSeq: 1,
      }, 1000)).toBe(true)
      // Isolated consume fails - this is the multi-window failure mode for sessionStorage
      expect(LTD.consumeThreadSeed(floaterSession, 't-iso', 1001)).toBeNull()
      // Shared store succeeds (owner write, floater consume)
      expect(LTD.writeThreadSeed(sharedLocal, 't-shared', {
        messages: [{ role: 'assistant', text: 'y' }],
        throughSeq: 2,
      }, 2000)).toBe(true)
      const seed = LTD.consumeThreadSeed(sharedLocal, 't-shared', 2001)
      expect(seed).toEqual({ messages: [{ role: 'assistant', text: 'y' }], throughSeq: 2 })
      // Floater boot paints from consumed seed into ThreadCache (real path)
      const m = M()
      m.ThreadCache.put('t-shared', seed.messages, seed.throughSeq)
      expect(m.ThreadCache.get('t-shared')?.messages).toEqual([{ role: 'assistant', text: 'y' }])
      expect(m.ThreadCache.paint('t-shared')).toBe(true)
    })

    it('Scenario: ThreadDragSession wired — open_widget only after detach action', () => {
      // Contract: createSession.pointerMove while in strip never implies spawn.
      //
      // These read src/chat/threadDrag.ts, not chat.html: stack23 S17f moved
      // the gesture there VERBATIM. Repointing rather than deleting is the
      // whole value - the invariants still hold, and the fact that every one
      // of them still matches after the move is independent evidence that the
      // 430 lines relocated intact.
      const dragSrc = fs.readFileSync(
        path.resolve(__dirname, '../frontend-react/src/chat/threadDrag.ts'),
        'utf8',
      )
      expect(dragSrc).toMatch(/move\.action === 'detach'/)
      expect(dragSrc).toMatch(/outcome === 'reorder'/)
      expect(dragSrc).toMatch(/LunaThreadDrag\.createSession/)
      expect(dragSrc).toMatch(/focus: false/)
      // Detach path spawns the floater; enter_attached only updates strip chrome.
      // a8c1ac22 ("hard-promote Chrome-tab drag, native free motion") replaced
      // the old placeFloater(..., focus:false) call with hardPromoteFloater(),
      // which spawns ONCE and hands motion to the OS. The no-focus-steal
      // guarantee moved with it: hardPromoteFloater calls
      // openInNewWindow(id, x, y, { focus: false }).
      expect(dragSrc).toMatch(
        /move\.action === 'detach'[\s\S]{0,400}hardPromoteFloater\(/,
      )
      expect(dragSrc).toMatch(
        /const hardPromoteFloater[\s\S]{0,600}openInNewWindow\([^)]*\{\s*focus:\s*false\s*\}/,
      )
      expect(dragSrc).toMatch(
        /move\.action === 'enter_attached'[\s\S]{0,160}showAttachedChrome/,
      )
      // enter_attached must never spawn a floater by any of its names.
      expect(dragSrc).not.toMatch(
        /move\.action === 'enter_attached'[\s\S]{0,160}(placeFloater|hardPromoteFloater)/,
      )
    })

    it('Scenario: redock button is only visible on pinned floaters with redockTo (#380)', () => {
      // The boot path hides #redock-btn unless PINNED_THREAD && REDOCK_TO.
      // Assert the markup + CSS hide rule exist so a pinned window can show it.
      expect(htmlContent).toMatch(/id="redock-btn"/)
      expect(htmlContent).toMatch(/#title-bar \.redock-btn\[hidden\]/)
      // The BEHAVIOUR assertions read src/chat/wiring.ts now: stack23 S20c moved
      // the redock button wiring out of chat.html. The markup + CSS above stay
      // where they are, because that is still chat.html's job.
      const wiringSrc = fs.readFileSync(
        path.resolve(__dirname, '../frontend-react/src/chat/wiring.ts'), 'utf8',
      )
      expect(wiringSrc).toMatch(/redock_thread/)
      expect(wiringSrc).toMatch(/begin_redock_drag/)
      expect(wiringSrc).toMatch(/redock-preview/)
      expect(wiringSrc).toMatch(/redock-drag-ended/)
      // Still chat.html: this one is the drop-gap CSS class, not the button wiring.
      expect(htmlContent).toMatch(/thread-row-insert-gap/)
    })

    it('Scenario: redock preview opens an insert gap and marks the source row (#380)', () => {
      const m = M()
      m.State.threads = [
        { id: 'a', title: 'Alpha', lastMessagePreview: '', lastActiveAt: 3 },
        { id: 'b', title: 'Beta', lastMessagePreview: '', lastActiveAt: 2 },
        { id: 'c', title: 'Gamma', lastMessagePreview: '', lastActiveAt: 1 },
      ]
      m.ThreadDrawerEngine.openPanel()
      m.ThreadDrawerEngine.applyRedockPreview({
        active: true,
        over: true,
        threadId: 'b',
        title: 'Beta',
        yRatio: 0.0,
      })
      const gap = document.querySelector('.thread-row-insert-gap.active')
      expect(gap).toBeTruthy()
      expect(gap?.getAttribute('data-label')).toBe('Beta')
      expect(document.querySelector('.thread-drawer')?.classList.contains('redock-target')).toBe(true)
      expect(document.querySelector('.thread-row[data-thread-id="b"]')?.classList.contains('redock-source')).toBe(true)

      m.ThreadDrawerEngine.applyRedockPreview({ active: false })
      expect(document.querySelector('.thread-row-insert-gap.active')).toBeNull()
      expect(document.querySelector('.thread-drawer')?.classList.contains('redock-target')).toBe(false)
    })

    // REWRITTEN for agent sidebar S5 (Mr. Cobb's ruling 2026-08-22: "we
    // don't need reorder threads anymore, just recent"). adoptAtIndex used
    // to pin a session-local order after redock (#380); it is now a
    // deliberate no-op that CLEARS any legacy order, so a redocked thread
    // sorts by recency like every other row. The callee survives so
    // threadDrag.ts's drop path is untouched.
    // ── Agent participation (PR2): the click-an-agent chips ────────────────
    it('Scenario: agent chips render from the roster, click filters to involvement, right-click and re-click clear', () => {
      noMainChat() // list mechanics under test, not the Main chat card
      const m = M()
      // Server advertises agents + pushes the roster through the REAL handlers.
      m.handleFrame({ type: 'hello', protocolVersion: 2, capabilities: { chat: true, agents: true } })
      m.handleFrame({ type: 'agent-list', agents: [
        { name: 'advisor', description: 'critiques' },
        { name: 'auditor', description: 'audits' },
      ]})
      m.handleFrame({ type: 'thread-list', threads: [
        { id: 'inv', title: 'Delegated', lastMessagePreview: '', lastMessageAt: 3000, involvedAgents: ['advisor'] },
        { id: 'filed', title: 'Filed', lastMessagePreview: '', lastMessageAt: 2000, agentName: 'advisor' },
        { id: 'other', title: 'Other', lastMessagePreview: '', lastMessageAt: 1000 },
      ]})
      m.ThreadDrawerEngine.openPanel()
      m.ThreadDrawerEngine.render()

      const chipsHost = document.getElementById('agent-chips')!
      expect(chipsHost.hidden).toBe(false)
      const chips = Array.from(chipsHost.querySelectorAll('.agent-chip')) as HTMLElement[]
      expect(chips.map((c) => c.textContent)).toEqual(['@advisor', '@auditor'])

      const rowIds = () =>
        Array.from(document.querySelectorAll('#thread-drawer-list .thread-row'))
          .map((r) => (r as HTMLElement).dataset.threadId)

      // PR2 default: FLAT list (sections opt-in only), all threads visible.
      expect(document.querySelectorAll('.thread-section-header').length).toBe(0)
      expect(rowIds()).toEqual(['inv', 'filed', 'other'])

      // Click @advisor → involvement OR created-under, recency order.
      chips[0]!.click()
      expect(m.State.agentFilter).toBe('advisor')
      expect(rowIds()).toEqual(['inv', 'filed'])
      const activeChip = document.querySelector('.agent-chip.active') as HTMLElement
      expect(activeChip.textContent).toBe('@advisor')
      expect(activeChip.getAttribute('aria-pressed')).toBe('true')

      // Re-click clears the filter.
      activeChip.click()
      expect(m.State.agentFilter).toBeNull()
      expect(rowIds()).toEqual(['inv', 'filed', 'other'])

      // Right-click (the originally requested gesture) also toggles, and
      // must not open a context menu.
      const fresh = Array.from(document.querySelectorAll('.agent-chip')) as HTMLElement[]
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      fresh[1]!.dispatchEvent(ev)
      expect(ev.defaultPrevented).toBe(true)
      expect(m.State.agentFilter).toBe('auditor')
      expect(rowIds()).toEqual([]) // auditor was involved in nothing yet

      // Codex finding 6: a filter whose SPECIFIC agent vanishes clears
      // BEFORE the paint — never a stranded empty list.
      m.State.agentFilter = 'ghost-agent'
      m.ThreadDrawerEngine.render()
      expect(m.State.agentFilter).toBeNull()
      expect(rowIds()).toEqual(['inv', 'filed', 'other'])
    })

    it('Scenario: adoptAtIndex is retired — redock keeps recency order and clears legacy threadOrder', () => {
      noMainChat() // list mechanics under test, not the Main chat card
      const m = M()
      m.State.threads = [
        { id: 'a', title: 'Alpha', lastMessagePreview: '', lastMessageAt: 30 },
        { id: 'b', title: 'Beta', lastMessagePreview: '', lastMessageAt: 20 },
        { id: 'c', title: 'Gamma', lastMessagePreview: '', lastMessageAt: 10 },
      ]
      // A stale session-local order from a pre-S5 session must not survive.
      m.State.threadOrder = ['b', 'c', 'a']
      m.ThreadDrawerEngine.adoptAtIndex('c', 0)
      expect(m.State.threadOrder).toBeNull()
      expect(m.ThreadDrawerEngine._visibleThreads().map((t: { id: string }) => t.id)).toEqual([
        'a',
        'b',
        'c',
      ])
    })

    // ── View mode rides redock (plan Step 3, both directions) ────────────────
    //
    // Owner side (this describe's default beforeEach boot is a non-pinned
    // window - exactly the branch that installs the 'redock-thread' listener,
    // see wiring.ts). The floater side needs its OWN pinned+redockTo boot,
    // driven the same way the existing "?thread=<id> boot" tests above do.

    it('Scenario 5: a verbose floater redocking here makes THIS (owner) window verbose', () => {
      const m = M()
      expect(m.ViewMode.isEnabled()).toBe(false)
      windowEventHandlers['redock-thread']({
        payload: { threadId: 'thr-1', draft: null, from: 'widget-abc', yRatio: null, viewMode: true },
      })
      expect(m.ViewMode.isEnabled()).toBe(true)
    })

    it('Scenario 5 (negative): a non-verbose floater redocking here must not silently quiet an already-verbose owner', () => {
      const m = M()
      m.ViewMode.enable()
      windowEventHandlers['redock-thread']({
        payload: { threadId: 'thr-1', draft: null, from: 'widget-abc', yRatio: null, viewMode: false },
      })
      // Only ENABLE, never disable: the payload is a positive assertion only.
      expect(m.ViewMode.isEnabled()).toBe(true)
    })

    // Plan Step 4: a redock arrival with viewMode:true must render the
    // verbose form IMMEDIATELY on the owner window's chip - not merely flip
    // a state flag that happens to show up on the NEXT unrelated repaint.
    // This window's default beforeEach boot never loads moon-session.js
    // (several other scenarios in this file assert the no-MoonSession
    // fallback), so its chip has no label to render verbosely - re-boot
    // here with a real client.toml route (mirrors route-indicator.test.ts's
    // harness) so there is real label/endpoint/state to prove against.
    it('Scenario 5: a redocked verbose arrival renders the verbose form on THIS (owner) window immediately', async () => {
      const invoke = vi.fn(async (cmd: string) => {
        switch (cmd) {
          case 'load_connection':
            return { wsUrl: 'ws://owner-host:4753/ui', wsToken: 'legacy' }
          case 'list_routes':
            return { default: 'owner-route', routes: [{ key: 'owner-route', label: 'Owner Route' }] }
          case 'load_route':
            return {
              key: 'owner-route', label: 'Owner Route',
              endpoints: ['ws://owner-host:4753/ui'], token_ref: 'legacy', transport: 'luna-ws',
            }
          case 'resolve_route_token':
            return 'RESOLVED-TOK-owner'
          default:
            return null
        }
      })
      ;(window as any).__TAURI__.core = { invoke }
      loadVendorInto(window, 'moon-session.js')
      FakeWebSocket.reset()
      vi.stubGlobal('WebSocket', FakeWebSocket)
      htmlContent = readChatHtml()
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()

      const settle = async (steps = 8, ms = 50) => {
        for (let i = 0; i < steps; i++) await vi.advanceTimersByTimeAsync(ms)
      }
      await settle()
      // Bring up EVERY socket dialled since the reset, not just the newest.
      //
      // Nothing tears the PREVIOUS test's PoolEngine down, and its abandoned
      // LunaWsAdapter finishes an in-flight attach() on a nextTick continuation
      // during our settle() - dialling a SECOND socket for the very same URL.
      // (Traced: both constructions come from LunaWsAdapter.attach, one via
      // ConnectionManager.#startAttach and one via runNextTicks. It is NOT
      // timer-driven, which is why clearing fake timers does not prevent it.)
      // `FakeWebSocket.latest()` therefore returned a socket the live engine
      // did not own, so opening it left the real adapter stuck CONNECTING and
      // the route chip painted "Disconnected" - while passing in isolation,
      // where no zombie exists. Opening all of them is order-independent: the
      // abandoned adapter is inert, and the live one gets its open + hello.
      const socks = FakeWebSocket.instances.slice()
      expect(socks.length, 'boot should have dialled at least one socket').toBeGreaterThan(0)
      for (const sk of socks) {
        sk.simulateOpen()
        sk.simulateMessage({ type: 'hello', protocolVersion: 2, capabilities: {} })
      }
      await settle()

      const indicatorEl = document.getElementById('route-indicator')!
      expect(indicatorEl.textContent).toBe('Owner Route')
      const m = M()
      expect(m.ViewMode.isEnabled()).toBe(false)

      windowEventHandlers['redock-thread']({
        payload: { threadId: 'thr-1', draft: null, from: 'widget-abc', yRatio: null, viewMode: true },
      })

      // No await, no further settle: the verbose form must already be
      // painted synchronously inside the redock-thread handler, via
      // ViewMode.enable()'s own repaint (see wire.ts's _repaintRouteIndicator).
      expect(m.ViewMode.isEnabled()).toBe(true)
      expect(indicatorEl.textContent).toContain('Owner Route')
      expect(indicatorEl.textContent).toContain('owner-host:4753/ui')
      expect(indicatorEl.textContent).toContain('Connected')
    })

    it('Scenario 5: the Redock button stamps viewMode:true when THIS (floater) window is verbose', () => {
      window.history.replaceState({}, '', '/?thread=t-float&redockTo=panel-chat-owner')
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      const m = M()
      const invoke = vi.fn().mockResolvedValue(true)
      ;(window as any).__TAURI__ = { core: { invoke } }
      m.ViewMode.enable()

      document.getElementById('redock-btn')!.click()

      expect(invoke).toHaveBeenCalledWith('redock_thread', expect.objectContaining({ viewMode: true }))
      window.history.replaceState({}, '', '/')
    })

    it('Scenario 5: the Redock button stamps viewMode:false when THIS (floater) window is not verbose', () => {
      window.history.replaceState({}, '', '/?thread=t-float&redockTo=panel-chat-owner')
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      const m = M()
      const invoke = vi.fn().mockResolvedValue(true)
      ;(window as any).__TAURI__ = { core: { invoke } }
      expect(m.ViewMode.isEnabled()).toBe(false)

      document.getElementById('redock-btn')!.click()

      expect(invoke).toHaveBeenCalledWith('redock_thread', expect.objectContaining({ viewMode: false }))
      window.history.replaceState({}, '', '/')
    })

    it('Scenario 6: a verbose SOURCE window detaching a thread stamps open_widget params.viewMode:true', async () => {
      const m = M()
      m.State.winLabel = 'panel-chat'
      m.ViewMode.enable()
      const invoke = vi.fn().mockResolvedValue('panel-chat-xyz')
      ;(window as unknown as { __TAURI__: { core: { invoke: typeof invoke } } }).__TAURI__ = {
        core: { invoke },
      }
      await m.ThreadDrawerEngine.openInNewWindow('thr-99')
      expect(invoke).toHaveBeenCalledWith('open_widget', {
        kind: 'chat',
        params: { thread: 'thr-99', redockTo: 'panel-chat', viewMode: true },
      })
    })

    // Plan Step 4, the detach-arrival half: the NEW floater window boots
    // off ?viewMode=true (stamped by Scenario 6 above) - wiring.ts reads
    // that back as INITIAL_VIEW_MODE and bootChat.ts calls
    // wire.ViewMode.enable() BEFORE wire.boot() ever runs, so the FIRST
    // successful connect's own paint call already renders verbose - no
    // separate "apply it after boot" step is needed, and none exists.
    it('Scenario 6: a floater booted from ?viewMode=true renders the verbose form on its FIRST successful connect', async () => {
      window.history.replaceState({}, '', '/?thread=t-float&redockTo=panel-chat-owner&viewMode=true')
      const invoke = vi.fn(async (cmd: string) => {
        switch (cmd) {
          case 'load_connection':
            return { wsUrl: 'ws://floater-host:4753/ui', wsToken: 'legacy' }
          case 'list_routes':
            return { default: 'floater-route', routes: [{ key: 'floater-route', label: 'Floater Route' }] }
          case 'load_route':
            return {
              key: 'floater-route', label: 'Floater Route',
              endpoints: ['ws://floater-host:4753/ui'], token_ref: 'legacy', transport: 'luna-ws',
            }
          case 'resolve_route_token':
            return 'RESOLVED-TOK-floater'
          default:
            return null
        }
      })
      ;(window as any).__TAURI__.core = { invoke }
      loadVendorInto(window, 'moon-session.js')
      FakeWebSocket.reset()
      vi.stubGlobal('WebSocket', FakeWebSocket)
      htmlContent = readChatHtml()
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()

      const m = M()
      expect(m.ViewMode.isEnabled(), 'INITIAL_VIEW_MODE must have been applied before the first connect').toBe(true)

      const settle = async (steps = 8, ms = 50) => {
        for (let i = 0; i < steps; i++) await vi.advanceTimersByTimeAsync(ms)
      }
      await settle()
      const sock = FakeWebSocket.latest()!
      sock.simulateOpen()
      sock.simulateMessage({ type: 'hello', protocolVersion: 2, capabilities: {} })
      await settle()

      const indicatorEl = document.getElementById('route-indicator')!
      expect(indicatorEl.textContent).toContain('Floater Route')
      expect(indicatorEl.textContent).toContain('floater-host:4753/ui')
      expect(indicatorEl.textContent).toContain('Connected')

      window.history.replaceState({}, '', '/')
    })

    it('Scenario: a pinned (?thread=<id>) window refuses to open the drawer (one-thread-forever invariant)', () => {
      const m = M()
      m.State.pinnedThread = 't-pinned'
      m.ThreadDrawerEngine.openPanel()
      expect(m.State.threadDrawerOpen).toBe(false)
      expect(m.State.sidebarWidth).toBe(0)
    })

    it('divider: #thread-divider[hidden] forces display:none over its own display:flex', () => {
      // Same cascade trap as .mic-btn: initSidebar hides the
      // divider in pinned windows via the hidden PROPERTY, but the class's
      // display:flex beats the UA [hidden]{display:none} rule, so the
      // !important override must exist or a phantom col-resize strip paints.
      expect(htmlContent).toMatch(/#thread-divider\[hidden\]\s*\{\s*display:\s*none\s*!important/)
    })

  })

  // ───────────────────────────────────────────────────────────────────────────
  // Feature: WebSocket construction-error logging never leaks the token
  // (Step 1c Part 3c, opus review on plan Step 1c). new WebSocket(fullUrl)
  // throwing embeds the token-bearing URL verbatim in its thrown message -
  // Gate 0.4 proved this live with a jsdom probe. wire.ts's legacy
  // WebSocketEngine.connect() must log the error NAME and a redacted
  // describeWsUrl(url) only, never the raw exception or e.message.
  // ───────────────────────────────────────────────────────────────────────────
  describe('Feature: the legacy WebSocketEngine construction-error log never leaks the token', () => {
    it('new WebSocket() throwing (embedding the token in its message) never reaches console.error', async () => {
      const SECRET = 'SECRET-do-not-log-me-98765'

      // Force the LEGACY engine (USE_POOL_ENGINE reads this at module-eval
      // time) so WebSocketEngine.connect() runs UN-monkey-patched, reaching
      // its own new WebSocket(fullUrl) try/catch directly.
      localStorage.setItem('luna_pool_engine', '0')

      vi.stubGlobal('WebSocket', class {
        constructor(url: string) {
          // Mirrors the real browser behavior Gate 0.4's jsdom probe proved:
          // the thrown message embeds the full dialed URL, token included.
          throw new Error(`Failed to construct 'WebSocket': ${url}`)
        }
      })

      const errorSpy = vi.spyOn(console, 'error')

      ;(window as any).__TAURI__.core = {
        invoke: vi.fn(async (cmd: string) => {
          if (cmd === 'load_connection') return { wsUrl: 'ws://test-host:4753/ui', wsToken: SECRET }
          return null
        }),
      }

      // Re-mount + re-boot so the localStorage flag just set (read at
      // module-eval time) actually takes effect, and connect() runs against
      // the throwing WebSocket stubbed above.
      htmlContent = readChatHtml()
      mountChatDomFromHtml(htmlContent)
      evalChatInlineScriptWithBridge()
      // Drain the boot waterfall to COMPLETION rather than guessing a fixed
      // number of microtask ticks. loadConnectionAndConnect() awaits the Tauri
      // `load_connection` invoke before it ever reaches WebSocketEngine
      // .connect(), so three `await Promise.resolve()` returned while the
      // construction under test had not happened yet. That produced BOTH
      // halves of this test's flake: the assertion below saw an un-called spy,
      // and the continuation then ran AFTER afterEach had deleted
      // window.LunaProtocol, surfacing as an unhandled "LunaProtocol is not
      // defined" rejection attributed to whatever test happened to be running.
      // Bounded, and advanceTimersByTimeAsync flushes microtasks too (this
      // file runs on fake timers, so a real setTimeout poll would hang).
      for (let i = 0; i < 40 && errorSpy.mock.calls.length === 0; i++) {
        await vi.advanceTimersByTimeAsync(10)
      }

      expect(errorSpy).toHaveBeenCalled()
      // Error.prototype.message/.stack are NON-ENUMERABLE in V8, so
      // JSON.stringify(someError) silently drops them (returns '{}') - a
      // naive stringify-everything check would pass even while the raw
      // exception (message + stack, both carrying the token) reached
      // console.error. Extract Error fields explicitly.
      const allLoggedText = errorSpy.mock.calls
        .flat()
        .map((a) => {
          if (a instanceof Error) return `${a.message} ${a.stack ?? ''}`
          return typeof a === 'string' ? a : JSON.stringify(a)
        })
        .join(' ')
      expect(allLoggedText).not.toContain(SECRET)
      expect(allLoggedText).not.toContain('token=')
    })
  })
})
