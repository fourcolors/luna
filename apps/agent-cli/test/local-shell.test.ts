import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  addLocalShellRoot,
  executeLocalCommand,
  isCwdWithinRoot,
  isCwdWithinRoots,
  makeLocalShellState,
  removeLocalShellRoot,
  sanitizeLocalCommandEnv,
  setLocalShellEnabled,
  setLocalShellFullAccess,
  setLocalShellRoots,
  truncateOutput,
} from "../src/chat/local-shell.js"

const baseCommandOptions = (cwd: string) => ({
  request: {
    requestId: "req-1",
    threadId: "thread-1",
    command: "printf hello",
  },
  clientId: "cli_test",
  cwd,
  timeoutMs: 2_000,
  maxOutputBytes: 64 * 1024,
  approve: async () => true,
})

const waitFor = async <T>(promise: Promise<T>, timeoutMs = 1_000): Promise<T> => {
  let timeout: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error("timed out waiting")), timeoutMs)
  })
  try {
    return await Promise.race([promise, timeoutPromise])
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
  }
}

describe("local shell state", () => {
  it("starts disabled and toggles enabled without mutating the original", () => {
    const cwd = "/tmp/luna"
    const state = makeLocalShellState({
      enabled: false,
      roots: [cwd],
      fullAccess: false,
      cwd,
      approvalMode: "prompt",
    })
    expect(state.enabled).toBe(false)
    expect(state.cwd).toBe(cwd)
    expect(state.roots).toEqual([cwd])
    expect(state.fullAccess).toBe(false)
    expect(state.approvalMode).toBe("prompt")
    expect(state.clientId).toMatch(/^cli_/)
    expect(state.platform).toBe(process.platform)

    const enabled = setLocalShellEnabled(state, true)
    expect(enabled.enabled).toBe(true)
    expect(enabled.cwd).toBe(cwd)
    expect(enabled.approvalMode).toBe("prompt")
    expect(enabled.clientId).toBe(state.clientId)
    expect(enabled.platform).toBe(state.platform)
    expect(state.enabled).toBe(false)
  })

  it("defaults cwd to the first attached root, else the launch cwd", () => {
    const state = makeLocalShellState({
      enabled: true,
      roots: ["/work/a", "/work/b"],
      fullAccess: false,
      cwd: "/launch",
      approvalMode: "prompt",
    })
    expect(state.cwd).toBe("/work/a") // first attached root wins
    expect(state.roots).toEqual(["/work/a", "/work/b"])

    // No attached roots (opt-in auto-approval): roots stays empty, cwd is the
    // launch directory, and commands will prompt per command.
    const empty = makeLocalShellState({
      enabled: true,
      roots: [],
      fullAccess: true,
      cwd: "/launch",
      approvalMode: "prompt",
    })
    expect(empty.roots).toEqual([])
    expect(empty.cwd).toBe("/launch")
    expect(empty.fullAccess).toBe(true)
  })
})

describe("local shell scope helpers", () => {
  it("isCwdWithinRoot matches a root and its descendants only", () => {
    expect(isCwdWithinRoot("/work", "/work")).toBe(true)
    expect(isCwdWithinRoot("/work/sub/dir", "/work")).toBe(true)
    expect(isCwdWithinRoot("/work/../work/x", "/work")).toBe(true) // normalized
    expect(isCwdWithinRoot("/workshop", "/work")).toBe(false) // prefix, not subtree
    expect(isCwdWithinRoot("/other", "/work")).toBe(false)
    expect(isCwdWithinRoot("/work", "/work/")).toBe(true) // trailing slash on root
    expect(isCwdWithinRoot("relative", "/work")).toBe(false) // non-absolute cwd
    expect(isCwdWithinRoot("/work", "relative")).toBe(false) // non-absolute root
  })

  it("isCwdWithinRoots is true within any root, gated by opt-in for an undefined cwd", () => {
    const roots = ["/work/a", "/work/b"]
    expect(isCwdWithinRoots(undefined, roots)).toBe(true) // default cwd = roots[0], in scope
    expect(isCwdWithinRoots(undefined, [])).toBe(false) // no root attached → not auto-approved
    expect(isCwdWithinRoots("/work/a", roots)).toBe(true)
    expect(isCwdWithinRoots("/work/b/deep", roots)).toBe(true)
    expect(isCwdWithinRoots("/work/c", roots)).toBe(false)
    expect(isCwdWithinRoots("/etc", roots)).toBe(false)
    expect(isCwdWithinRoots("/anywhere", [])).toBe(false) // no roots → nothing in scope
  })

  it("mutation helpers add/remove/dedupe roots and toggle full access immutably", () => {
    const base = makeLocalShellState({
      enabled: true,
      roots: ["/work/a"],
      fullAccess: false,
      cwd: "/launch",
      approvalMode: "prompt",
    })

    const added = addLocalShellRoot(base, "/work/b")
    expect(added.roots).toEqual(["/work/a", "/work/b"])
    expect(base.roots).toEqual(["/work/a"]) // original untouched

    // Adding a duplicate returns the same state reference (no-op).
    expect(addLocalShellRoot(added, "/work/a")).toBe(added)

    const removed = removeLocalShellRoot(added, "/work/a")
    expect(removed.roots).toEqual(["/work/b"])
    expect(removed.cwd).toBe("/work/b")

    // Removing the last root empties the auto-approve scope (opt-in model); cwd
    // falls back to the last known default.
    const emptied = removeLocalShellRoot(removed, "/work/b")
    expect(emptied.roots).toEqual([])
    expect(emptied.cwd).toBe("/work/b")

    const full = setLocalShellFullAccess(base, true)
    expect(full.fullAccess).toBe(true)
    expect(base.fullAccess).toBe(false)

    const replaced = setLocalShellRoots(base, ["/x", "/y"])
    expect(replaced.roots).toEqual(["/x", "/y"])
    expect(replaced.cwd).toBe("/x")
  })
})

