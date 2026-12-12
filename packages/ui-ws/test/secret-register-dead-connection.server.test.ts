/**
 * Regression test: a detached message handler must not register a dead
 * connection as a thread's secret-entry target.
 *
 * Inbound frames run as detached fibers, not tied to the connection
 * scope. The `new-thread` case awaits `chat.createThread`, then calls
 * `registerSecretClient(summary.id)`. If the client disconnects during
 * that await, the connection finalizer that unregisters secret clients
 * has already run, so the late registration was never undone — and the
 * bridge is last-writer-wins per thread, so it could also overwrite a
 * live reconnected client's registration. `request_secret` for the
 * thread then prompted a dead socket and hung until timeout instead of
 * reporting no connected client (or reaching the live one).
 *
 * `registerSecretClient` now refuses to register unless the socket is
 * still OPEN.
 */
import { afterEach, describe, expect, it } from "vitest"
import { Context, Effect, Layer, ManagedRuntime, Stream } from "effect"
import { WebSocket } from "ws"
import { Clock, ObservabilityService, UIService } from "@luna/core"
import { ChatService } from "@luna/chat-service"
import { startUIWebSocketServer } from "../src/server.js"
import type { SecretRequestBridge } from "../src/secret-request-bridge.js"
import type { ServerFrame } from "../src/protocol.js"

const TOKEN = "test-token-1234567890" // >=16 chars

class ServerHandle extends Context.Service<
  ServerHandle,
  { readonly port: number; readonly host: string }
>()("test/ServerHandle") {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Rig {
  url: string
  events: string[]
  shutdown: () => Promise<void>
}

const startRig = async (createDelayMs: number): Promise<Rig> => {
  const events: string[] = []
  const chatStub = {
    deliveries: Stream.empty,
    subscribe: () => Stream.empty,
    snapshot: () => Effect.succeed([]),
    createThread: () =>
      Effect.gen(function* () {
        events.push("createThread:start")
        yield* Effect.sleep(`${createDelayMs} millis`)
        events.push("createThread:done")
        return { id: "t-new", model: "m" }
      }),
  } as unknown as Context.Service.Shape<typeof ChatService>

  const secretBridge: SecretRequestBridge = {
    registerClient: (threadId) => {
      events.push(`secret:register(${threadId})`)
    },
    unregisterClient: (threadId) => {
      events.push(`secret:unregister(${threadId})`)
    },
    request: () => Promise.resolve({ ok: false, message: "unused" }),
    acceptResult: () => {},
    notifyTurnComplete: () => {},
  }

  const clockL = Clock.Default
  const obsL = ObservabilityService.makeLayer({ logToConsole: false }).pipe(
    Layer.provide(clockL),
  )
  const uiL = UIService.makeLayer().pipe(
    Layer.provide(obsL),
    Layer.provide(clockL),
  )
  const baseLayer = Layer.mergeAll(uiL, obsL, clockL)
  const serverLayer = Layer.effect(
    ServerHandle,
    startUIWebSocketServer({
      port: 0,
      perConnectionCapacity: 256,
      pingIntervalMs: 0,
      chatService: chatStub,
      secretBridge,
      token: TOKEN,
    }),
  ).pipe(Layer.provide(baseLayer))
  const runtime = ManagedRuntime.make(Layer.mergeAll(serverLayer, baseLayer))
  const handle = await runtime.runPromise(ServerHandle)
  return {
    url: `ws://127.0.0.1:${handle.port}/ui`,
    events,
    shutdown: () => runtime.dispose(),
  }
}

const connect = async (url: string): Promise<WebSocket> => {
  const ws = new WebSocket(url, {
    headers: { authorization: `Bearer ${TOKEN}` },
  })
  const frames: ServerFrame[] = []
  ws.on("message", (raw) => {
    frames.push(JSON.parse(raw.toString()) as ServerFrame)
  })
  await new Promise<void>((resolve, reject) => {
    ws.on("open", () => resolve())
    ws.on("error", reject)
  })
  const deadline = Date.now() + 2000
  while (Date.now() < deadline && !frames.some((f) => f.type === "hello")) {
    await sleep(10)
  }
  return ws
}

describe("secret registration after disconnect", () => {
  let shutdown: (() => Promise<void>) | undefined
  afterEach(async () => {
    await shutdown?.()
    shutdown = undefined
  })

  it("does not register a connection that died during createThread", async () => {
    const rig = await startRig(400)
    shutdown = rig.shutdown
    const ws = await connect(rig.url)

    ws.send(JSON.stringify({ type: "new-thread" }))
    await sleep(100)
    rig.events.push("client:disconnect")
    ws.terminate()
    // Let createThread finish and the detached handler run to completion.
    await sleep(700)

    expect(rig.events).toContain("createThread:done")
    const registers = rig.events.filter((e) => e.startsWith("secret:register"))
    const unregisters = rig.events.filter((e) =>
      e.startsWith("secret:unregister"),
    )
    // No registration may survive the disconnect: either none happened,
    // or every register was matched by an unregister.
    expect(registers.length).toBeLessThanOrEqual(unregisters.length)
  })

  it("still registers a live connection on new-thread", async () => {
    const rig = await startRig(10)
    shutdown = rig.shutdown
    const ws = await connect(rig.url)

    ws.send(JSON.stringify({ type: "new-thread" }))
    await sleep(400)
    ws.close()

    expect(rig.events).toContain("secret:register(t-new)")
  })
})
