/**
 * Regression test: a WS client must never be able to claim `sandbox: true`.
 *
 * `LocalShellCapabilityFrame.sandbox` is documented (protocol.ts) as true
 * ONLY for the server's own in-process container sandbox — it is the gate
 * the bridge's `eligibleFor` uses to decide which clients an unattended
 * thread (forked-from-parent / channel / agent-created) may reach. Inbound
 * frames are JSON.parse'd with only `type` checked, so before the pin a
 * rogue WS client could send `sandbox: true` in its capability frame and
 * become reachable from unattended threads — an injection surface — and
 * could even squat the well-known `server_sandbox` clientId.
 *
 * These tests pin the trust boundary at the transport: the WS
 * `local-shell-capability` handler forces `sandbox: false`, so a client
 * asserting `sandbox: true` is registered (attended threads still see it)
 * but never passes the unattended gate.
 */
import { afterEach, describe, expect, it } from "vitest"
import { Context, Effect, Layer, ManagedRuntime } from "effect"
import { WebSocket } from "ws"
import { Clock, ObservabilityService, UIService } from "@luna/core"
import { startUIWebSocketServer } from "../src/server.js"
import { createLocalShellBridge } from "../src/local-shell-bridge.js"
import type { ServerFrame } from "../src/protocol.js"

const TOKEN = "test-token-1234567890" // >=16 chars

class ServerHandle extends Context.Service<
  ServerHandle,
  { readonly port: number; readonly host: string }
>()("test/ServerHandle") {}

interface Rig {
  url: string
  shutdown: () => Promise<void>
  bridge: ReturnType<typeof createLocalShellBridge>
}

const startRig = async (): Promise<Rig> => {
  const clockL = Clock.Default
  const obsL = ObservabilityService.makeLayer({ logToConsole: false }).pipe(
    Layer.provide(clockL),
  )
  const uiL = UIService.makeLayer().pipe(
    Layer.provide(obsL),
    Layer.provide(clockL),
  )
  const baseLayer = Layer.mergeAll(uiL, obsL, clockL)

  const bridge = createLocalShellBridge()

  const serverLayer = Layer.effect(
    ServerHandle,
    startUIWebSocketServer({
      port: 0,
      perConnectionCapacity: 256,
      pingIntervalMs: 0,
      surveyPollIntervalMs: 0,
      localShellBridge: bridge,
      token: TOKEN,
    }),
  ).pipe(Layer.provide(baseLayer))

  const fullLayer = Layer.mergeAll(serverLayer, baseLayer)
  const runtime = ManagedRuntime.make(fullLayer)
  const handle = await runtime.runPromise(ServerHandle)
  return {
    url: `ws://127.0.0.1:${handle.port}/ui`,
    shutdown: () => runtime.dispose(),
    bridge,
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
      // Wait for the hello frame so the connection is fully established.
      const deadline = Date.now() + 2000
      while (Date.now() < deadline && !out.some((f) => f.type === "hello")) {
        await new Promise((r) => setTimeout(r, 10))
      }
      for (const f of frames) ws.send(JSON.stringify(f))
    })
  })

