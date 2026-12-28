import { mkdtempSync, rmSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createLocalShellBridge } from "@luna/ui-ws"
import {
  attachSandboxLocalShell,
  executeSandboxLocalShellRequest,
  resolveSandboxLocalShell,
  sanitizeSandboxCommandEnv,
} from "../sandbox-local-shell.js"

describe("sandbox local shell", () => {
  const tmpDirs: string[] = []

  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "luna-sandbox-shell-"))
    tmpDirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("requires explicit container scope, marker, and dangerous env opt-in", () => {
    const home = tempDir()
    const root = tempDir()
    const markerPath = join(home, ".luna", "allow-dangerous-local-shell")
    const markerExists = (path: string): boolean => path === markerPath

    expect(resolveSandboxLocalShell({
      env: {
        LUNA_PROFILE: "dev",
        LUNA_RUNTIME_SCOPE: "incus-container",
      },
      homeDir: home,
      cwd: root,
      sandboxRoot: root,
      markerExists,
    }).enabled).toBe(false)

    expect(resolveSandboxLocalShell({
      env: {
        LUNA_PROFILE: "dev",
        LUNA_RUNTIME_SCOPE: "host",
        LUNA_DEV_DANGEROUS_AUTO_APPROVE_LOCAL_SHELL: "1",
      },
      homeDir: home,
      cwd: root,
      sandboxRoot: root,
      markerExists,
    }).enabled).toBe(false)

    expect(resolveSandboxLocalShell({
      env: {
        LUNA_PROFILE: "dev",
        LUNA_RUNTIME_SCOPE: "incus-container",
        LUNA_DEV_DANGEROUS_AUTO_APPROVE_LOCAL_SHELL: "1",
      },
      homeDir: home,
      cwd: root,
      sandboxRoot: root,
      markerExists,
    })).toMatchObject({
      enabled: true,
      profileName: "dev",
      sandboxRoot: root,
    })
  })

  it("executes requests through a server-side sandbox binding", async () => {
    const root = tempDir()
    const bridge = createLocalShellBridge()
    attachSandboxLocalShell({
      bridge,
      threadId: "thr_1",
      cwd: root,
      sandboxRoot: root,
      env: { PATH: process.env.PATH },
      timeoutMs: 1_000,
    })

    const outcome = await bridge.request({
      threadId: "thr_1",
      command: "printf sandbox-ok",
      timeoutMs: 1_000,
    })
    expect(outcome.result).toMatchObject({
      approved: true,
      exitCode: 0,
      stdout: "sandbox-ok",
    })
    // The sandbox binding identifies itself, so a command served by the
    // container is distinguishable from one served by a desktop client.
    // Registered once for the whole process, so the id carries no thread.
    expect(outcome.dispatchedTo.clientId).toBe("server_sandbox")
    expect(outcome.dispatchedTo.sandbox).toBe(true)
    expect(outcome.dispatchedTo.cwd).toBe(root)
  })

  it("denies request cwd outside the sandbox root", async () => {
    const root = tempDir()
    const outside = tempDir()

    await expect(executeSandboxLocalShellRequest({
      type: "local-shell-request",
      requestId: "req_1",
      threadId: "thr_1",
      command: "pwd",
      cwd: outside,
      timeoutMs: 1_000,
    }, {
      cwd: root,
      sandboxRoot: root,
      env: { PATH: process.env.PATH },
      timeoutMs: 1_000,
    })).resolves.toMatchObject({
      approved: false,
      stderr: "local shell cwd outside approved sandbox root",
    })
  })

  it("gives stdin-reading commands EOF instead of hanging to timeout", async () => {
    const root = tempDir()
    await expect(executeSandboxLocalShellRequest({
      type: "local-shell-request",
      requestId: "req_stdin",
      threadId: "thr_1",
      command: "cat; echo done",
      cwd: root,
      timeoutMs: 2_000,
    }, {
      cwd: root,
      sandboxRoot: root,
      env: { PATH: process.env.PATH },
      timeoutMs: 2_000,
    })).resolves.toMatchObject({
      approved: true,
      exitCode: 0,
      stdout: "done\n",
      timedOut: false,
    })
  })

  it("treats a trailing-slash sandbox root as the same root", () => {
    const home = tempDir()
    const root = tempDir()
    const markerPath = join(home, ".luna", "allow-dangerous-local-shell")
    const markerExists = (path: string): boolean => path === markerPath
    const baseEnv = {
      LUNA_PROFILE: "dev",
      LUNA_RUNTIME_SCOPE: "incus-container",
      LUNA_DEV_DANGEROUS_AUTO_APPROVE_LOCAL_SHELL: "1",
      LUNA_REPO_ROOT: `${root}/`,
    }
    // path.posix.normalize preserves a trailing slash, so the root must be
    // compared on its stripped form: a trailing slash must neither disable
    // the shell at boot nor deny requests for the root or anything under it.
    expect(resolveSandboxLocalShell({
      env: baseEnv,
      homeDir: home,
      cwd: root,
      markerExists,
    })).toMatchObject({ enabled: true, sandboxRoot: `${root}/` })

    expect(resolveSandboxLocalShell({
      env: baseEnv,
      homeDir: home,
      cwd: join(root, "sub"),
      markerExists,
    }).enabled).toBe(true)

    // A sibling-prefix path is still outside the root.
    expect(resolveSandboxLocalShell({
      env: baseEnv,
      homeDir: home,
      cwd: `${root}-evil`,
      markerExists,
    }).enabled).toBe(false)

    // Boundary cases of the strip: multiple trailing slashes, a trailing
    // slash on the cwd as well, and dot segments above the root.
    expect(resolveSandboxLocalShell({
      env: { ...baseEnv, LUNA_REPO_ROOT: `${root}//` },
      homeDir: home,
      cwd: `${root}/`,
      markerExists,
    }).enabled).toBe(true)
    expect(resolveSandboxLocalShell({
      env: baseEnv,
      homeDir: home,
      cwd: join(root, "sub", ".."),
      markerExists,
    }).enabled).toBe(true)

    // The "/" fallback in the strip is pinned: a "/" root only ever matches
    // cwd "/", never anything else (pre-existing behavior, unchanged).
    expect(resolveSandboxLocalShell({
      env: { ...baseEnv, LUNA_REPO_ROOT: "/" },
      homeDir: home,
      cwd: "/",
      markerExists,
    }).enabled).toBe(true)
    expect(resolveSandboxLocalShell({
      env: { ...baseEnv, LUNA_REPO_ROOT: "/" },
      homeDir: home,
      cwd: root,
      markerExists,
    }).enabled).toBe(false)
  })

  it("approves a request cwd under a trailing-slash sandbox root", async () => {
    const root = tempDir()
    await expect(executeSandboxLocalShellRequest({
      type: "local-shell-request",
      requestId: "req_trailing",
      threadId: "thr_1",
      command: "printf trailing-ok",
      timeoutMs: 1_000,
    }, {
      cwd: root,
      sandboxRoot: `${root}/`,
      env: { PATH: process.env.PATH },
      timeoutMs: 1_000,
    })).resolves.toMatchObject({
      approved: true,
      exitCode: 0,
      stdout: "trailing-ok",
    })
  })

  it("settles after SIGKILL even when a reparented grandchild holds stdio open", async () => {
    const root = tempDir()
    try {
      const result = await executeSandboxLocalShellRequest({
        type: "local-shell-request",
        requestId: "req_reparented",
        threadId: "thr_1",
        // setsid(1) moves the sleeper into a new session, so the
        // process-group SIGKILL cannot reach it: it keeps the stdio pipes
        // open and Node's "close" event never fires. The executor must
        // still settle the result instead of hanging the promise.
        command: "setsid sleep 20 & sleep 5",
        timeoutMs: 500,
      }, {
        cwd: root,
        sandboxRoot: root,
        env: { PATH: process.env.PATH },
        timeoutMs: 500,
      })
      expect(result).toMatchObject({ timedOut: true, exitCode: null })
    } finally {
      // Reap the setsid'd sleeper the repro command leaves behind.
      try {
        execFileSync("pkill", ["-f", "sleep 20"])
      } catch { /* already gone */ }
    }
  }, 15_000)

  it("returns promptly when a background child holds stdio open", async () => {
    const root = tempDir()
    try {
      const startedAt = Date.now()
      const result = await executeSandboxLocalShellRequest({
        type: "local-shell-request",
        requestId: "req_daemon",
        threadId: "thr_1",
        // The shell exits at once, but the background sleeper inherits stdio,
        // so Node's "close" never fires. The executor must settle on "exit"
        // plus a short drain grace instead of waiting out the whole timeout
        // and reporting a false timeout (same defect class #814 fixed in Rust).
        command: "(sleep 27 &)",
        timeoutMs: 5_000,
      }, {
        cwd: root,
        sandboxRoot: root,
        env: { PATH: process.env.PATH },
        timeoutMs: 5_000,
      })
      expect(Date.now() - startedAt).toBeLessThan(3_000)
      expect(result).toMatchObject({ approved: true, timedOut: false, exitCode: 0 })
    } finally {
      // Reap the background sleeper the repro command leaves behind.
      try {
        execFileSync("pkill", ["-f", "sleep 27"])
      } catch { /* already gone */ }
    }
  }, 15_000)

  it("releases the stdio pipes so the process can exit after a daemonizing command", async () => {
    // A background grandchild holds the write ends of stdio open. If the
    // executor settles without destroying its read ends, the event loop
    // stays alive and the host process never exits (Devin review on #823).
    // Drive the executor in a throwaway bun process and assert it exits.
    const root = tempDir()
    const src = new URL("../sandbox-local-shell.ts", import.meta.url).pathname
    const script = [
      `const { executeSandboxLocalShellRequest } = await import(${JSON.stringify(src)})`,
      `const r = await executeSandboxLocalShellRequest({`,
      `  type: "local-shell-request", requestId: "req_daemon", threadId: "thr_1",`,
      `  command: "(sleep 26 &)", cwd: ${JSON.stringify(root)}, timeoutMs: 5_000,`,
      `}, { cwd: ${JSON.stringify(root)}, sandboxRoot: ${JSON.stringify(root)}, env: { PATH: process.env.PATH }, timeoutMs: 5_000 })`,
      `if (r.exitCode !== 0 || r.timedOut) { console.error(JSON.stringify(r)); process.exit(1) }`,
    ].join("\n")
    try {
      execFileSync("bun", ["-e", script], { timeout: 8_000, stdio: "pipe" })
    } finally {
      // Reap the background sleeper the repro command leaves behind.
      try {
        execFileSync("pkill", ["-f", "sleep 26"])
      } catch { /* already gone */ }
    }
  }, 15_000)

  it("nulls exitCode when a TERM trap exits 0 after the timeout", async () => {
    const root = tempDir()
    try {
      const result = await executeSandboxLocalShellRequest({
        type: "local-shell-request",
        requestId: "req_term_trap",
        threadId: "thr_1",
        // The TERM trap exits 0 immediately on the timeout SIGTERM, well
        // inside the 250ms SIGKILL grace, so `close` settles first with
        // code 0. A timed-out result must never report a real exit code:
        // the CLI executor already nulls it in this case.
        // NOTE: the sleep duration is deliberately 47, not 30: `pkill -f`
        // matches any process whose cmdline contains the pattern, and the
        // adapter-sdk workflow-worker suite runs `sleep 30` grandchild
        // sleepers in the same vitest run - a `sleep 30` pattern here
        // would kill theirs and fail that suite's process-group tests.
        command: "trap 'exit 0' TERM; sleep 47",
        timeoutMs: 500,
      }, {
        cwd: root,
        sandboxRoot: root,
        env: { PATH: process.env.PATH },
        timeoutMs: 500,
      })
      expect(result).toMatchObject({ timedOut: true, exitCode: null })
    } finally {
      // Reap the sleeper the repro command leaves behind if the trap
      // never fires. The pattern must match only this test's sleeper:
      // see the note on the 47s duration above.
      try {
        execFileSync("pkill", ["-f", "sleep 47"])
      } catch { /* already gone */ }
    }
  }, 15_000)

  it("strips secrets from the command environment", () => {
    expect(sanitizeSandboxCommandEnv({
      PATH: "/bin",
      AWS_ACCESS_KEY_ID: "value",
      OPENAI_KEY: "value",
      DATABASE_URL: "value",
      REDIS_URL: "value",
      MONGODB_URI: "value",
      SENTRY_DSN: "value",
      GITHUB_PAT: "value",
      MONKEY: "banana",
      KEYBOARD_LAYOUT: "us",
      LUNA_UI_WS_TOKEN: "secret",
      API_KEY: "secret",
      NORMAL_VALUE: "ok",
    })).toEqual({
      PATH: "/bin",
      MONKEY: "banana",
      KEYBOARD_LAYOUT: "us",
      NORMAL_VALUE: "ok",
    })
  })
})
