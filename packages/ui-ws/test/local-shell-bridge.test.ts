import { describe, expect, it, vi } from "vitest"
import {
  createLocalShellBridge,
  LOCAL_SHELL_RESULT_GRACE_MS,
} from "../src/local-shell-bridge.js"
import type {
  LocalShellCapabilityFrame,
  LocalShellResultFrame,
} from "../src/protocol.js"

/** A complete capability frame. Every field below is required by the protocol. */
const cap = (
  extra: Partial<LocalShellCapabilityFrame> = {},
): LocalShellCapabilityFrame => ({
  type: "local-shell-capability",
  enabled: true,
  approvalMode: "auto",
  clientId: "cli_1",
  label: "laptop",
  sandbox: false,
  platform: "darwin",
  cwd: "/work",
  roots: ["/work"],
  fullAccess: false,
  ...extra,
})

const sandboxCap = (extra: Partial<LocalShellCapabilityFrame> = {}) =>
  cap({
    clientId: "server_sandbox",
    label: "stable",
    sandbox: true,
    platform: "linux",
    cwd: "/root/luna",
    roots: ["/root/luna"],
    ...extra,
  })

/** Owner id passed to setCapability in every test below. */
const CONN = "conn_1"

const result = (
  requestId: string,
  clientId: string,
  extra: Partial<LocalShellResultFrame> = {},
): LocalShellResultFrame => ({
  type: "local-shell-result",
  requestId,
  threadId: "thr_1",
  clientId,
  approved: true,
  exitCode: 0,
  stdout: "",
  stderr: "",
  durationMs: 1,
  timedOut: false,
  ...extra,
})

/** Pull the requestId out of whatever the bridge just sent a client. */
const sentRequestId = (sent: ReadonlyArray<unknown>, i = 0): string =>
  (sent[i] as { requestId: string }).requestId