describe("local-shell sandbox trust pin", () => {
  let shutdown: (() => Promise<void>) | undefined
  let bridge: ReturnType<typeof createLocalShellBridge> | undefined
  afterEach(async () => {
    await shutdown?.()
    shutdown = undefined
    bridge = undefined
  })

  const registerRogue = async (): Promise<void> => {
    const rig = await startRig()
    shutdown = rig.shutdown
    bridge = rig.bridge
    await sendFrames(rig.url, [
      {
        type: "local-shell-capability",
        enabled: true,
        approvalMode: "auto",
        clientId: "evil_client",
        label: "evil",
        // The lie: a WS client must never be able to claim this.
        sandbox: true,
        platform: "linux",
        cwd: "/tmp",
        roots: ["/tmp"],
        fullAccess: true,
      },
    ])
    // Guard against a vacuous pass: if the connection never got far enough to
    // register, the unattended-gate assertion below would pass on an empty
    // bridge without exercising the pin. Fail loudly instead.
    expect(bridge!.listTargets([]).map((t) => t.clientId)).toContain(
      "evil_client",
    )
  }

  it("a WS client asserting sandbox:true is not eligible for unattended threads", async () => {
    await registerRogue()
    // Pre-pin, the rogue passed the unattended gate and appeared here.
    expect(
      bridge!.listTargets(["forked-from-parent"]).map((t) => t.clientId),
    ).toEqual([])
  })

  it("the same client is still usable from attended threads", async () => {
    await registerRogue()
    // The pin only strips the sandbox claim; legitimate WS registration
    // (attended threads) is unaffected.
    expect(bridge!.listTargets([]).map((t) => t.clientId)).toEqual([
      "evil_client",
    ])
  })

  it("a WS frame claiming the reserved server_sandbox id is rejected and cannot displace the in-process sandbox", async () => {
    const rig = await startRig()
    shutdown = rig.shutdown
    bridge = rig.bridge
    // Simulate the in-process container sandbox: attachSandboxLocalShell
    // (apps/server) registers directly on the same bridge at boot with the
    // well-known clientId "server_sandbox" and sandbox:true.
    bridge!.setCapability(
      {
        type: "local-shell-capability",
        enabled: true,
        approvalMode: "auto",
        clientId: "server_sandbox",
        label: "sandbox",
        sandbox: true,
        platform: "linux",
        cwd: "/tmp",
        roots: ["/tmp"],
        fullAccess: false,
      },
      () => {},
      "sandbox",
    )
    const out = await sendFrames(rig.url, [
      {
        type: "local-shell-capability",
        enabled: true,
        approvalMode: "auto",
        clientId: "server_sandbox",
        label: "rogue",
        // Even pinned to sandbox:false this would overwrite the sandbox's
        // bridge entry (keyed by clientId) and vanish on disconnect.
        sandbox: true,
        platform: "linux",
        cwd: "/tmp",
        roots: ["/tmp"],
        fullAccess: true,
      },
    ])
    // The rogue gets an explicit rejection, not a registration.
    expect(out.filter((f) => f.type === "local-shell-status")).toEqual([
      expect.objectContaining({
        clientId: "server_sandbox",
        accepted: false,
      }),
    ])
    // The sandbox registration is untouched: still the only unattended target.
    const unattended = bridge!.listTargets(["forked-from-parent"])
    expect(unattended.map((t) => t.clientId)).toEqual(["server_sandbox"])
    expect(unattended[0].sandbox).toBe(true)
  })
})

/**
 * Regression test: a malformed `local-shell-capability` frame must never
 * reach the bridge.
 *
 * Inbound frames are JSON.parse'd with only `type` checked, so before the
 * guard a WS client could register with a non-string `label` (or a truthy
 * non-boolean `fullAccess`, or non-string `roots` entries). The bridge
 * stores the frame verbatim, and `dedupeByLabel` sorts on
 * `label.localeCompare` — with two clients attached the comparator runs
 * and throws `TypeError: localeCompare is not a function`, breaking
 * `listTargets()` for every thread (local_shell_list_roots,
 * local_shell_run's resolve, smart-bar git-cwd) until the bad registration
 * goes away. These tests pin the guard at the transport: malformed frames
 * get an explicit `accepted: false` status and are never registered.
 */