describe("truncateOutput", () => {
  it("adds a byte-count marker when output is truncated", () => {
    expect(truncateOutput("abcdef", 4)).toBe("abcd\n[truncated 2 bytes]")
  })

  it("leaves output unchanged when within the limit", () => {
    expect(truncateOutput("abcd", 4)).toBe("abcd")
  })

  it("tracks omitted bytes for output larger than the retained stream buffer", async () => {
    const result = await executeLocalCommand({
      ...baseCommandOptions(process.cwd()),
      request: {
        ...baseCommandOptions(process.cwd()).request,
        command: "head -c 100000 /dev/zero | tr '\\0' a",
      },
      maxOutputBytes: 4,
    })

    expect(result.stdout).toBe("aaaa\n[truncated 99996 bytes]")
  })
})

describe("sanitizeLocalCommandEnv", () => {
  it("strips credential-shaped names beyond the token/secret needles", () => {
    expect(
      sanitizeLocalCommandEnv({
        PATH: "/bin",
        AWS_ACCESS_KEY_ID: "value",
        OPENAI_KEY: "value",
        DATABASE_URL: "value",
        REDIS_URL: "value",
        MONGODB_URI: "value",
        SENTRY_DSN: "value",
        GITHUB_PAT: "value",
        // Segment-boundary matching: these merely contain KEY/PAT letters.
        MONKEY: "banana",
        KEYBOARD_LAYOUT: "us",
        PATHFINDER: "ok",
      }),
    ).toEqual({
      PATH: "/bin",
      MONKEY: "banana",
      KEYBOARD_LAYOUT: "us",
      PATHFINDER: "ok",
    })
  })
})

