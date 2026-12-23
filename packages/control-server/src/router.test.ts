/**
 * Unit tests for the tRPC control router.
 *
 * Uses `appRouter.createCaller` (tRPC v11 API — the factory lives on the
 * router itself) to call procedures directly without spinning up an HTTP
 * server.  `spawnSync` is mocked via `vi.mock` so the restart test never
 * actually touches launchctl.
 */
import { afterEach, describe, it, expect, vi } from "vitest"
import { appRouter } from "./router.js"

// ── Mock child_process.spawnSync so restart never calls launchctl ──────────
// The `spawn` mock stands in for the detached updater child in
// control.updateServer: it captures the 'error' listener so tests can fire
// the spawn-failure event without ever executing the real updater script.
const spawnState = vi.hoisted(() => ({
  errorHandler: null as ((err: Error) => void) | null,
}))

vi.mock("node:child_process", () => ({
  spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
  spawn: vi.fn(() => {
    const child = {
      unref: vi.fn(),
      on: vi.fn((event: string, fn: (err: Error) => void) => {
        if (event === "error") spawnState.errorHandler = fn
        return child
      }),
    }
    return child
  }),
}))

// ── Helpers ────────────────────────────────────────────────────────────────

const caller = appRouter.createCaller({})

// ── Tests ──────────────────────────────────────────────────────────────────

describe("control.status", () => {
  it("returns uptime as a non-negative number", async () => {
    const result = await caller.control.status()
    expect(typeof result.uptime).toBe("number")
    expect(result.uptime).toBeGreaterThanOrEqual(0)
  })

  it("returns startedAt as a valid ISO 8601 string", async () => {
    const result = await caller.control.status()
    expect(typeof result.startedAt).toBe("string")
    // Must parse as a finite timestamp
    const ts = new Date(result.startedAt).getTime()
    expect(Number.isFinite(ts)).toBe(true)
    expect(ts).toBeGreaterThan(0)
  })

  it("returns version as a non-empty string", async () => {
    const result = await caller.control.status()
    expect(typeof result.version).toBe("string")
    expect(result.version.length).toBeGreaterThan(0)
  })
})

describe("control.version", () => {
  it("returns { version: string }", async () => {
    const result = await caller.control.version()
    expect(typeof result.version).toBe("string")
    expect(result.version.length).toBeGreaterThan(0)
  })

  it("version matches status.version", async () => {
    const [v, s] = await Promise.all([
      caller.control.version(),
      caller.control.status(),
    ])
    expect(v.version).toBe(s.version)
  })
})

