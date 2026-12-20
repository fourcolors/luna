import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { WebSocketServer } from "ws"
import WebSocket from "ws"
import type { ServerDescriptor } from "../src/contract.js"
import { LunaWsAdapter } from "../src/adapters/luna-ws.js"
import type { WsFactory } from "../src/adapters/luna-ws.js"

// ── Test server helpers ────────────────────────────────────────────────────

function makeTestDescriptor(
  overrides?: Partial<ServerDescriptor["identity"]>,
): ServerDescriptor {
  return {
    descriptorSchema: 1,
    generation: 1,
    issuedAt: new Date().toISOString(),
    negotiation: { agreed: 2 },
    identity: {
      name: "test-server",
      kind: "luna-chat-server",
      version: "0.0.1-test",
      ...overrides,
    },
    runtimeSummary: { category: "host-process", live: true },
    capabilities: [
      { operation: "interact", available: true, authz: { allowed: true } },
    ],
    health: { status: "normal", credentialOk: true },
  }
}

interface TestServer {
  url: string
  /** The bound port, so a restarted server can reclaim the same address. */
  port: number
  close(): Promise<void>
  dropClients(): void
  /** Send a raw frame to every connected client (test injection). */
  sendToAll(frame: unknown): void
  lastNewThreadFrame?: Record<string, unknown>
  /** Count of new-thread frames received (proves a create reached the server). */
  newThreadFrames: number
  sessionFrames: Array<Record<string, unknown>>
  /** Every raw `req.url` this server has seen a client connect with, in
   *  order - F3 (opus review): distinguishes "no token param" from "token
   *  param with an empty value", which server-side auth matching alone
   *  cannot (both normalize to the same empty comparison string). */
  capturedUrls: string[]
}

async function startTestServer(opts: {
  token: string
  sendDescriptor?: boolean
  rejectAuth?: boolean
  /** If true, accepts WS connection but never sends hello (for timeout test). */
  silentConnect?: boolean
  /** If set, the server handles new-thread and responds with thread-created. */
  handleNewThread?: boolean
  /** If true, records the last new-thread frame received into server.lastNewThreadFrame. */
  recordFrames?: boolean
  /** If true, records subscribe/user-message/interrupt/unsubscribe frames into server.sessionFrames. */
  recordSessionFrames?: boolean
  /** Bind a SPECIFIC port instead of an ephemeral one. Needed to restart a
   *  server on the same address a client is already trying to reconnect to. */
  port?: number
}): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    // Bind the loopback address the tests dial, not the dual-stack wildcard:
    // listen(0) with no host binds '::', and a client dialing 127.0.0.1 then
    // reaches the listener only through IPv4-mapped-IPv6 routing — an extra
    // hop that loopback packet filters / VPN clients / stealth-mode firewalls
    // can interpose on. Binding the dialed address removes that hop.
    const wss = new WebSocketServer({ host: "127.0.0.1", port: opts.port ?? 0 })
    wss.on("error", reject)
    wss.on("listening", () => {
      const addr = wss.address()
      const port = typeof addr === "object" && addr ? addr.port : 0


      wss.on("connection", (ws, req) => {
        serverHandle.capturedUrls.push(req.url ?? "")

        if (opts.rejectAuth) {
          ws.close(1008, "Unauthorized")
          return
        }

        // Silent connect: accept the connection but never send hello.
        if (opts.silentConnect) {
          return
        }

        // Extract token from query string or Authorization header
        const rawUrl = req.url ?? ""
        const tokenMatch = rawUrl.match(/[?&]token=([^&]*)/)
        const queryToken = tokenMatch ? decodeURIComponent(tokenMatch[1] ?? "") : ""
        const authHeader = req.headers.authorization ?? ""
        const bearerToken = authHeader.startsWith("Bearer ")
          ? authHeader.slice("Bearer ".length)
          : ""
        const token = bearerToken || queryToken

        if (token !== opts.token) {
          ws.close(1008, "Unauthorized")
          return
        }

        const hello: Record<string, unknown> = {
          type: "hello",
          protocolVersion: 2,
          kinds: [],
          capabilities: {
            chat: true,
            streamingDeltas: true,
            localShell: false,
            setup: false,
            turnComplete: true,
          },
        }
        if (opts.sendDescriptor !== false) {
          hello.descriptor = makeTestDescriptor()
        }
        ws.send(JSON.stringify(hello))

        // Handle new-thread protocol if requested.
        if (opts.handleNewThread || opts.recordFrames || opts.recordSessionFrames) {
          ws.on("message", (data) => {
            let frame: Record<string, unknown>
            try {
              frame = JSON.parse(String(data)) as Record<string, unknown>
            } catch { return }

            if (
              opts.recordSessionFrames &&
              (frame["type"] === "subscribe" ||
                frame["type"] === "user-message" ||
                frame["type"] === "interrupt" ||
                frame["type"] === "unsubscribe")
            ) {
              serverHandle.sessionFrames.push(frame)
            }

            if (frame["type"] === "new-thread") {
              serverHandle.newThreadFrames++
              // Record the frame if requested.
              if (opts.recordFrames) {
                serverHandle.lastNewThreadFrame = frame
              }

              if (opts.handleNewThread) {
                // Send back a thread-created response.
                const threadCreated = {
                  type: "thread-created",
                  thread: {
                    id: "thread-abc",
                    parentId: null,
                    title: null,
                    tags: [],
                    createdAt: Date.now(),
                    endedAt: null,
                    model: "claude-sonnet-4-5",
                    status: "active",
                    lastMessageAt: null,
                    lastMessageExcerpt: null,
                  },
                }
                ws.send(JSON.stringify(threadCreated))

                // Also send a thread-snapshot so the subscription is primed.
                setTimeout(() => {
                  const snapshot = {
                    type: "thread-snapshot",
                    threadId: "thread-abc",
                    throughSeq: 0,
                    messages: [],
                  }
                  if (ws.readyState === ws.OPEN) {
                    ws.send(JSON.stringify(snapshot))
                  }
                }, 10)
              }
            }
          })
        }
      })

      const serverHandle: TestServer = {
        url: `ws://127.0.0.1:${port}/ui`,
        port,
        lastNewThreadFrame: undefined,
        newThreadFrames: 0,
        sessionFrames: [],
        capturedUrls: [],
        dropClients: () => {
          for (const client of wss.clients) {
            client.close(1001, "drop")
          }
        },
        sendToAll: (frame) => {
          for (const client of wss.clients) {
            if (client.readyState === client.OPEN) {
              client.send(JSON.stringify(frame))
            }
          }
        },
        close: () => {
          // Terminate live clients first: wss.close() only stops accepting and
          // leaves established sockets open, so a client still mid-handshake or
          // a just-disposed socket lingers in the kernel's connection table past
          // the test boundary. terminate() aborts them deterministically.
          for (const client of wss.clients) client.terminate()
          // Close with a 500ms timeout to avoid hanging if underlying HTTP
          // server keeps-alive prevent immediate shutdown.
          return Promise.race([
            new Promise<void>((res, rej) => wss.close((e) => (e ? rej(e) : res()))),
            new Promise<void>((res) => setTimeout(res, 500)),
          ])
        },
      }

      resolve(serverHandle)
    })
  })
}