describe("executeLocalCommand", () => {
  let cwd: string

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "luna-local-shell-"))
  })

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true })
  })

  it("returns denied without running the command", async () => {
    const approve = vi.fn(() => false)
    const deniedPath = join(cwd, "denied-command-ran")
    const result = await executeLocalCommand({
      ...baseCommandOptions(cwd),
      request: {
        ...baseCommandOptions(cwd).request,
        command: `touch ${deniedPath}`,
        cwd,
      },
      approve,
    })

    expect(approve).toHaveBeenCalledWith(`touch ${deniedPath}`)
    expect(result).toEqual({
      type: "local-shell-result",
      requestId: "req-1",
      threadId: "thread-1",
      clientId: "cli_test",
      approved: false,
      exitCode: null,
      stdout: "",
      stderr: "denied by user",
      durationMs: expect.any(Number),
      timedOut: false,
    })
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(existsSync(deniedPath)).toBe(false)
  })

  it("returns a denied result when approval itself fails", async () => {
    const approve = vi.fn(async () => {
      throw new Error("prompt crashed")
    })
    const result = await executeLocalCommand({
      ...baseCommandOptions(cwd),
      approve,
    })
    expect(result.approved).toBe(false)
    expect(result.exitCode).toBeNull()
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("prompt crashed")
    expect(result.timedOut).toBe(false)
  })

  it("captures stdout for successful commands", async () => {
    const result = await executeLocalCommand({
      ...baseCommandOptions(cwd),
      request: {
        ...baseCommandOptions(cwd).request,
        command: "printf hello",
        cwd,
      },
    })

    expect(result.type).toBe("local-shell-result")
    expect(result.requestId).toBe("req-1")
    expect(result.threadId).toBe("thread-1")
    expect(result.approved).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("hello")
    expect(result.stderr).toBe("")
    expect(result.timedOut).toBe(false)
  })

  it("gives stdin-reading commands EOF instead of hanging to timeout", async () => {
    const result = await executeLocalCommand({
      ...baseCommandOptions(cwd),
      request: {
        ...baseCommandOptions(cwd).request,
        command: "cat; echo done",
        cwd,
      },
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("done\n")
    expect(result.timedOut).toBe(false)
  })

  it("does not expose Luna token environment to local commands", async () => {
    const result = await executeLocalCommand({
      ...baseCommandOptions(cwd),
      request: {
        ...baseCommandOptions(cwd).request,
        command: "printf \"${LUNA_UI_WS_TOKEN:-missing}\"",
        cwd,
      },
      env: sanitizeLocalCommandEnv({
        PATH: process.env["PATH"],
        LUNA_UI_WS_TOKEN: "secret-token-value",
      }),
    })

    expect(result.approved).toBe(true)
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe("missing")
  })

  it("preserves non-zero exit codes", async () => {
    const result = await executeLocalCommand({
      ...baseCommandOptions(cwd),
      request: {
        ...baseCommandOptions(cwd).request,
        command: "printf failure >&2; exit 7",
        cwd,
      },
    })

    expect(result.approved).toBe(true)
    expect(result.exitCode).toBe(7)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe("failure")
    expect(result.timedOut).toBe(false)
  })

  it("returns timedOut and terminates long-running commands", async () => {
    const startedAt = Date.now()
    const result = await executeLocalCommand({
      ...baseCommandOptions(cwd),
      request: {
        ...baseCommandOptions(cwd).request,
        command: "sleep 2",
        cwd,
        timeoutMs: 50,
      },
    })

    expect(Date.now() - startedAt).toBeLessThan(1_500)
    expect(result.approved).toBe(true)
    expect(result.exitCode).toBeNull()
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe("")
    expect(result.timedOut).toBe(true)
  })

  it("resolves after a bounded grace period when a command traps TERM", async () => {
    const startedAt = Date.now()
    const result = await executeLocalCommand({
      ...baseCommandOptions(cwd),
      request: {
        ...baseCommandOptions(cwd).request,
        command: "trap '' TERM; sleep 10",
        cwd,
        timeoutMs: 50,
      },
    })

    expect(Date.now() - startedAt).toBeLessThan(1_500)
    expect(result.approved).toBe(true)
    expect(result.exitCode).toBeNull()
    expect(result.timedOut).toBe(true)
  })

  it("returns promptly when a background child holds stdio open", async () => {
    const startedAt = Date.now()
    try {
      const result = await executeLocalCommand({
        ...baseCommandOptions(cwd),
        request: {
          ...baseCommandOptions(cwd).request,
          // The shell exits at once, but the background sleeper inherits
          // stdio, so Node's "close" never fires. The executor must settle
          // on "exit" plus a short drain grace instead of waiting out the
          // whole timeout and reporting a false timeout (same defect class
          // #814 fixed in Rust).
          command: "(sleep 29 &)",
          cwd,
          timeoutMs: 5_000,
        },
      })

      expect(Date.now() - startedAt).toBeLessThan(3_000)
      expect(result.approved).toBe(true)
      expect(result.exitCode).toBe(0)
      expect(result.timedOut).toBe(false)
    } finally {
      // Reap the background sleeper the repro command leaves behind.
      try {
        execFileSync("pkill", ["-f", "sleep 29"])
      } catch { /* already gone */ }
    }
  })

  it("releases the stdio pipes so the process can exit after a daemonizing command", async () => {
    // A background grandchild holds the write ends of stdio open. If the
    // executor settles without destroying its read ends, the event loop
    // stays alive and the host process never exits (Devin review on #823).
    // Drive the executor in a throwaway bun process and assert it exits.
    const src = new URL("../src/chat/local-shell.ts", import.meta.url).pathname
    const script = [
      `const { executeLocalCommand } = await import(${JSON.stringify(src)})`,
      `const r = await executeLocalCommand({`,
      `  request: { requestId: "req-1", threadId: "thread-1", command: "(sleep 28 &)", cwd: ${JSON.stringify(cwd)} },`,
      `  clientId: "cli_test", cwd: ${JSON.stringify(cwd)}, timeoutMs: 5_000, maxOutputBytes: 64 * 1024,`,
      `  approve: async () => true,`,
      `})`,
      `if (r.exitCode !== 0 || r.timedOut) { console.error(JSON.stringify(r)); process.exit(1) }`,
    ].join("\n")
    try {
      execFileSync("bun", ["-e", script], { timeout: 8_000, stdio: "pipe" })
    } finally {
      // Reap the background sleeper the repro command leaves behind.
      try {
        execFileSync("pkill", ["-f", "sleep 28"])
      } catch { /* already gone */ }
    }
  }, 15_000)

  it("uses per-request cwd and timeout overrides", async () => {
    const result = await executeLocalCommand({
      request: {
        requestId: "req-2",
        threadId: "thread-2",
        command: "pwd",
        cwd: "/",
        timeoutMs: 1_000,
      },
      cwd,
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
      approve: async () => true,
    })

    expect(result.requestId).toBe("req-2")
    expect(result.threadId).toBe("thread-2")
    expect(result.stdout.trim()).toBe("/")
  })

  it("aborts an approved running command promptly", async () => {
    const controller = new AbortController()
    const startedAt = Date.now()
    const pending = executeLocalCommand({
      ...baseCommandOptions(cwd),
      request: {
        ...baseCommandOptions(cwd).request,
        command: "sleep 5",
        cwd,
      },
      signal: controller.signal,
    })

    setTimeout(() => controller.abort(), 50)
    const result = await waitFor(pending, 500)

    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(result.approved).toBe(true)
    expect(result.exitCode).toBeNull()
    expect(result.timedOut).toBe(true)
    expect(result.stderr).toContain("aborted")
  })
})