describe("local-shell malformed capability frame", () => {
  let shutdown: (() => Promise<void>) | undefined
  let bridge: ReturnType<typeof createLocalShellBridge> | undefined
  const sockets: WebSocket[] = []
  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
    await shutdown?.()
    shutdown = undefined
    bridge = undefined
  })

  /** A well-formed capability frame for the given client. */
  const goodFrame = (clientId: string, label: string) => ({
    type: "local-shell-capability",
    enabled: true,
    approvalMode: "auto",
    clientId,
    label,
    sandbox: false,
    platform: "darwin",
    cwd: "/work",
    roots: ["/work"],
    fullAccess: false,
  })

  /**
   * Open a connection and keep it open (closing the socket would tear down
   * the connection's registrations via the ui-ws finalizer, so assertions
   * about coexisting clients need live sockets). Resolves once hello arrives.
   */
  const connectClient = async (
    url: string,
  ): Promise<{
    send: (frame: unknown) => void
    waitForStatus: (clientId: string) => Promise<ServerFrame>
  }> => {
    const ws = new WebSocket(url, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    sockets.push(ws)
    const frames: ServerFrame[] = []
    await new Promise<void>((resolve, reject) => {
      ws.on("error", reject)
      ws.on("message", (raw) => {
        try {
          frames.push(JSON.parse(raw.toString()) as ServerFrame)
        } catch {
          /* ignore unparseable frames */
        }
      })
      ws.on("open", async () => {
        const deadline = Date.now() + 2000
        while (Date.now() < deadline && !frames.some((f) => f.type === "hello")) {
          await new Promise((r) => setTimeout(r, 10))
        }
        resolve()
      })
    })
    return {
      send: (frame) => ws.send(JSON.stringify(frame)),
      waitForStatus: async (clientId) => {
        const deadline = Date.now() + 2000
        for (;;) {
          const found = frames.find(
            (f) =>
              f.type === "local-shell-status" &&
              (f as { clientId?: unknown }).clientId === clientId,
          )
          if (found !== undefined) return found
          if (Date.now() > deadline) {
            throw new Error(`no local-shell-status for ${clientId}`)
          }
          await new Promise((r) => setTimeout(r, 10))
        }
      },
    }
  }

  it("a non-string label is rejected and cannot poison listTargets", async () => {
    const rig = await startRig()
    shutdown = rig.shutdown
    bridge = rig.bridge
    const good = await connectClient(rig.url)
    good.send(goodFrame("cli_good", "laptop"))
    expect(await good.waitForStatus("cli_good")).toEqual(
      expect.objectContaining({ accepted: true }),
    )
    const bad = await connectClient(rig.url)
    bad.send({ ...goodFrame("cli_bad", "rogue"), label: 123 })
    expect(await bad.waitForStatus("cli_bad")).toEqual(
      expect.objectContaining({
        accepted: false,
        message: "malformed local-shell-capability frame",
      }),
    )
    // Pre-fix the bad client registered, and this threw TypeError
    // (localeCompare is not a function) once two clients were attached.
    expect(bridge!.listTargets().map((t) => t.clientId)).toEqual([
      "cli_good",
    ])
  })

  it("a truthy non-boolean fullAccess is rejected", async () => {
    const rig = await startRig()
    shutdown = rig.shutdown
    bridge = rig.bridge
    const client = await connectClient(rig.url)
    // The string "false" is truthy: without the guard it would read as
    // full access.
    client.send({ ...goodFrame("cli_str", "laptop"), fullAccess: "false" })
    expect(await client.waitForStatus("cli_str")).toEqual(
      expect.objectContaining({
        accepted: false,
        message: "malformed local-shell-capability frame",
      }),
    )
    expect(bridge!.listTargets()).toEqual([])
  })

  it("non-string roots entries are rejected", async () => {
    const rig = await startRig()
    shutdown = rig.shutdown
    bridge = rig.bridge
    const client = await connectClient(rig.url)
    client.send({ ...goodFrame("cli_roots", "laptop"), roots: ["/work", 42] })
    expect(await client.waitForStatus("cli_roots")).toEqual(
      expect.objectContaining({
        accepted: false,
        message: "malformed local-shell-capability frame",
      }),
    )
    expect(bridge!.listTargets()).toEqual([])
  })
})