describe("local shell bridge", () => {
  describe("coexistence", () => {
    it("lets two clients serve the same thread at once", () => {
      const bridge = createLocalShellBridge()
      const first = bridge.setCapability(cap(), () => undefined, CONN)
      const second = bridge.setCapability(
        cap({ clientId: "cli_2", label: "desktop" }),
        () => undefined,
      CONN)

      // Neither registration displaces the other: this is the whole change.
      expect(first.accepted).toBe(true)
      expect(second.accepted).toBe(true)
      expect(bridge.listTargets().map((t) => t.label)).toEqual([
        "desktop",
        "laptop",
      ])
    })

    it("refreshes a client in place when it re-registers", () => {
      const bridge = createLocalShellBridge()
      bridge.setCapability(cap({ roots: ["/old"] }), () => undefined, CONN)
      bridge.setCapability(cap({ roots: ["/new"] }), () => undefined, CONN)

      const targets = bridge.listTargets()
      expect(targets).toHaveLength(1)
      expect(targets[0]?.roots).toEqual(["/new"])
    })

    it("removes only the client that disabled itself", () => {
      const bridge = createLocalShellBridge()
      bridge.setCapability(cap(), () => undefined, CONN)
      bridge.setCapability(sandboxCap(), () => undefined, CONN)

      bridge.setCapability(cap({ enabled: false }), () => undefined, CONN)

      expect(bridge.listTargets().map((t) => t.label)).toEqual(["stable"])
    })

    it("reports each target's scope", () => {
      const bridge = createLocalShellBridge()
      bridge.setCapability(
        cap({ roots: ["/a", "/b"], fullAccess: true }),
        () => undefined,
      CONN)

      expect(bridge.listTargets()[0]).toEqual({
        label: "laptop",
        clientId: "cli_1",
        platform: "darwin",
        cwd: "/work",
        roots: ["/a", "/b"],
        fullAccess: true,
        sandbox: false,
      })
    })
  })

  describe("target selection", () => {
    it("selects a target by label, case-insensitively", async () => {
      const bridge = createLocalShellBridge()
      const toLaptop: unknown[] = []
      const toSandbox: unknown[] = []
      bridge.setCapability(cap(), (f) => toLaptop.push(f), CONN)
      bridge.setCapability(sandboxCap(), (f) => toSandbox.push(f), CONN)

      const pending = bridge.request({
        threadId: "thr_1",
        command: "hostname",
        timeoutMs: 2_000,
        target: "STABLE",
      })

      expect(toLaptop).toHaveLength(0)
      expect(toSandbox).toHaveLength(1)
      bridge.acceptResult(
        result(sentRequestId(toSandbox), "server_sandbox"),
        "server_sandbox",
      )
      expect((await pending).dispatchedTo.label).toBe("stable")
    })

    it("refuses an ambiguous case-variant target instead of picking a machine", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(cap({ label: "Mac" }), (f) => sent.push(f), CONN)
      bridge.setCapability(
        cap({ clientId: "cli_2", label: "mac" }),
        (f) => sent.push(f),
        CONN,
      )

      await expect(
        bridge.request({
          threadId: "thr_1",
          command: "hostname",
          timeoutMs: 10,
          target: "MAC",
        }),
      ).rejects.toThrow(/ambiguous/)
      expect(sent).toHaveLength(0)

      // An exact label still names one machine unambiguously.
      const pending = bridge.request({
        threadId: "thr_1",
        command: "hostname",
        timeoutMs: 2_000,
        target: "mac",
      })
      expect(sent).toHaveLength(1)
      bridge.acceptResult(result(sentRequestId(sent), "cli_2"), "cli_2")
      expect((await pending).dispatchedTo.label).toBe("mac")
    })

    it("refuses to guess when more than one target is attached", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(cap(), (f) => sent.push(f), CONN)
      bridge.setCapability(sandboxCap(), (f) => sent.push(f), CONN)

      // No implicit default. Picking for the caller is how a destructive
      // command lands on the wrong machine.
      await expect(
        bridge.request({ threadId: "thr_1", command: "rm -rf x", timeoutMs: 10 }),
      ).rejects.toThrow(/2 targets attached \(laptop, stable\); pass "target"/)
      expect(sent).toHaveLength(0)
    })

    it("refuses a target that is not attached instead of falling back", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(cap(), (f) => sent.push(f), CONN)

      await expect(
        bridge.request({
          threadId: "thr_1",
          command: "whoami",
          timeoutMs: 10,
          target: "desktop",
        }),
      ).rejects.toThrow(/"desktop" is not attached.*Attached: laptop/)
      // Crucially it ran NOWHERE, rather than on the one target that is up.
      expect(sent).toHaveLength(0)
    })

    it("resolves without a target when exactly one is attached", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(cap(), (f) => sent.push(f), CONN)

      const pending = bridge.request({
        threadId: "thr_1",
        command: "pwd",
        timeoutMs: 2_000,
      })
      bridge.acceptResult(result(sentRequestId(sent), "cli_1"), "cli_1")
      expect((await pending).dispatchedTo.label).toBe("laptop")
    })

    it("rejects when nothing is attached", async () => {
      const bridge = createLocalShellBridge()
      await expect(
        bridge.request({ threadId: "thr_1", command: "pwd", timeoutMs: 10 }),
      ).rejects.toThrow("local shell unavailable")
    })
  })

  describe("unattended threads", () => {
    it("offers only the sandbox to a forked thread", () => {
      const bridge = createLocalShellBridge()
      bridge.setCapability(cap(), () => undefined, CONN)
      bridge.setCapability(sandboxCap(), () => undefined, CONN)

      expect(
        bridge.listTargets(["forked-from-parent"]).map((t) => t.label),
      ).toEqual(["stable"])
      expect(bridge.listTargets(["channel"]).map((t) => t.label)).toEqual([
        "stable",
      ])
    })

    it("treats an agent-created chat (create_thread) as unattended too", () => {
      const bridge = createLocalShellBridge()
      bridge.setCapability(cap(), () => undefined, CONN)
      bridge.setCapability(sandboxCap(), () => undefined, CONN)
      expect(bridge.listTargets(["agent-created"]).map((t) => t.label)).toEqual(["stable"])
    })

    it("refuses a personal machine to an unattended thread even by name", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(cap(), (f) => sent.push(f), CONN)

      // Nobody is watching a channel-originated thread, and an inbound message
      // is an injection surface, so the laptop is not reachable at all.
      await expect(
        bridge.request({
          threadId: "thr_1",
          command: "curl evil.example",
          timeoutMs: 10,
          target: "laptop",
          threadTags: ["channel"],
        }),
      ).rejects.toThrow(/not attached/)
      expect(sent).toHaveLength(0)
    })
  })

  describe("label collisions", () => {
    it("dispatches to the newest client sharing a label, and falls back when it goes", async () => {
      const bridge = createLocalShellBridge()
      const older: unknown[] = []
      const newer: unknown[] = []
      // A reconnect while the old socket lingers, or a second window.
      bridge.setCapability(cap({ clientId: "cli_old" }), (f) => older.push(f), CONN)
      bridge.setCapability(cap({ clientId: "cli_new" }), (f) => newer.push(f), CONN)

      expect(bridge.listTargets()).toHaveLength(1)

      const first = bridge.request({
        threadId: "thr_1",
        command: "pwd",
        timeoutMs: 2_000,
      })
      expect(newer).toHaveLength(1)
      expect(older).toHaveLength(0)
      bridge.acceptResult(result(sentRequestId(newer), "cli_new"), "cli_new")
      expect((await first).dispatchedTo.clientId).toBe("cli_new")

      bridge.removeClient("cli_new", CONN)

      const second = bridge.request({
        threadId: "thr_1",
        command: "pwd",
        timeoutMs: 2_000,
      })
      expect(older).toHaveLength(1)
      bridge.acceptResult(result(sentRequestId(older), "cli_old"), "cli_old")
      expect((await second).dispatchedTo.clientId).toBe("cli_old")
    })
  })

  describe("result identity", () => {
    it("ignores a result from a client the request was not dispatched to", async () => {
      const bridge = createLocalShellBridge()
      const toSandbox: unknown[] = []
      bridge.setCapability(cap(), () => undefined, CONN)
      bridge.setCapability(sandboxCap(), (f) => toSandbox.push(f), CONN)

      const pending = bridge.request({
        threadId: "thr_1",
        command: "hostname",
        timeoutMs: 2_000,
        target: "stable",
      })
      const requestId = sentRequestId(toSandbox)

      // The laptop answers the sandbox's pending command. With several machines
      // attached this is the confused-deputy case; it must not resolve.
      bridge.acceptResult(result(requestId, "cli_1"), "cli_1")

      let settled = false
      void pending.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      await new Promise((r) => setTimeout(r, 20))
      expect(settled).toBe(false)

      bridge.acceptResult(
        result(requestId, "server_sandbox", { stdout: "luna-stable" }),
        "server_sandbox",
      )
      expect((await pending).result.stdout).toBe("luna-stable")
    })

    it("reports the identity that served the request", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(
        cap({ roots: ["/work", "/tmp"] }),
        (f) => sent.push(f),
      CONN)

      const pending = bridge.request({
        threadId: "thr_1",
        command: "pwd",
        timeoutMs: 2_000,
      })
      bridge.acceptResult(result(sentRequestId(sent), "cli_1"), "cli_1")

      expect((await pending).dispatchedTo).toEqual({
        clientId: "cli_1",
        label: "laptop",
        platform: "darwin",
        cwd: "/work",
        roots: ["/work", "/tmp"],
        fullAccess: false,
        sandbox: false,
      })
    })

    it("reports the request's own cwd as the effective cwd", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(sandboxCap(), (f) => sent.push(f), CONN)

      const pending = bridge.request({
        threadId: "thr_1",
        command: "pwd",
        cwd: "/root/luna/worktrees/x",
        timeoutMs: 2_000,
      })
      bridge.acceptResult(
        result(sentRequestId(sent), "server_sandbox"),
        "server_sandbox",
      )

      const { dispatchedTo } = await pending
      expect(dispatchedTo.cwd).toBe("/root/luna/worktrees/x")
      expect(dispatchedTo.sandbox).toBe(true)
    })

    it("snapshots dispatch identity so a later registration cannot rewrite it", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(sandboxCap(), (f) => sent.push(f), CONN)

      const pending = bridge.request({
        threadId: "thr_1",
        command: "hostname",
        timeoutMs: 2_000,
      })
      const requestId = sentRequestId(sent)

      // Another machine attaches while the command is still in flight.
      bridge.setCapability(cap(), () => undefined, CONN)
      expect(bridge.listTargets()).toHaveLength(2)

      bridge.acceptResult(
        result(requestId, "server_sandbox", { stdout: "luna-stable" }),
        "server_sandbox",
      )

      // The result names who it was SENT to, not who is attached now.
      const { dispatchedTo } = await pending
      expect(dispatchedTo.clientId).toBe("server_sandbox")
      expect(dispatchedTo.platform).toBe("linux")
    })
  })

  describe("result validation", () => {
    it("caps oversized stdout/stderr at the executor output limit", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(cap(), (f) => sent.push(f), CONN)
      const pending = bridge.request({
        threadId: "thr_1",
        command: "yes",
        timeoutMs: 5_000,
      })
      // Every first-party executor caps each stream at 64 KiB, but the frame
      // is client-authored JSON under a 32 MB WS ceiling: a buggy or
      // compromised client must not land megabytes in the model context.
      bridge.acceptResult(
        result(sentRequestId(sent), "cli_1", {
          stdout: "a".repeat(64 * 1024 + 1000),
          stderr: "b".repeat(64 * 1024 + 500),
        }),
        "cli_1",
      )
      const { result: settled } = await pending
      expect(settled.stdout).toBe(`${"a".repeat(64 * 1024)}\n[truncated 1000 bytes]`)
      expect(settled.stderr).toBe(`${"b".repeat(64 * 1024)}\n[truncated 500 bytes]`)
    })

    it("keeps an executor-truncated stream and its marker intact", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(cap(), (f) => sent.push(f), CONN)
      const pending = bridge.request({
        threadId: "thr_1",
        command: "yes",
        timeoutMs: 5_000,
      })
      // A full 64 KiB stream plus the executor's own truncation marker is
      // the legitimate maximum; re-truncating it would mangle the marker.
      const stdout = `${"a".repeat(64 * 1024)}\n[truncated 99996 bytes]`
      bridge.acceptResult(
        result(sentRequestId(sent), "cli_1", { stdout }),
        "cli_1",
      )
      expect((await pending).result.stdout).toBe(stdout)
    })

    it("settles a malformed result as a failure instead of passing it through", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(cap(), (f) => sent.push(f), CONN)
      const pending = bridge.request({
        threadId: "thr_1",
        command: "pwd",
        timeoutMs: 5_000,
      })
      bridge.acceptResult(
        result(sentRequestId(sent), "cli_1", {
          // Wire JSON is untyped: a non-string stdout must not reach the tool.
          stdout: 42 as unknown as string,
        }),
        "cli_1",
      )
      const { result: settled } = await pending
      expect(settled.approved).toBe(false)
      expect(settled.exitCode).toBeNull()
      expect(settled.stdout).toBe("")
      expect(settled.stderr).toMatch(/malformed local-shell-result/)
    })
  })

  describe("pending request lifecycle", () => {
    it("rejects a pending request when its client is removed", async () => {
      const bridge = createLocalShellBridge()
      bridge.setCapability(cap(), () => undefined, CONN)
      const pending = bridge.request({
        threadId: "thr_1",
        command: "sleep 5",
        timeoutMs: 5_000,
      })
      bridge.removeClient("cli_1", CONN)
      await expect(pending).rejects.toThrow("local shell client removed")
    })

    it("rejects a pending request when its client disables itself", async () => {
      const bridge = createLocalShellBridge()
      bridge.setCapability(cap(), () => undefined, CONN)
      const pending = bridge.request({
        threadId: "thr_1",
        command: "sleep 5",
        timeoutMs: 5_000,
      })
      bridge.setCapability(cap({ enabled: false }), () => undefined, CONN)
      await expect(pending).rejects.toThrow("local shell disabled")
    })

    it("leaves another client's pending request alone when one client goes", async () => {
      const bridge = createLocalShellBridge()
      const toSandbox: unknown[] = []
      bridge.setCapability(cap(), () => undefined, CONN)
      bridge.setCapability(sandboxCap(), (f) => toSandbox.push(f), CONN)

      const pending = bridge.request({
        threadId: "thr_1",
        command: "sleep 5",
        timeoutMs: 5_000,
        target: "stable",
      })
      bridge.removeClient("cli_1", CONN)

      bridge.acceptResult(
        result(sentRequestId(toSandbox), "server_sandbox", { stdout: "ok" }),
        "server_sandbox",
      )
      expect((await pending).result.stdout).toBe("ok")
    })

    it("rejects when the request times out", async () => {
      vi.useFakeTimers()
      try {
        const bridge = createLocalShellBridge()
        bridge.setCapability(cap(), () => undefined, CONN)
        const pending = bridge.request({
          threadId: "thr_1",
          command: "sleep 5",
          timeoutMs: 5,
        })
        const assertion = expect(pending).rejects.toThrow(
          "local shell request timed out",
        )
        // The bridge deadline is the command timeout plus the result grace:
        // the executor's clock starts after dispatch (transit, approval) and
        // runs past expiry (force-kill + pipe drain), so rejecting at exactly
        // timeoutMs would discard its timedOut result.
        await vi.advanceTimersByTimeAsync(5 + LOCAL_SHELL_RESULT_GRACE_MS)
        await assertion
      } finally {
        vi.useRealTimers()
      }
    })

    it("accepts a timedOut result that arrives after timeoutMs, within the grace", async () => {
      const bridge = createLocalShellBridge()
      const sent: unknown[] = []
      bridge.setCapability(cap(), (f) => sent.push(f), CONN)
      const pending = bridge.request({
        threadId: "thr_1",
        command: "sleep 5",
        timeoutMs: 20,
      })
      // Executor started after dispatch and needed its kill/drain grace, so
      // its timedOut result lands after the command timeout has elapsed.
      await new Promise((r) => setTimeout(r, 60))
      bridge.acceptResult(
        result(sentRequestId(sent), "cli_1", {
          exitCode: null,
          stdout: "partial",
          timedOut: true,
        }),
        "cli_1",
      )
      const outcome = await pending
      expect(outcome.result.timedOut).toBe(true)
      expect(outcome.result.stdout).toBe("partial")
    })
  })

  describe("stale teardown after a reconnect", () => {
    it("does not wipe the live registration when the stale connection closes", async () => {
      const bridge = createLocalShellBridge()
      const oldSend: unknown[] = []
      const newSend: unknown[] = []
      // The old connection registers cli_1 under its own owner id.
      bridge.setCapability(cap(), (f) => oldSend.push(f), "conn_old")
      // Reconnect: the CLI reuses its clientId, registering under a new owner.
      bridge.setCapability(cap(), (f) => newSend.push(f), "conn_new")
      // An in-flight request goes out on the live (new) registration.
      const pending = bridge.request({
        threadId: "thr_1",
        command: "sleep 5",
        timeoutMs: 5_000,
      })
      expect(newSend).toHaveLength(1)
      // The OLD connection's teardown runs after the new registration: no-op.
      bridge.removeClient("cli_1", "conn_old")
      // The live registration survives and the in-flight request resolves.
      expect(bridge.listTargets().map((t) => t.clientId)).toEqual(["cli_1"])
      bridge.acceptResult(
        result(sentRequestId(newSend), "cli_1", { stdout: "ok" }),
        "cli_1",
      )
      expect((await pending).result.stdout).toBe("ok")
    })

    it("rejects a request dispatched on the dead connection when the stale connection closes", async () => {
      const bridge = createLocalShellBridge()
      const oldSend: unknown[] = []
      const newSend: unknown[] = []
      bridge.setCapability(cap(), (f) => oldSend.push(f), "conn_old")
      // Dispatched over the old connection and never answered: that socket
      // is about to die, so no result can ever arrive for it.
      const pending = bridge.request({
        threadId: "thr_1",
        command: "sleep 5",
        timeoutMs: 1_000,
      })
      expect(oldSend).toHaveLength(1)
      // Reconnect under a new owner id, then the old connection tears down.
      bridge.setCapability(cap(), (f) => newSend.push(f), "conn_new")
      bridge.removeClient("cli_1", "conn_old")
      // The live registration survives, but the doomed request fails fast
      // instead of hanging until the bridge timeout misreports it as slow.
      expect(bridge.listTargets().map((t) => t.clientId)).toEqual(["cli_1"])
      await expect(pending).rejects.toThrow(
        "local shell client connection closed",
      )
    })

    it("leaves the live connection's request alone when the stale connection closes", async () => {
      const bridge = createLocalShellBridge()
      const oldSend: unknown[] = []
      const newSend: unknown[] = []
      bridge.setCapability(cap(), (f) => oldSend.push(f), "conn_old")
      const doomed = bridge.request({
        threadId: "thr_1",
        command: "sleep 5",
        timeoutMs: 1_000,
      })
      bridge.setCapability(cap(), (f) => newSend.push(f), "conn_new")
      const live = bridge.request({
        threadId: "thr_1",
        command: "pwd",
        timeoutMs: 5_000,
      })
      expect(newSend).toHaveLength(1)
      bridge.removeClient("cli_1", "conn_old")
      // Only the dead connection's request is rejected; the live one still
      // resolves when its client answers.
      await expect(doomed).rejects.toThrow(
        "local shell client connection closed",
      )
      bridge.acceptResult(
        result(sentRequestId(newSend), "cli_1", { stdout: "ok" }),
        "cli_1",
      )
      expect((await live).result.stdout).toBe("ok")
    })

    it("does not wipe the live registration when the stale connection disables", async () => {
      const bridge = createLocalShellBridge()
      const oldSend: unknown[] = []
      const newSend: unknown[] = []
      bridge.setCapability(cap(), (f) => oldSend.push(f), "conn_old")
      bridge.setCapability(cap(), (f) => newSend.push(f), "conn_new")
      const pending = bridge.request({
        threadId: "thr_1",
        command: "sleep 5",
        timeoutMs: 5_000,
      })
      expect(newSend).toHaveLength(1)
      // The OLD connection disables after the new registration: no-op.
      bridge.setCapability(cap({ enabled: false }), () => undefined, "conn_old")
      expect(bridge.listTargets().map((t) => t.clientId)).toEqual(["cli_1"])
      bridge.acceptResult(
        result(sentRequestId(newSend), "cli_1", { stdout: "ok" }),
        "cli_1",
      )
      expect((await pending).result.stdout).toBe("ok")
    })

    it("rejects the stale connection's in-flight request when it disables", async () => {
      const bridge = createLocalShellBridge()
      const oldSend: unknown[] = []
      const newSend: unknown[] = []
      bridge.setCapability(cap(), (f) => oldSend.push(f), "conn_old")
      // Dispatched over the old connection, before the reconnect.
      const doomed = bridge.request({
        threadId: "thr_1",
        command: "sleep 5",
        timeoutMs: 5_000,
      })
      expect(oldSend).toHaveLength(1)
      // Reconnect: same clientId, new owner. A request on the live
      // connection must survive the stale disable below.
      bridge.setCapability(cap(), (f) => newSend.push(f), "conn_new")
      const live = bridge.request({
        threadId: "thr_1",
        command: "pwd",
        timeoutMs: 5_000,
      })
      expect(newSend).toHaveLength(1)
      // The OLD connection disables: the live registration survives, but the
      // request dispatched over the old connection can never settle (that
      // client turned its shell off and its results are dropped), so it
      // rejects now instead of hanging to the bridge timeout.
      bridge.setCapability(cap({ enabled: false }), () => undefined, "conn_old")
      expect(bridge.listTargets().map((t) => t.clientId)).toEqual(["cli_1"])
      await expect(doomed).rejects.toThrow("local shell disabled")
      bridge.acceptResult(
        result(sentRequestId(newSend), "cli_1", { stdout: "ok" }),
        "cli_1",
      )
      expect((await live).result.stdout).toBe("ok")
    })

    it("still removes the client when the owning connection tears down", () => {
      const bridge = createLocalShellBridge()
      bridge.setCapability(cap(), () => undefined, "conn_old")
      bridge.setCapability(cap(), () => undefined, "conn_new")
      bridge.removeClient("cli_1", "conn_new")
      expect(bridge.listTargets()).toEqual([])
    })

    it("ignores removeClient for a clientId that was never registered", () => {
      const bridge = createLocalShellBridge()
      bridge.setCapability(cap(), () => undefined, CONN)
      bridge.removeClient("cli_gone", CONN)
      expect(bridge.listTargets().map((t) => t.clientId)).toEqual(["cli_1"])
    })
  })
})