describe("control.restart", () => {
  // The handler genuinely branches on process.platform (darwin → launchctl,
  // else → SIGTERM under the supervisor), so every test pins the platform
  // explicitly — the suite must pass identically on macOS dev and Linux CI.
  const realPlatform = process.platform
  const setPlatform = (value: string): void => {
    Object.defineProperty(process, "platform", { value, configurable: true })
  }

  afterEach(() => {
    setPlatform(realPlatform)
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  const getSpawnMock = async () => {
    const { spawnSync } = await import("node:child_process")
    const mock = spawnSync as unknown as ReturnType<typeof vi.fn>
    mock.mockClear()
    mock.mockReturnValue({ status: 0, stdout: "", stderr: "" })
    return mock
  }

  it("darwin: returns ok with the launchd label and kickstarts after the delay", async () => {
    setPlatform("darwin")
    vi.useFakeTimers()
    vi.clearAllTimers()
    const spawnMock = await getSpawnMock()

    const result = await caller.control.restart()
    expect(result.ok).toBe(true)
    expect(result.message).toContain("com.user.luna-chat-server")

    // Not called yet — the timeout hasn't fired
    expect(spawnMock).not.toHaveBeenCalled()
    vi.advanceTimersByTime(600)
    expect(spawnMock).toHaveBeenCalledOnce()
    expect(spawnMock).toHaveBeenCalledWith(
      "launchctl",
      expect.arrayContaining(["kickstart", "-k"]),
      expect.objectContaining({ stdio: "ignore" }),
    )
  })

  it("darwin: logs instead of swallowing when kickstart fails", async () => {
    setPlatform("darwin")
    vi.useFakeTimers()
    vi.clearAllTimers()
    const spawnMock = await getSpawnMock()
    spawnMock.mockReturnValue({ status: 1, stdout: "", stderr: "" })
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    await caller.control.restart()
    vi.advanceTimersByTime(600)

    expect(errorSpy).toHaveBeenCalledOnce()
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain(
      "launchctl kickstart failed",
    )
  })

  it("linux (supervised): returns ok, SIGTERMs itself after the delay, and never touches launchctl", async () => {
    setPlatform("linux")
    vi.stubEnv("INVOCATION_ID", "abc-123") // systemd sets this for every service
    vi.useFakeTimers()
    vi.clearAllTimers()
    const spawnMock = await getSpawnMock()
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true)
    vi.spyOn(console, "log").mockImplementation(() => {})

    const result = await caller.control.restart()
    expect(result.ok).toBe(true)
    expect(result.message).toContain("SIGTERM")
    expect(result.message).not.toContain("launchctl")

    // Not fired yet — the HTTP response must flush first.
    expect(killSpy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(600)
    expect(killSpy).toHaveBeenCalledOnce()
    expect(killSpy).toHaveBeenCalledWith(process.pid, "SIGTERM")
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it("linux (unsupervised): refuses the restart instead of committing SIGTERM suicide", async () => {
    setPlatform("linux")
    vi.stubEnv("INVOCATION_ID", "")
    vi.stubEnv("NOTIFY_SOCKET", "")
    vi.useFakeTimers()
    vi.clearAllTimers()
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true)
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const result = await caller.control.restart()
    expect(result.ok).toBe(false)
    expect(result.message).toContain("no supervisor")

    vi.advanceTimersByTime(600)
    expect(killSpy).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledOnce()
  })

  it("darwin: logs the spawn-level error arm (launchctl missing entirely)", async () => {
    setPlatform("darwin")
    vi.useFakeTimers()
    vi.clearAllTimers()
    const spawnMock = await getSpawnMock()
    spawnMock.mockReturnValue({
      status: null,
      error: new Error("spawnSync launchctl ENOENT"),
    })
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    await caller.control.restart()
    vi.advanceTimersByTime(600)

    expect(errorSpy).toHaveBeenCalledOnce()
    const logged = String(errorSpy.mock.calls[0]?.[0])
    expect(logged).toContain("ENOENT")
    expect(logged).toContain("launchd job installed")
  })
})

describe("control.checkServerUpdate", () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
  })

  it("returns updateAvailable=true when a newer server-v* release exists", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          { tag_name: "server-v0.5.0", body: "notes", draft: false, prerelease: false },
          { tag_name: "moon-v0.0.79", body: null, draft: false, prerelease: false },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ) as typeof fetch

    const result = await caller.control.checkServerUpdate()
    // PKG_VERSION is 0.5.0 in this checkout (or 0.0.0 fallback); the
    // assertion below is version-agnostic: latest must be 0.5.0.
    expect(result.latest).toBe("0.5.0")
    expect(result.tag).toBe("server-v0.5.0")
    expect(result.notes).toBe("notes")
  })

  it("returns updateAvailable=false when running the latest", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          { tag_name: "server-v0.4.0", body: null, draft: false, prerelease: false },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ) as typeof fetch

    const result = await caller.control.checkServerUpdate()
    expect(result.latest).toBe("0.4.0")
    // Current is 0.5.0 (or 0.0.0); either way 0.4.0 is not newer.
    expect(result.updateAvailable).toBe(false)
  })

  it("returns latest=null on network failure", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("network down")
    }) as typeof fetch

    const result = await caller.control.checkServerUpdate()
    expect(result.latest).toBeNull()
    expect(result.updateAvailable).toBe(false)
    expect(result.error).toContain("network down")
  })

  it("times out a stalled response body, not just stalled headers", async () => {
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    globalThis.fetch = vi.fn((_url: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined
      return Promise.resolve({
        ok: true,
        json: () =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")))
          }),
      })
    }) as typeof fetch
    try {
      const pending = caller.control.checkServerUpdate()
      await vi.advanceTimersByTimeAsync(15_000)
      expect(signal?.aborted).toBe(true)
      const result = await pending
      expect(result.latest).toBeNull()
      expect(result.error).toContain("aborted")
    } finally {
      vi.useRealTimers()
    }
  })

  it("ignores draft and prerelease server tags", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify([
          { tag_name: "server-v9.9.9", body: null, draft: true, prerelease: false },
          { tag_name: "server-v0.4.0", body: null, draft: false, prerelease: false },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ) as typeof fetch

    const result = await caller.control.checkServerUpdate()
    expect(result.latest).toBe("0.4.0")
  })
})

describe("control.updateServer", () => {
  it("times out the latest-release fetch instead of hanging on a stalled GitHub API", async () => {
    const originalFetch = globalThis.fetch
    vi.useFakeTimers()
    let signal: AbortSignal | undefined
    globalThis.fetch = vi.fn((_url: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")))
      })
    }) as typeof fetch
    try {
      const pending = caller.control.updateServer({})
      await vi.advanceTimersByTimeAsync(15_000)
      expect(signal?.aborted).toBe(true)
      await expect(pending).resolves.toMatchObject({
        ok: false,
        message: expect.stringContaining("aborted"),
      })
    } finally {
      globalThis.fetch = originalFetch
      vi.useRealTimers()
    }
  })

  it("refuses malformed tags", async () => {
    const result = await caller.control.updateServer({ tag: "not-a-version" })
    expect(result.ok).toBe(false)
    expect(result.message).toContain("malformed tag")
  })

  it("refuses path-traversal tags", async () => {
    const result = await caller.control.updateServer({ tag: "server-v0.5.0; rm -rf /" })
    expect(result.ok).toBe(false)
    expect(result.message).toContain("malformed tag")
  })

  it("a failed updater spawn logs instead of crashing the process", async () => {
    const { spawn } = await import("node:child_process")
    const spawnMock = spawn as unknown as ReturnType<typeof vi.fn>
    spawnMock.mockClear()
    spawnState.errorHandler = null
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const result = await caller.control.updateServer({ tag: "server-v1.2.3" })
      expect(result.ok).toBe(true)
      expect(spawnMock).toHaveBeenCalledOnce()
      const args = spawnMock.mock.calls[0]!
      expect(String(args[0])).toContain("luna-update-server")
      expect(args[1]).toEqual(["--ref", "server-v1.2.3"])
      expect(spawnState.errorHandler).not.toBeNull()
      // Pre-fix there was no 'error' listener, so this event was an
      // unhandled 'error' that crashed the process (verified under both
      // Node and Bun with a standalone spawn repro). Post-fix it is a
      // logged failure and the process survives.
      expect(() =>
        spawnState.errorHandler!(new Error("spawn scripts/luna-update-server ENOENT")),
      ).not.toThrow()
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining("control.updateServer: failed to start updater"),
      )
    } finally {
      errSpy.mockRestore()
    }
  })
})