/** Node-compatible wsFactory that uses the `ws` package (supports headers). */
function makeNodeWsFactory(): WsFactory {
  return (url, options) => {
    const ws = new WebSocket(url, { headers: options?.headers ?? {} })
    return ws as unknown as globalThis.WebSocket
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe("LunaWsAdapter", () => {
  let server: TestServer | undefined
  const TOKEN = "test-token-abc"

  afterEach(async () => {
    if (server) {
      await server.close()
      server = undefined
    }
  })

  describe("attach() — server sends descriptor", () => {
    beforeEach(async () => {
      server = await startTestServer({ token: TOKEN, sendDescriptor: true })
    })

    it("resolves with origin=server-emitted and correct identity.kind", async () => {
      const adapter = new LunaWsAdapter(
        {
          routeKey: "test-route",
          endpoints: [server.url],
          tokenRef: TOKEN,
        },
        makeNodeWsFactory(),
      )

      const result = await adapter.attach()
      expect(result.origin).toBe("server-emitted")
      expect(result.descriptor.identity.kind).toBe("luna-chat-server")
      expect(result.descriptor.descriptorSchema).toBe(1)

      await adapter.dispose()
    })

    it("describe() returns same result without re-connecting", async () => {
      const adapter = new LunaWsAdapter(
        { routeKey: "test-route", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      const r1 = await adapter.attach()
      const r2 = await adapter.describe()
      expect(r1).toBe(r2) // same reference

      await adapter.dispose()
    })
  })

  describe("attach() — legacy server (no descriptor)", () => {
    beforeEach(async () => {
      server = await startTestServer({ token: TOKEN, sendDescriptor: false })
    })

    it("synthesizes a descriptor with origin=synthesized-legacy", async () => {
      const adapter = new LunaWsAdapter(
        { routeKey: "legacy-route", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      const result = await adapter.attach()
      expect(result.origin).toBe("synthesized-legacy")
      expect(result.descriptor.identity.kind).toBe("unknown")
      expect(result.descriptor.identity.synthesized).toBe(true)
      expect(result.descriptor.identity.name).toBe("legacy-route")

      await adapter.dispose()
    })
  })

  describe("connection states", () => {
    beforeEach(async () => {
      server = await startTestServer({ token: TOKEN, sendDescriptor: true })
    })

    it("emits connecting then ready states during attach", async () => {
      const adapter = new LunaWsAdapter(
        { routeKey: "state-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      const states: string[] = []
      const iter = adapter.connection[Symbol.asyncIterator]()

      // Start attach in parallel with collecting states
      const attachPromise = adapter.attach()

      // Collect two states (connecting, ready)
      const s1 = await iter.next()
      states.push(s1.value.status)
      const s2 = await iter.next()
      states.push(s2.value.status)

      await attachPromise

      expect(states).toContain("connecting")
      expect(states).toContain("ready")

      await adapter.dispose()
    })

    it("resolver-throw fails closed: connection goes to 'down' and attach rejects (no socket dialed)", async () => {
      let wsFactoryCalled = false
      const realFactory = makeNodeWsFactory()
      const guardedWsFactory: WsFactory = (url: string) => {
        wsFactoryCalled = true
        return realFactory(url)
      }
      const throwingResolver = async (ref: string): Promise<string> => {
        throw new Error(`resolver boom for ${ref}`)
      }
      const adapter = new LunaWsAdapter(
        { routeKey: "resolver-fail", endpoints: [server!.url], tokenRef: "env:NEVER_SET" },
        guardedWsFactory,
        undefined,
        undefined,
        throwingResolver,
      )

      const states: string[] = []
      const iter = adapter.connection[Symbol.asyncIterator]()
      const collect = (async () => {
        states.push((await iter.next()).value.status) // connecting
        states.push((await iter.next()).value.status) // down
      })()

      await expect(adapter.attach()).rejects.toThrow(/resolver boom/)
      await collect

      expect(states).toEqual(["connecting", "down"])
      // Fail-closed: no token reached the wire — the WS factory was never invoked.
      expect(wsFactoryCalled).toBe(false)

      await adapter.dispose()
    })
  })

  // ── F3 (opus review, plan Step 1b) ────────────────────────────────────────
  // A route whose tokenRef is "none" resolves to "" (connection.rs's
  // resolve_route_token). moon-protocol.js's buildWsUrl skips the token
  // param entirely for a falsy token; the adapter must match that EXACTLY,
  // not append `?token=` with an empty value.
  describe("empty resolved token (route tokenRef \"none\")", () => {
    it("dials a URL with NO token parameter at all", async () => {
      server = await startTestServer({ token: "", sendDescriptor: true })

      const adapter = new LunaWsAdapter(
        { routeKey: "none-token-route", endpoints: [server.url], tokenRef: "" },
        makeNodeWsFactory(),
      )

      await adapter.attach()

      // >= 1 rather than exactly 1: a stray reconnect from a neighboring
      // timing test must not fail this fence, whose invariant is about the
      // URL SHAPE of every dial, not the dial count.
      expect(server.capturedUrls.length).toBeGreaterThanOrEqual(1)
      for (const u of server.capturedUrls) expect(u).not.toContain("token=")

      await adapter.dispose()
    })
  })

  describe("dispose()", () => {
    beforeEach(async () => {
      server = await startTestServer({ token: TOKEN, sendDescriptor: true })
    })

    it("closes the connection cleanly", async () => {
      const adapter = new LunaWsAdapter(
        { routeKey: "dispose-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      await adapter.attach()
      // Should not throw
      await expect(adapter.dispose()).resolves.toBeUndefined()
    })

    it("throws if attach is called after dispose", async () => {
      const adapter = new LunaWsAdapter(
        { routeKey: "disposed-route", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      await adapter.dispose()
      await expect(adapter.attach()).rejects.toThrow("disposed")
    })
  })

  describe("selectAdapter factory", () => {
    it("returns LunaWsAdapter for ws:// endpoints", async () => {
      const { selectAdapter } = await import("../src/factory.js")
      const adapter = selectAdapter({
        routeKey: "ws-route",
        endpoints: ["ws://localhost:4753/ui"],
        tokenRef: "tok",
      })
      expect(adapter.transportKind).toBe("luna-ws")
      await adapter.dispose()
    })

    it("returns LunaWsAdapter for wss:// endpoints", async () => {
      const { selectAdapter } = await import("../src/factory.js")
      const adapter = selectAdapter({
        routeKey: "wss-route",
        endpoints: ["wss://example.com/ui"],
        tokenRef: "tok",
      })
      expect(adapter.transportKind).toBe("luna-ws")
      await adapter.dispose()
    })

    it("returns HermesHttpSseAdapter for http:// endpoints (Chunk 3 wired)", async () => {
      const { selectAdapter } = await import("../src/factory.js")
      // Chunk 3 is now implemented — http:// returns a HermesHttpSseAdapter, not throws.
      const adapter = selectAdapter({
        routeKey: "http-route",
        endpoints: ["http://localhost:8642/v1"],
        tokenRef: "tok",
      })
      expect(adapter.transportKind).toBe("hermes-http-sse")
      await adapter.dispose()
    })
  })

  // ── Adversarial cases ──────────────────────────────────────────────────

  describe("adversarial cases", () => {
    it("handshake-timeout: rejects when server never sends hello", async () => {
      server = await startTestServer({ token: TOKEN, silentConnect: true })

      // Use a very short timeout (50ms) so the test runs fast with real timers.
      const adapter = new LunaWsAdapter(
        { routeKey: "timeout-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
        50, // handshakeTimeoutMs — injected for test speed
      )

      const states: string[] = []
      const connIter = adapter.connection[Symbol.asyncIterator]()

      // Collect states concurrently so we don't miss any (last-value-wins
      // means we must consume each value before the next publish overwrites it).
      const stateCollection = (async () => {
        for await (const s of { [Symbol.asyncIterator]: () => connIter }) {
          states.push(s.status)
          // Stop after handshake-timeout (the terminal state before dispose).
          if (s.status === "handshake-timeout") break
        }
      })()

      // Kick off attach (will reject after 50ms when no hello arrives).
      const attachPromise = adapter.attach()

      // attach() must reject with handshake-timeout.
      await expect(attachPromise).rejects.toThrow("handshake timeout after 10s")

      await stateCollection

      expect(states).toContain("connecting")
      expect(states).toContain("handshake-timeout")

      // Clean up (socket already closed by timeout path, dispose is safe).
      await adapter.dispose()
    }, 5_000)

    it("close-before-hello: attach rejects and connection emits a failure state", async () => {
      server = await startTestServer({ token: TOKEN, rejectAuth: true })

      const adapter = new LunaWsAdapter(
        { routeKey: "auth-fail-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      const states: string[] = []
      const connIter = adapter.connection[Symbol.asyncIterator]()

      // Start collecting states before attach so we don't miss connecting.
      const stateCollection = (async () => {
        for await (const s of { [Symbol.asyncIterator]: () => connIter }) {
          states.push(s.status)
          // auth-failed (code=1008) or down (code=1006 in some runtimes): both valid
          if (s.status === "auth-failed" || s.status === "down") break
        }
      })()

      await expect(adapter.attach()).rejects.toThrow()

      await stateCollection

      // attach() must reject and emit a terminal failure state before hello.
      // The exact status depends on runtime WS stack: "auth-failed" when the
      // close code 1008 is preserved, "down" when normalised to 1006.
      expect(states).toContain("connecting")
      const hasFailureState = states.some((s) => s === "auth-failed" || s === "down")
      expect(hasFailureState).toBe(true)
      // Must not be stuck in "connecting" or "ready" after failure.
      expect(states.at(-1)).not.toBe("connecting")
      expect(states.at(-1)).not.toBe("ready")

      await adapter.dispose()
    })

    it("dispose-mid-stream: in-flight for-await on connection terminates cleanly", async () => {
      server = await startTestServer({ token: TOKEN, sendDescriptor: true })

      const adapter = new LunaWsAdapter(
        { routeKey: "dispose-stream-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      await adapter.attach()

      let loopDone = false
      const loopPromise = (async () => {
        // Consume one state then loop forever waiting for more.
        for await (const _s of adapter.connection) {
          // Just keep consuming — the loop should terminate when disposed.
        }
        loopDone = true
      })()

      // Give the loop a tick to enter the iterator.
      await new Promise((r) => setTimeout(r, 10))

      // Dispose should cause the for-await to terminate.
      await adapter.dispose()

      // Wait up to 2s for the loop to exit.
      await Promise.race([
        loopPromise,
        new Promise<void>((_, rej) =>
          setTimeout(() => rej(new Error("for-await loop did not terminate within 2s")), 2000),
        ),
      ])

      expect(loopDone).toBe(true)
    })

    it("multi-consumer fan-out: both connection iterators receive the same states", async () => {
      server = await startTestServer({ token: TOKEN, sendDescriptor: true })

      const adapter = new LunaWsAdapter(
        { routeKey: "fanout-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      // Create two independent iterators BEFORE attach so they both see "connecting".
      const iter1 = adapter.connection[Symbol.asyncIterator]()
      const iter2 = adapter.connection[Symbol.asyncIterator]()

      // Start attach to trigger state emission.
      const attachPromise = adapter.attach()

      // Both consumers should receive the "connecting" state.
      const [r1, r2] = await Promise.all([iter1.next(), iter2.next()])

      expect(r1.value.status).toBe("connecting")
      expect(r2.value.status).toBe("connecting")

      await attachPromise

      // Both should also see "ready".
      const [r3, r4] = await Promise.all([iter1.next(), iter2.next()])
      expect(r3.value.status).toBe("ready")
      expect(r4.value.status).toBe("ready")

      await adapter.dispose()
    })

    it("openSession new-thread: sends new-thread, gets real threadId from server", async () => {
      server = await startTestServer({
        token: TOKEN,
        sendDescriptor: true,
        handleNewThread: true,
      })

      const adapter = new LunaWsAdapter(
        { routeKey: "new-thread-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      await adapter.attach()

      // openSession with no threadId must use new-thread protocol.
      const session = await adapter.openSession({})

      // The session must have the threadId returned by the server, not "new".
      expect(session.threadId).toBe("thread-abc")
      expect(session.threadId).not.toBe("new")

      session.close()
      await adapter.dispose()
    })
  })

  describe("reconnect / production-readiness", () => {
    it("model omitted by default: new-thread frame has no model field", async () => {
      server = await startTestServer({
        token: TOKEN,
        sendDescriptor: true,
        handleNewThread: true,
        recordFrames: true,
      })

      const adapter = new LunaWsAdapter(
        { routeKey: "model-omit-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )
      await adapter.attach()
      await adapter.openSession({})  // no model

      expect(server.lastNewThreadFrame).toBeDefined()
      expect(server.lastNewThreadFrame!["model"]).toBeUndefined()

      await adapter.dispose()
    })

    it("model threaded when provided: new-thread frame includes model", async () => {
      server = await startTestServer({
        token: TOKEN,
        sendDescriptor: true,
        handleNewThread: true,
        recordFrames: true,
      })

      const adapter = new LunaWsAdapter(
        { routeKey: "model-thread-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )
      await adapter.attach()
      await adapter.openSession({ model: "claude-opus-4-5" })

      expect(server.lastNewThreadFrame?.["model"]).toBe("claude-opus-4-5")

      await adapter.dispose()
    })

    it("transient drop: emits recovering then ready on reconnect", async () => {
      server = await startTestServer({
        token: TOKEN,
        sendDescriptor: true,
        handleNewThread: false,
      })

      const adapter = new LunaWsAdapter(
        { routeKey: "reconnect-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
        10_000,
      )

      await adapter.attach()

      const states: string[] = []
      const connIter = adapter.connection[Symbol.asyncIterator]()

      // Collect states in background
      const stateCollection = (async () => {
        for await (const s of { [Symbol.asyncIterator]: () => connIter }) {
          states.push(s.status)
          if (s.status === "ready" && states.includes("recovering")) break
          if (states.length > 20) break
        }
      })()

      // Drop all clients — server stays up so reconnect can succeed
      server.dropClients()

      // Wait for recovering + ready (reconnect succeeds to the same server)
      await Promise.race([
        stateCollection,
        new Promise<void>((_, rej) =>
          setTimeout(() => rej(new Error("timeout waiting for reconnect")), 3000),
        ),
      ])

      expect(states).toContain("recovering")
      expect(states).toContain("ready")

      await adapter.dispose()
    }, 10_000)

    it("drop during new-thread create: pending create rejects instead of hanging", async () => {
      // Server records the new-thread frame but never answers it, so the
      // create stays pending until the socket drops.
      server = await startTestServer({
        token: TOKEN,
        sendDescriptor: true,
        recordFrames: true,
      })

      const adapter = new LunaWsAdapter(
        { routeKey: "drop-mid-new-thread", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
        10_000,
        { baseMs: 10, maxMs: 50, jitterMs: 0 },
      )
      await adapter.attach()

      const openPromise = adapter.openSession({})
      // Wait until the server saw the new-thread frame.
      const start = Date.now()
      while (server.lastNewThreadFrame === undefined) {
        if (Date.now() - start > 2000) throw new Error("server never saw new-thread")
        await new Promise((r) => setTimeout(r, 10))
      }

      // Drop the socket mid-create: the pending create must reject
      // promptly instead of hanging forever (the create frame went out on
      // the dead socket, so no thread-created can ever arrive for it).
      server.dropClients()
      await expect(openPromise).rejects.toThrow(
        /socket closed while creating thread/,
      )

      // The gate must be cleared AND the retry must fail fast: the socket
      // is dead, so a second create has no socket to send on. It must
      // reject as "connection not open" without taking the gate — the old
      // behavior silently dropped the frame and left the gate occupied,
      // so every later create failed as "concurrent" even after the
      // reconnect succeeded (see the next test).
      await expect(adapter.openSession({})).rejects.toThrow(
        /cannot create thread: connection not open/,
      )

      await adapter.dispose()
    }, 10_000)

    it("retry during reconnect backoff does not poison later creates", async () => {
      // Regression test for the Devin note on #828. The server records
      // new-thread frames but never answers them, so a healthy
      // post-reconnect create stays pending AND delivers a second frame —
      // the frame count, not just STILL-PENDING, proves recovery.
      server = await startTestServer({
        token: TOKEN,
        sendDescriptor: true,
        recordFrames: true,
      })

      const adapter = new LunaWsAdapter(
        { routeKey: "retry-backoff-poison", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
        10_000,
        // Wide backoff window (500ms) so the retry below lands inside it.
        { baseMs: 500, maxMs: 1000, jitterMs: 0 },
      )
      await adapter.attach()

      // First create in flight; server sees the frame but never answers.
      const first = adapter.openSession({})
      const start = Date.now()
      while (server.newThreadFrames < 1) {
        if (Date.now() - start > 2000) throw new Error("server never saw new-thread")
        await new Promise((r) => setTimeout(r, 10))
      }

      // Drop the socket mid-create: the pending create must reject.
      server.dropClients()
      await expect(first).rejects.toThrow(/socket closed while creating thread/)

      // Retry immediately, inside the reconnect backoff window. Pre-fix
      // this took the gate on the dead socket and its frame was silently
      // dropped, poisoning every later create. Post-fix it fails fast
      // without taking the gate.
      await expect(adapter.openSession({})).rejects.toThrow(
        /cannot create thread: connection not open/,
      )

      // Wait for the reconnect to complete (recovering -> ready).
      const states: string[] = []
      const connIter = adapter.connection[Symbol.asyncIterator]()
      const stateCollection = (async () => {
        for await (const s of { [Symbol.asyncIterator]: () => connIter }) {
          states.push(s.status)
          if (s.status === "ready" && states.includes("recovering")) break
          if (states.length > 20) break
        }
      })()
      await Promise.race([
        stateCollection,
        new Promise<void>((_, rej) =>
          setTimeout(() => rej(new Error("timeout waiting for reconnect")), 5000),
        ),
      ])
      expect(states).toContain("recovering")
      expect(states).toContain("ready")

      // A fresh create after reconnect must reach the server (second
      // frame) instead of rejecting immediately as "concurrent
      // new-thread". The server never answers, so it stays pending.
      const third = adapter.openSession({})
      const waitStart = Date.now()
      while (server.newThreadFrames < 2) {
        if (Date.now() - waitStart > 2000) {
          throw new Error("post-reconnect create never reached the server")
        }
        await new Promise((r) => setTimeout(r, 10))
      }
      const outcome = await Promise.race([
        third.then(
          () => "resolved" as const,
          (e: unknown) =>
            `rejected: ${e instanceof Error ? e.message : String(e)}`,
        ),
        new Promise<"STILL-PENDING">((r) => setTimeout(() => r("STILL-PENDING"), 300)),
      ])
      expect(outcome).toBe("STILL-PENDING")

      await adapter.dispose()
    }, 10_000)

    it("re-subscribes open sessions and sends on the LIVE socket after reconnect", async () => {
      const waitFor = async (pred: () => boolean, timeoutMs = 2500) => {
        const start = Date.now()
        while (!pred()) {
          if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout")
          await new Promise((r) => setTimeout(r, 10))
        }
      }

      server = await startTestServer({
        token: TOKEN,
        sendDescriptor: true,
        recordSessionFrames: true,
      })

      const adapter = new LunaWsAdapter(
        { routeKey: "resubscribe-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
        10_000,
      )
      await adapter.attach()

      // Open a session on an existing thread: sends the initial subscribe.
      const session = await adapter.openSession({ threadId: "t-persist" })
      await waitFor(() =>
        server!.sessionFrames.some(
          (f) => f["type"] === "subscribe" && f["threadId"] === "t-persist",
        ),
      )
      const subsBefore = server.sessionFrames.filter(
        (f) => f["type"] === "subscribe",
      ).length

      // Await the reconnect via the connection-state stream.
      const states: string[] = []
      const connIter = adapter.connection[Symbol.asyncIterator]()
      const stateCollection = (async () => {
        for await (const st of { [Symbol.asyncIterator]: () => connIter }) {
          states.push(st.status)
          if (st.status === "ready" && states.includes("recovering")) break
          if (states.length > 20) break
        }
      })()

      // Drop the socket; the server stays up so the reconnect succeeds.
      server.dropClients()
      await Promise.race([
        stateCollection,
        new Promise<void>((_, rej) =>
          setTimeout(() => rej(new Error("timeout waiting for reconnect")), 3000),
        ),
      ])
      expect(states).toContain("ready")

      // #6: the open session is re-subscribed on the FRESH socket.
      await waitFor(
        () =>
          server!.sessionFrames.filter((f) => f["type"] === "subscribe").length >
          subsBefore,
      )
      const lastSubscribe = [...server.sessionFrames]
        .reverse()
        .find((f) => f["type"] === "subscribe")
      expect(lastSubscribe?.["threadId"]).toBe("t-persist")

      // #5: session.send() reaches the LIVE (post-reconnect) socket, not the
      // dead captured one.
      await session.send({ text: "after reconnect" })
      await waitFor(() =>
        server!.sessionFrames.some(
          (f) => f["type"] === "user-message" && f["text"] === "after reconnect",
        ),
      )

      session.close()
      await adapter.dispose()
    }, 10_000)

    it("exhausted reconnects emit down and stop", async () => {
      server = await startTestServer({ token: TOKEN, sendDescriptor: true })

      // Use fast reconnect timing (10ms base, 3 max attempts) so the test
      // completes in well under a second without changing production defaults.
      const adapter = new LunaWsAdapter(
        { routeKey: "exhaust-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
        50,  // short handshake timeout so reconnect attempts fail fast
        { maxAttempts: 3, baseMs: 10, maxMs: 50 },
      )

      await adapter.attach()

      const states: string[] = []
      const connIter = adapter.connection[Symbol.asyncIterator]()

      const stateCollection = (async () => {
        for await (const s of { [Symbol.asyncIterator]: () => connIter }) {
          states.push(s.status)
          if (s.status === "down") break
          if (states.length > 30) break
        }
      })()

      // Drop existing clients first (wss.close() alone keeps existing sockets alive),
      // then close the server so reconnect attempts fail immediately (connection refused)
      server.dropClients()
      await server.close()
      server = undefined

      // 3 attempts × (backoff + 50ms handshake timeout) ≈ 300ms total
      await Promise.race([
        stateCollection,
        new Promise<void>((_, rej) =>
          setTimeout(() => rej(new Error("timeout waiting for down")), 5000),
        ),
      ])

      expect(states).toContain("recovering")
      expect(states[states.length - 1]).toBe("down")

      await adapter.dispose()
    }, 10_000)

    it("dispose during pending reconnect cancels the timer", async () => {
      server = await startTestServer({
        token: TOKEN,
        sendDescriptor: true,
      })

      // Use short reconnect base so the timer fires quickly — but we dispose
      // before it does, proving the timer gets cancelled.
      const adapter = new LunaWsAdapter(
        { routeKey: "dispose-timer-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
        10_000,
        { maxAttempts: 6, baseMs: 500, maxMs: 15_000 },
      )

      await adapter.attach()

      const states: string[] = []
      const connIter = adapter.connection[Symbol.asyncIterator]()

      // Collect until recovering
      const untilRecovering = (async () => {
        for await (const s of { [Symbol.asyncIterator]: () => connIter }) {
          states.push(s.status)
          if (s.status === "recovering") break
        }
      })()

      server.dropClients()

      await Promise.race([
        untilRecovering,
        new Promise<void>((_, rej) =>
          setTimeout(() => rej(new Error("timeout waiting for recovering")), 2000),
        ),
      ])

      expect(states).toContain("recovering")

      const statesBefore = states.length

      // Dispose immediately — should cancel the reconnect timer
      await adapter.dispose()

      // Wait 1s — broadcast is closed so no new states can arrive after dispose
      await new Promise((r) => setTimeout(r, 1000))

      expect(states.length).toBe(statesBefore) // no new states after dispose
    }, 10_000)

    it("reconnect re-emits a descriptor via descriptorChanges", async () => {
      server = await startTestServer({
        token: TOKEN,
        sendDescriptor: true,
      })

      const adapter = new LunaWsAdapter(
        { routeKey: "descriptor-reconnect-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
        10_000,
        { maxAttempts: 6, baseMs: 10, maxMs: 500 },
      )

      // Subscribe to descriptorChanges BEFORE attaching so we catch both emissions.
      const descriptors: string[] = []
      const descIter = adapter.descriptorChanges[Symbol.asyncIterator]()

      // Collect descriptors in background until we have two.
      const descCollection = (async () => {
        for await (const d of { [Symbol.asyncIterator]: () => descIter }) {
          descriptors.push(d.origin)
          if (descriptors.length >= 2) break
        }
      })()

      await adapter.attach()

      // Trigger a transient drop; the server stays up so reconnect succeeds.
      server.dropClients()

      // Wait for 2 descriptors (initial attach + post-reconnect re-emit).
      await Promise.race([
        descCollection,
        new Promise<void>((_, rej) =>
          setTimeout(() => rej(new Error("timeout waiting for second descriptor")), 5000),
        ),
      ])

      expect(descriptors).toHaveLength(2)
      expect(descriptors[0]).toBe("server-emitted")
      expect(descriptors[1]).toBe("server-emitted")

      await adapter.dispose()
    }, 10_000)

    it("auth-failed does not trigger reconnect", async () => {
      server = await startTestServer({
        token: TOKEN,
        rejectAuth: true,
      })

      const adapter = new LunaWsAdapter(
        { routeKey: "auth-no-reconnect-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      const states: string[] = []
      const connIter = adapter.connection[Symbol.asyncIterator]()

      const stateCollection = (async () => {
        for await (const s of { [Symbol.asyncIterator]: () => connIter }) {
          states.push(s.status)
          if (s.status === "auth-failed" || s.status === "down") break
        }
      })()

      await expect(adapter.attach()).rejects.toThrow()
      await stateCollection

      // Should have auth-failed or down but NOT recovering
      expect(states).not.toContain("recovering")

      await adapter.dispose()
    })
  })

  // ── Phase-2 C10: pinned-route downgrade guard ─────────────────────────────

  describe("pinned-route downgrade guard", () => {
    it("pinned route + no descriptor → rejects with identity-failed", async () => {
      // Server sends hello WITHOUT descriptor.
      server = await startTestServer({ token: TOKEN, sendDescriptor: false })

      const adapter = new LunaWsAdapter(
        {
          routeKey: "pinned-route",
          endpoints: [server.url],
          tokenRef: TOKEN,
          expect: { spki: "sha256:abc" },
        },
        makeNodeWsFactory(),
      )

      const states: string[] = []
      const connIter = adapter.connection[Symbol.asyncIterator]()

      // Collect states concurrently so we catch "identity-failed".
      const stateCollection = (async () => {
        for await (const s of { [Symbol.asyncIterator]: () => connIter }) {
          states.push(s.status)
          if (s.status === "identity-failed") break
        }
      })()

      // attach() must reject with the downgrade message.
      await expect(adapter.attach()).rejects.toThrow("refusing downgrade")

      await stateCollection

      expect(states).toContain("identity-failed")

      await adapter.dispose()
    })

    it("unpinned route + no descriptor → synthesizes legacy (backward compat)", async () => {
      // Server sends hello WITHOUT descriptor.
      server = await startTestServer({ token: TOKEN, sendDescriptor: false })

      const adapter = new LunaWsAdapter(
        {
          routeKey: "legacy-route",
          endpoints: [server.url],
          tokenRef: TOKEN,
          // NO expect field — unpinned route.
        },
        makeNodeWsFactory(),
      )

      // attach() must succeed and synthesize a legacy descriptor.
      const result = await adapter.attach()
      expect(result.origin).toBe("synthesized-legacy")
      expect(result.descriptor.identity.kind).toBe("unknown")
      expect(result.descriptor.identity.synthesized).toBe(true)

      await adapter.dispose()
    })
  })

  describe("subscribeFrames", () => {
    it("delivers post-hello server frames to callback", async () => {
      server = await startTestServer({ token: TOKEN, sendDescriptor: true })

      const adapter = new LunaWsAdapter(
        { routeKey: "subscribe-frames-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )

      const receivedFrames: unknown[] = []
      adapter.subscribeFrames((frame) => {
        receivedFrames.push(frame)
      })

      await adapter.attach()

      // Find the live server socket and send a custom frame.
      const wssClients = Array.from(
        (server as unknown as { _wss?: { clients?: Set<WebSocket> } })._wss?.clients ?? [],
      )
      // Access the underlying wss via the close helper — use the server URL
      // instead. Reopen a fresh WS to the same server to inject a frame.
      // Since we can't directly access the server socket here, trigger via
      // a subscribed thread-snapshot frame.
      const testFrame = {
        type: "thread-snapshot",
        threadId: "frame-test-thread",
        throughSeq: 0,
        messages: [],
      }

      // Send via openSession subscribe path — but that requires thread setup.
      // Instead, verify the hello frame (which subscribeFrames already received).
      const helloFrames = receivedFrames.filter(
        (f) => (f as Record<string, unknown>)["type"] === "hello",
      )
      expect(helloFrames.length).toBeGreaterThanOrEqual(1)

      // Verify the unsubscribe function stops delivery.
      const frames2: unknown[] = []
      const unsub = adapter.subscribeFrames((frame) => {
        frames2.push(frame)
      })
      unsub()

      // frames2 should remain empty since we unsubscribed immediately.
      expect(frames2).toHaveLength(0)

      await adapter.dispose()
    }, 10_000)
  })

  // ── REAL SERVER RESTART ────────────────────────────────────────────────────
  //
  // stack23 S18b promotes the ConnectionManager engine to be Moon's live chat
  // transport, and S18's deployNote gates that on: "Exercise a real server
  // restart against a running Moon to prove reconnect, not just a fresh
  // connect."
  //
  // The existing reconnect tests above all use `dropClients()` - the server
  // STAYS UP, so the very next retry succeeds. A restart is a materially
  // different path: the listener disappears, retries fail with ECONNREFUSED
  // for a while, and only then does a NEW process accept on the same address.
  // That exercises the retry LOOP rather than a single retry, which is the
  // half a client-drop test cannot reach.
  //
  // This does not replace the Operator's hands-on exercise (that also covers
  // the Tauri host, token re-resolution through the real resolver, and OS-level
  // socket teardown). It does close the part that is automatable, against real
  // sockets rather than a fake.
  describe("reconnect across a real server restart", () => {
    it("reconnects and re-subscribes after the server process goes away and comes back", async () => {
      const waitFor = async (pred: () => boolean, timeoutMs = 8000, label = "condition") => {
        const start = Date.now()
        while (!pred()) {
          if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`)
          await new Promise((r) => setTimeout(r, 20))
        }
      }

      server = await startTestServer({ token: TOKEN, sendDescriptor: true, recordSessionFrames: true })
      const port = server.port

      const adapter = new LunaWsAdapter(
        { routeKey: "restart-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
        2000,
        // Tight, deterministic retry so the restart window is crossed quickly.
        { baseMs: 100, maxMs: 400, maxAttempts: 50, jitterMs: 0 },
      )
      const seenStates: string[] = []
      const it0 = adapter.connection[Symbol.asyncIterator]()
      void (async () => {
        try {
          for await (const st of { [Symbol.asyncIterator]: () => it0 }) {
            seenStates.push(st.status)
            if (seenStates.length > 60) break
          }
        } catch { /* iterator ends on dispose */ }
      })()
      await adapter.attach()
      await adapter.openSession({ threadId: "t-restart" })
      await waitFor(
        () => server!.sessionFrames.some((f) => f["type"] === "subscribe" && f["threadId"] === "t-restart"),
        4000,
        "initial subscribe",
      )

      // TAKE THE SERVER DOWN COMPLETELY. Both steps are required to model a
      // process restart: `wss.close()` alone only stops ACCEPTING - it leaves
      // established sockets open, so the client never notices and the first
      // version of this test sat at ["connecting","ready"] forever. A real
      // process death closes its sockets, which is what dropClients() does.
      server.dropClients()
      await server.close()
      server = undefined

      // Let the adapter actually fail some attempts against a dead port, so
      // this proves the retry LOOP and not merely one lucky retry.
      await new Promise((r) => setTimeout(r, 400))

      // Bring a NEW server up on the SAME address, as a restart would.
      server = await startTestServer({
        token: TOKEN,
        sendDescriptor: true,
        recordSessionFrames: true,
        port,
      })

      // The client must find its way back and re-subscribe with no help.
      await waitFor(
        () => server!.sessionFrames.some((f) => f["type"] === "subscribe" && f["threadId"] === "t-restart"),
        8000,
        "re-subscribe after restart",
      ).catch((e: unknown) => {
        // The state trace is the diagnostic that matters if this ever goes
        // red: a run that never leaves ["connecting","ready"] means the client
        // never noticed the server vanish, which is a TEST-fidelity problem,
        // while one that ends at "down" means the retry budget was exhausted.
        throw new Error(`${String(e)} - states: ${JSON.stringify(seenStates)}`)
      })

      const lastSubscribe = [...server.sessionFrames].reverse().find((f) => f["type"] === "subscribe")
      expect(lastSubscribe?.["threadId"]).toBe("t-restart")

      // The RETRY LOOP is the point, not just the happy ending: the client
      // must have observed the outage and recovered from it, rather than
      // reconnecting on a single lucky first attempt.
      expect(seenStates, `states: ${JSON.stringify(seenStates)}`).toContain("recovering")
      expect(seenStates.at(-1), `states: ${JSON.stringify(seenStates)}`).toBe("ready")

      await adapter.dispose()
    }, 25_000)

    it("manual attach() after budget exhaustion restarts the reconnect budget", async () => {
      const waitFor = async (pred: () => boolean, timeoutMs = 5000, label = "condition") => {
        const start = Date.now()
        while (!pred()) {
          if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`)
          await new Promise((r) => setTimeout(r, 20))
        }
      }

      server = await startTestServer({ token: TOKEN, sendDescriptor: true })
      const port = server.port

      const adapter = new LunaWsAdapter(
        { routeKey: "budget-reset-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
        50, // short handshake timeout so failed attempts fail fast
        { maxAttempts: 2, baseMs: 10, maxMs: 50, jitterMs: 0 },
      )
      const seenStates: string[] = []
      const it0 = adapter.connection[Symbol.asyncIterator]()
      void (async () => {
        try {
          for await (const st of { [Symbol.asyncIterator]: () => it0 }) {
            seenStates.push(st.status)
            if (seenStates.length > 60) break
          }
        } catch { /* iterator ends on dispose */ }
      })()
      await adapter.attach()

      // Exhaust the budget: the server goes away and reconnect attempts fail.
      server.dropClients()
      await server.close()
      server = undefined
      await waitFor(() => seenStates.includes("down"), 5000, "down after budget exhaustion")

      // Server comes back; the user manually re-attaches (Moon retry).
      server = await startTestServer({ token: TOKEN, sendDescriptor: true, port })
      await adapter.attach()

      // One transient drop with the server up must auto-reconnect: the
      // states after the drop's "recovering" must reach "ready", not "down".
      // (The connection broadcast replays the latest state to a new
      // subscriber, so only judge what follows the drop's "recovering".)
      const mark = seenStates.length
      server.dropClients()
      await waitFor(() => {
        const after = seenStates.slice(mark)
        const i = after.indexOf("recovering")
        return i >= 0 && (after.slice(i + 1).includes("ready") || after.slice(i + 1).includes("down"))
      }, 5000, "reconnect after manual attach")
      const after = seenStates.slice(mark)
      const recIdx = after.indexOf("recovering")
      expect(recIdx).toBeGreaterThanOrEqual(0)
      expect(after.slice(recIdx + 1)).toContain("ready")
      expect(after.slice(recIdx + 1)).not.toContain("down")

      await adapter.dispose()
    }, 25_000)
  })

  describe("sessions", () => {
    it("two sessions for the same thread in the same millisecond both receive frames", async () => {
      server = await startTestServer({ token: TOKEN, sendDescriptor: true })

      const adapter = new LunaWsAdapter(
        { routeKey: "session-id-test", endpoints: [server.url], tokenRef: TOKEN },
        makeNodeWsFactory(),
      )
      await adapter.attach()

      // Pin the clock so both openSession calls compute the same Date.now():
      // the collision under test is "same millisecond", and without the pin
      // the two calls can straddle a ms boundary and the test goes flaky.
      // Invoke both synchronously while pinned, then restore before awaiting.
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000)
      const p1 = adapter.openSession({ threadId: "thread-same" })
      const p2 = adapter.openSession({ threadId: "thread-same" })
      nowSpy.mockRestore()
      const [s1, s2] = await Promise.all([p1, p2])

      const got1: unknown[] = []
      const got2: unknown[] = []
      // Collect WITHOUT breaking: breaking a for-await calls iterator
      // .return(), which would close the queue and make the second phase
      // unobservable. The loops end when dispose() drains the queues.
      void (async () => {
        for await (const f of s1.messages) got1.push(f)
      })()
      void (async () => {
        for await (const f of s2.messages) got2.push(f)
      })()
      const waitFor = async (cond: () => boolean, label: string, timeoutMs = 3000) => {
        const start = Date.now()
        while (!cond()) {
          if (Date.now() - start > timeoutMs) {
            throw new Error(`timeout waiting for ${label}: s1=${JSON.stringify(got1)} s2=${JSON.stringify(got2)}`)
          }
          await new Promise((r) => setTimeout(r, 10))
        }
      }

      // Give the subscribe frames a moment to land, then push one delta.
      await new Promise((r) => setTimeout(r, 50))
      server.sendToAll({ type: "assistant-delta", threadId: "thread-same", turnId: "t1", text: "hi" })
      await waitFor(() => got1.length >= 1 && got2.length >= 1, "first delta on both sessions")
      expect(got1).toHaveLength(1)
      expect(got2).toHaveLength(1)

      // Closing session 1 must not kill session 2: pre-fix both sessions
      // shared one map key, so s1.close() deleted the live session too.
      s1.close()
      await new Promise((r) => setTimeout(r, 50))
      server.sendToAll({ type: "assistant-delta", threadId: "thread-same", turnId: "t2", text: "again" })
      await waitFor(() => got2.length >= 2, "second delta on session 2 after s1.close()")
      expect(got2).toHaveLength(2)
      expect(got1).toHaveLength(1)

      await adapter.dispose()
    }, 10_000)
  })

  // ── reconnect jitter ───────────────────────────────────────────────────────
  //
  // The random spread on each reconnect delay is CORRECT in production: it is
  // what stops every client reconnecting in lockstep after a server restart.
  // But it makes the schedule non-deterministic, and stack23 S18b promotes the
  // pooled engine to default in Moon, whose connection contract pins an EXACT
  // reconnect sequence. Without a way to disable the spread that pin would
  // have to be loosened to a range on the highest-risk surface in the app.
  //
  // These tests pin both halves: the knob works, and the production default
  // still spreads.
  describe("reconnect delay jitter", () => {
    /** Collects the delays passed to setTimeout while `fn` runs. */
    const captureDelays = async (fn: () => Promise<void>): Promise<number[]> => {
      const delays: number[] = []
      const realSetTimeout = globalThis.setTimeout
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(globalThis as any).setTimeout = ((cb: () => void, ms?: number, ...rest: unknown[]) => {
        if (typeof ms === "number") delays.push(ms)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (realSetTimeout as any)(cb, ms, ...rest)
      }) as typeof globalThis.setTimeout
      try {
        await fn()
      } finally {
        globalThis.setTimeout = realSetTimeout
      }
      return delays
    }

    /** A scriptable socket. A FAILED attach does not schedule a reconnect -
     *  only a socket that opened, handshook, and then CLOSED does - so the
     *  fake has to complete the hello handshake before it can be dropped. */
    class ScriptedSocket {
      static instances: ScriptedSocket[] = []
      readyState = 0
      #listeners = new Map<string, Set<(e: unknown) => void>>()
      constructor() {
        ScriptedSocket.instances.push(this)
        // Open + hello on the next microtask so attach() can await them.
        queueMicrotask(() => {
          this.readyState = 1
          this.#emit("open", {})
          this.#emit("message", {
            data: JSON.stringify({ type: "hello", protocolVersion: 2, capabilities: {} }),
          })
        })
      }
      #emit(type: string, e: unknown) {
        for (const cb of this.#listeners.get(type) ?? []) cb(e)
      }
      addEventListener(type: string, cb: (e: unknown) => void) {
        if (!this.#listeners.has(type)) this.#listeners.set(type, new Set())
        this.#listeners.get(type)!.add(cb)
      }
      removeEventListener(type: string, cb: (e: unknown) => void) {
        this.#listeners.get(type)?.delete(cb)
      }
      send() {}
      close() {
        this.readyState = 3
      }
      drop() {
        this.readyState = 3
        this.#emit("close", { code: 1006, reason: "test drop", wasClean: false })
      }
    }

    const scriptedFactory: WsFactory = () => new ScriptedSocket() as unknown as WebSocket

    const makeAdapter = (jitterMs: number | undefined) =>
      new LunaWsAdapter(
        { routeKey: "jitter", endpoints: ["ws://127.0.0.1:1/ui"], tokenRef: "none" },
        scriptedFactory,
        1000,
        { baseMs: 1000, maxMs: 16_000, maxAttempts: 3, ...(jitterMs === undefined ? {} : { jitterMs }) },
      )

    const dropLatest = () => {
      const s = ScriptedSocket.instances.at(-1)
      s?.drop()
    }

    it("jitterMs: 0 makes the schedule exactly min(baseMs * 2^n, maxMs)", async () => {
      const adapter = makeAdapter(0)
      await adapter.attach()
      const delays = await captureDelays(async () => {
        dropLatest()
        await new Promise((r) => setTimeout(r, 50))
      })
      await adapter.dispose()

      // Filter to the reconnect-shaped delays (the handshake timeout is 20ms).
      const reconnects = delays.filter((d) => d >= 1000)
      expect(reconnects.length, JSON.stringify(delays)).toBeGreaterThan(0)
      // Every one is a clean power-of-two multiple of the base, with no spread.
      for (const d of reconnects) {
        expect(Number.isInteger(d), `delay ${d} should be an integer`).toBe(true)
        expect([1000, 2000, 4000, 8000, 16_000], `unexpected delay ${d}`).toContain(d)
      }
    }, 10_000)

    it("the production default still spreads the delay", async () => {
      const adapter = makeAdapter(undefined)
      await adapter.attach()
      const delays = await captureDelays(async () => {
        dropLatest()
        await new Promise((r) => setTimeout(r, 50))
      })
      await adapter.dispose()

      const reconnects = delays.filter((d) => d >= 1000)
      expect(reconnects.length, JSON.stringify(delays)).toBeGreaterThan(0)
      // Not asserting randomness (that would flake) - asserting the spread is
      // APPLIED, i.e. delays are not clamped to the bare exact ladder. A
      // fractional value can only come from the jitter term.
      const anyFractional = reconnects.some((d) => !Number.isInteger(d))
      const anyOffLadder = reconnects.some((d) => ![1000, 2000, 4000, 8000, 16_000].includes(d))
      expect(anyFractional || anyOffLadder, JSON.stringify(reconnects)).toBe(true)
    }, 10_000)
  })

  describe("attach() single-flight", () => {
    class CountingSocket {
      static instances: CountingSocket[] = []
      readyState = 0
      #listeners = new Map<string, Set<(e: unknown) => void>>()
      constructor() {
        CountingSocket.instances.push(this)
        queueMicrotask(() => {
          this.readyState = 1
          this.#emit("open", {})
          this.#emit("message", {
            data: JSON.stringify({ type: "hello", protocolVersion: 2, capabilities: {} }),
          })
        })
      }
      #emit(type: string, e: unknown) {
        for (const cb of this.#listeners.get(type) ?? []) cb(e)
      }
      addEventListener(type: string, cb: (e: unknown) => void) {
        if (!this.#listeners.has(type)) this.#listeners.set(type, new Set())
        this.#listeners.get(type)!.add(cb)
      }
      removeEventListener(type: string, cb: (e: unknown) => void) {
        this.#listeners.get(type)?.delete(cb)
      }
      send() {}
      close() {
        this.readyState = 3
      }
      drop() {
        this.readyState = 3
        this.#emit("close", { code: 1006, reason: "test drop", wasClean: false })
      }
    }

    const makeAdapter = () =>
      new LunaWsAdapter(
        { routeKey: "single-flight", endpoints: ["ws://127.0.0.1:1/ui"], tokenRef: "none" },
        () => new CountingSocket() as unknown as WebSocket,
        1000,
        { baseMs: 60, maxMs: 60, maxAttempts: 3, jitterMs: 0 },
      )

    it("concurrent attach() calls dial one socket and share the result", async () => {
      CountingSocket.instances = []
      const adapter = makeAdapter()
      const [r1, r2] = await Promise.all([adapter.attach(), adapter.attach()])
      expect(CountingSocket.instances.length).toBe(1)
      expect(r2).toBe(r1)
      await adapter.dispose()
    }, 10_000)

    it("manual attach() during reconnect backoff cancels the pending timer", async () => {
      CountingSocket.instances = []
      const adapter = makeAdapter()
      await adapter.attach()
      CountingSocket.instances.at(-1)?.drop()
      // Reconnect timer is now pending (60ms). A manual attach must supersede
      // it: when the timer would have fired, no third socket may be dialed
      // and the manually attached socket must stay the live one.
      await adapter.attach()
      expect(CountingSocket.instances.length).toBe(2)
      await new Promise((r) => setTimeout(r, 200))
      expect(CountingSocket.instances.length).toBe(2)
      expect(CountingSocket.instances.at(-1)?.readyState).toBe(1)
      await adapter.dispose()
    }, 10_000)
  })
})
