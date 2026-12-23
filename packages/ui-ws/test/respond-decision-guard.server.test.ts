/**
 * Regression test: malformed `suggested-action-respond` /
 * `fork-proposal-respond` frames must be rejected before routing.
 *
 * Both downstream handlers are `if (decision === "dismiss") {...} // else
 * accept` (suggested-actions.ts respond; chat-server.ts threadForks
 * respond), and the router used to forward `frame.decision` unvalidated.
 * A buggy client sending `decision: "dismissed"`, `"reject"`, or omitting
 * the field therefore ACCEPTED: the suggested action auto-executed, and
 * the fork proposal was claimed, a child thread created, and seeded with
 * a live agent turn — the exact opposite of the operator's intent.
 *
 * These tests pin the guard: only exactly "accept" / "dismiss" (with
 * non-empty string ids) reach the handlers.
 */
import { afterEach, describe, expect, it } from "vitest"
import { Context, Effect, Layer, ManagedRuntime, Stream } from "effect"
import { WebSocket } from "ws"
import { Clock, ObservabilityService, UIService } from "@luna/core"
import { startUIWebSocketServer } from "../src/server.js"
import type { ServerFrame } from "../src/protocol.js"

const TOKEN = "test-token-1234567890" // >=16 chars

class ServerHandle extends Context.Service<
  ServerHandle,
  { readonly port: number; readonly host: string }
>()("test/ServerHandle") {}

interface Calls {
  suggested: Array<{ threadId: string; actionId: string; decision: string }>
  fork: Array<{ threadId: string; proposalId: string; decision: string }>
}

interface Rig {
  url: string
  shutdown: () => Promise<void>
}

const startRig = async (calls: Calls): Promise<Rig> => {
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
      suggestedActions: {
        respond: (input) =>
          Effect.sync(() => {
            calls.suggested.push(input)
          }),
      },
      threadForks: {
        listPending: () => Effect.succeed([]),
        respond: (input) =>
          Effect.sync(() => {
            calls.fork.push(input)
            return { ok: true as const }
          }),
        changes: Stream.empty,
      },
      token: TOKEN,
    }),
  ).pipe(Layer.provide(baseLayer))

  const fullLayer = Layer.mergeAll(serverLayer, baseLayer)
  const runtime = ManagedRuntime.make(fullLayer)
  const handle = await runtime.runPromise(ServerHandle)
  return {
    url: `ws://127.0.0.1:${handle.port}/ui`,
    shutdown: () => runtime.dispose(),
  }
}

/** Connect, wait for hello, then send raw frames and wait a beat. */
const sendFrames = (url: string, frames: ReadonlyArray<unknown>): Promise<ServerFrame[]> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const out: ServerFrame[] = []
    const stop = setTimeout(() => {
      ws.close()
      resolve(out)
    }, 400)
    ws.on("error", (err) => {
      clearTimeout(stop)
      reject(err)
    })
    ws.on("message", (raw) => {
      try {
        out.push(JSON.parse(raw.toString()) as ServerFrame)
      } catch (e) {
        clearTimeout(stop)
        reject(e)
      }
    })
    ws.on("open", async () => {
      const deadline = Date.now() + 2000
      while (Date.now() < deadline && !out.some((f) => f.type === "hello")) {
        await new Promise((r) => setTimeout(r, 10))
      }
      for (const f of frames) ws.send(JSON.stringify(f))
    })
  })

describe("respond decision malformed-frame guard", () => {
  let shutdown: (() => Promise<void>) | undefined
  afterEach(async () => {
    await shutdown?.()
    shutdown = undefined
  })

  it("never routes junk decisions to either handler", async () => {
    const calls: Calls = { suggested: [], fork: [] }
    const rig = await startRig(calls)
    shutdown = rig.shutdown

    await sendFrames(rig.url, [
      // Typo'd dismiss: used to fall through to accept + auto-execute.
      { type: "suggested-action-respond", threadId: "t1", actionId: "a1", decision: "dismissed" },
      { type: "suggested-action-respond", threadId: "t1", actionId: "a1", decision: "reject" },
      // Missing decision.
      { type: "suggested-action-respond", threadId: "t1", actionId: "a1" },
      // Non-string ids.
      { type: "suggested-action-respond", threadId: 42, actionId: "a1", decision: "dismiss" },
      { type: "suggested-action-respond", threadId: "t1", actionId: "", decision: "dismiss" },
      // Same shapes on the fork path: used to create + seed a child thread.
      { type: "fork-proposal-respond", threadId: "t1", proposalId: "p1", decision: "dismissed" },
      { type: "fork-proposal-respond", threadId: "t1", proposalId: "p1" },
      { type: "fork-proposal-respond", threadId: "", proposalId: "p1", decision: "accept" },
    ])

    expect(calls.suggested).toHaveLength(0)
    expect(calls.fork).toHaveLength(0)
  })

  it("still routes exact accept and dismiss decisions", async () => {
    const calls: Calls = { suggested: [], fork: [] }
    const rig = await startRig(calls)
    shutdown = rig.shutdown

    await sendFrames(rig.url, [
      { type: "suggested-action-respond", threadId: "t1", actionId: "a1", decision: "dismiss" },
      { type: "suggested-action-respond", threadId: "t1", actionId: "a2", decision: "accept" },
      { type: "fork-proposal-respond", threadId: "t1", proposalId: "p1", decision: "dismiss" },
      { type: "fork-proposal-respond", threadId: "t1", proposalId: "p2", decision: "accept" },
    ])

    expect(calls.suggested).toEqual([
      { threadId: "t1", actionId: "a1", decision: "dismiss" },
      { threadId: "t1", actionId: "a2", decision: "accept" },
    ])
    expect(calls.fork).toEqual([
      { threadId: "t1", proposalId: "p1", decision: "dismiss" },
      { threadId: "t1", proposalId: "p2", decision: "accept" },
    ])
  })
})
