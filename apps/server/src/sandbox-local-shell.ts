import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, posix as pathPosix } from "node:path"
import type {
  LocalShellBridge,
  LocalShellRequestFrame,
  LocalShellResultFrame,
  SendLocalShellFrame,
} from "@luna/ui-ws"

const DEFAULT_SANDBOX_ROOT = "/root/luna"
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
const FORCE_KILL_GRACE_MS = 250
/**
 * How long the executor waits for the stdio pipes to drain after the child
 * exits before settling with what was captured. Mirrors
 * LOCAL_SHELL_DRAIN_GRACE_MS in apps/ui-moon-tauri/src-tauri/src/shell.rs
 * (#814 fixed the same defect class there): a background grandchild that
 * inherited stdio holds Node's "close" open indefinitely, so without this
 * bound a command that daemonizes waits out the whole timeout and is
 * misreported as timed out.
 */
const DRAIN_GRACE_MS = 1000
// Credential-shaped env names never reach a spawned command: its output
// lands in the transcript, so `env` must not be an exfiltration path. The
// KEY/DSN/PAT alternatives are segment-boundaried ((?:^|_)KEY(?:_|$)) so
// MONKEY and KEYBOARD_LAYOUT survive, while AWS_ACCESS_KEY_ID, OPENAI_KEY,
// SENTRY_DSN, and GITHUB_PAT are caught; the *_URL/*_URI names are the
// connection strings that routinely embed a password. Mirrored in
// apps/agent-cli/src/chat/local-shell.ts and shell.rs is_secret_env_key.
const SECRET_ENV_KEY =
  /(TOKEN|SECRET|PASSWORD|PASS|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|AUTH|COOKIE|SESSION|(?:^|_)KEY(?:_|$)|DATABASE_URL|REDIS_URL|MONGODB_URI|(?:^|_)DSN(?:_|$)|(?:^|_)PAT(?:_|$))/i

export interface SandboxLocalShellDecision {
  readonly enabled: boolean
  readonly reason: string
  readonly profileName: string
  readonly markerPath: string
  readonly sandboxRoot: string
}

export interface ResolveSandboxLocalShellOptions {
  readonly env?: Record<string, string | undefined>
  readonly homeDir?: string
  readonly cwd?: string
  readonly markerExists?: (path: string) => boolean
  readonly sandboxRoot?: string
}

export interface SandboxLocalShellOptions {
  readonly bridge: LocalShellBridge
  /** Label the agent addresses this machine by. Defaults to "sandbox". */
  readonly label?: string
  readonly cwd: string
  readonly sandboxRoot: string
  readonly env?: Record<string, string | undefined>
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  readonly clientIdPrefix?: string
}

const isTruthy = (value: string | undefined): boolean =>
  value === "1" || value === "true" || value === "yes" || value === "on"

const normalizeProfileName = (value: string | undefined): string =>
  (value?.trim() || "stable").toLowerCase()

const profileEnvPrefix = (profileName: string): string =>
  `LUNA_${profileName.toUpperCase().replace(/-/g, "_")}`

const isUnderSandboxRoot = (cwd: string, root: string): boolean => {
  if (!cwd.startsWith("/") || !root.startsWith("/")) return false
  // path.posix.normalize PRESERVES a trailing slash, so strip it (mapping the
  // filesystem root back to "/") before comparing — otherwise a root like
  // "/root/luna/" matches neither "/root/luna" nor anything under it, and the
  // sandbox shell disables itself at boot and denies every request. Mirrors
  // isCwdWithinRoot in apps/agent-cli/src/chat/local-shell.ts.
  const strip = (p: string): string => pathPosix.normalize(p).replace(/\/+$/, "") || "/"
  const normalizedCwd = strip(cwd)
  const normalizedRoot = strip(root)
  return normalizedCwd === normalizedRoot
    || normalizedCwd.startsWith(`${normalizedRoot}/`)
}

export const resolveSandboxLocalShell = (
  options: ResolveSandboxLocalShellOptions = {},
): SandboxLocalShellDecision => {
  const env = options.env ?? process.env
  const home = options.homeDir ?? homedir()
  const cwd = options.cwd ?? process.cwd()
  const sandboxRoot = options.sandboxRoot ?? env["LUNA_REPO_ROOT"] ?? DEFAULT_SANDBOX_ROOT
  const profileName = normalizeProfileName(env["LUNA_PROFILE"])
  const profilePrefix = profileEnvPrefix(profileName)
  const markerPath = join(home, ".luna", "allow-dangerous-local-shell")
  const markerExists = options.markerExists ?? existsSync
  const requested =
    isTruthy(env[`${profilePrefix}_DANGEROUS_AUTO_APPROVE_LOCAL_SHELL`]) ||
    isTruthy(env["LUNA_DANGEROUS_AUTO_APPROVE_LOCAL_SHELL"]) ||
    isTruthy(env["LUNA_SANDBOX_LOCAL_SHELL"])

  if (!requested) {
    return {
      enabled: false,
      reason: "sandbox local shell not requested",
      profileName,
      markerPath,
      sandboxRoot,
    }
  }
  if (env["LUNA_RUNTIME_SCOPE"] !== "incus-container") {
    return {
      enabled: false,
      reason: "LUNA_RUNTIME_SCOPE is not incus-container",
      profileName,
      markerPath,
      sandboxRoot,
    }
  }
  if (!markerExists(markerPath)) {
    return {
      enabled: false,
      reason: "dangerous local shell marker is missing",
      profileName,
      markerPath,
      sandboxRoot,
    }
  }
  if (!isUnderSandboxRoot(cwd, sandboxRoot)) {
    return {
      enabled: false,
      reason: `cwd is outside ${sandboxRoot}`,
      profileName,
      markerPath,
      sandboxRoot,
    }
  }

  return {
    enabled: true,
    reason: "enabled",
    profileName,
    markerPath,
    sandboxRoot,
  }
}

export const sanitizeSandboxCommandEnv = (
  env: Record<string, string | undefined>,
): NodeJS.ProcessEnv => {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (SECRET_ENV_KEY.test(key)) continue
    sanitized[key] = value
  }
  return sanitized
}

class BoundedOutputBuffer {
  private readonly chunks: Buffer[] = []
  private retainedBytes = 0
  private omittedBytes = 0

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer | string): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    const remaining = this.maxBytes - this.retainedBytes
    if (remaining <= 0) {
      this.omittedBytes += buffer.byteLength
      return
    }
    if (buffer.byteLength <= remaining) {
      this.chunks.push(buffer)
      this.retainedBytes += buffer.byteLength
      return
    }
    this.chunks.push(buffer.subarray(0, remaining))
    this.retainedBytes += remaining
    this.omittedBytes += buffer.byteLength - remaining
  }

  toString(): string {
    const output = Buffer.concat(this.chunks).toString("utf8")
    if (this.omittedBytes === 0) return output
    return `${output}\n[truncated ${this.omittedBytes} bytes]`
  }
}

const signalChild = (
  pid: number | undefined,
  signal: NodeJS.Signals,
): void => {
  if (pid === undefined) return
  try {
    if (process.platform === "win32") {
      process.kill(pid, signal)
    } else {
      process.kill(-pid, signal)
    }
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      /* already exited */
    }
  }
}

/**
 * A result before the responder's identity is stamped on. `clientId` is added
 * by the one place that knows it, so the executor cannot claim to be somebody
 * else and the field can never be silently omitted.
 */
type SandboxResult = Omit<LocalShellResultFrame, "clientId">

const deniedResult = (
  request: LocalShellRequestFrame,
  stderr: string,
  startedAt: number,
): SandboxResult => ({
  type: "local-shell-result",
  requestId: request.requestId,
  threadId: request.threadId,
  approved: false,
  exitCode: null,
  stdout: "",
  stderr,
  durationMs: Date.now() - startedAt,
  timedOut: false,
})

export const executeSandboxLocalShellRequest = async (
  request: LocalShellRequestFrame,
  options: Omit<SandboxLocalShellOptions, "bridge">,
): Promise<SandboxResult> => {
  const startedAt = Date.now()
  const cwd = request.cwd ?? options.cwd
  const timeoutMs = request.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES

  if (!isUnderSandboxRoot(cwd, options.sandboxRoot)) {
    return deniedResult(
      request,
      "local shell cwd outside approved sandbox root",
      startedAt,
    )
  }

  return await new Promise<SandboxResult>((resolve) => {
    const child = spawn(request.command, {
      shell: true,
      cwd,
      env: sanitizeSandboxCommandEnv(options.env ?? process.env),
      detached: process.platform !== "win32",
      // No stdin channel exists in the protocol; an open pipe would make
      // stdin-reading commands (cat, grep with no file) hang to timeout.
      // Mirrors Stdio::null() in the Rust executor (shell.rs).
      stdio: ["ignore", "pipe", "pipe"],
    })

    const stdout = new BoundedOutputBuffer(maxOutputBytes)
    const stderr = new BoundedOutputBuffer(maxOutputBytes)
    let timedOut = false
    let settled = false
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined
    let drainTimer: ReturnType<typeof setTimeout> | undefined

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer)
      if (drainTimer !== undefined) clearTimeout(drainTimer)
      timeoutTimer = undefined
      forceKillTimer = undefined
      drainTimer = undefined
    }

    const finish = (exitCode: number | null): void => {
      if (settled) return
      settled = true
      clearTimers()
      // Release the stdio pipes: a background grandchild may still hold the
      // write ends open, so without this the read handles and their `data`
      // listeners stay active after the result returns (accumulating handles
      // on the server, and keeping a CLI event loop alive). On the normal
      // `close` path the pipes are already closed, so this is a no-op.
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve({
        type: "local-shell-result",
        requestId: request.requestId,
        threadId: request.threadId,
        approved: true,
        // A timed-out run has no meaningful exit code: the child may have
        // exited 0 via a TERM trap after the timeout fired, so null it
        // (mirrors the CLI executor) instead of reporting a contradiction.
        exitCode: timedOut ? null : exitCode,
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        durationMs: Date.now() - startedAt,
        timedOut,
      })
    }

    child.stdout?.on("data", (chunk) => stdout.append(chunk))
    child.stderr?.on("data", (chunk) => stderr.append(chunk))
    child.on("error", (error) => {
      stderr.append(error instanceof Error ? error.message : String(error))
      finish(null)
    })
    child.on("exit", (code) => {
      if (settled) return
      // The child is gone, but "close" waits for the stdio pipes to drain:
      // a background grandchild that inherited them holds "close" open
      // indefinitely. Give the pipes a short grace for in-flight bytes to
      // land, then settle with the exit code and what was captured. The
      // timeout must not fire during the grace and misreport this as a
      // timeout, so disarm it here; the drain timer below bounds the wait.
      // (If the timeout already fired, forceKillTimer still settles first.)
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      timeoutTimer = undefined
      drainTimer = setTimeout(() => {
        if (settled) return
        stderr.append(
          "\n[local shell output may be cut short: a background process still holds stdio open]",
        )
        finish(code)
      }, DRAIN_GRACE_MS)
    })
    child.on("close", (code) => finish(code))

    timeoutTimer = setTimeout(() => {
      timedOut = true
      signalChild(child.pid, "SIGTERM")
      forceKillTimer = setTimeout(() => {
        signalChild(child.pid, "SIGKILL")
        // The process group is dead, but "close" may never fire when a
        // reparented grandchild (e.g. setsid) still holds the stdio pipes
        // open. Settle here like the CLI executor does; the settled guard
        // makes a later "close" a no-op.
        finish(null)
      }, FORCE_KILL_GRACE_MS)
    }, timeoutMs)
  })
}

/**
 * Register the server's own container shell ONCE, for every thread.
 *
 * It used to be attached per thread and re-attached whenever another client
 * let go, because the bridge held a single slot per thread. Bindings coexist
 * now, so there is one registration for the life of the process: no per-thread
 * clientId, no reattach closures, and no map that grew one dead entry per
 * thread that had ever existed.
 */
export const attachSandboxLocalShell = (
  options: SandboxLocalShellOptions,
): void => {
  const label = options.label ?? "sandbox"
  const clientId = options.clientIdPrefix ?? "server_sandbox"
  const send: SendLocalShellFrame = (frame) => {
    if (frame.type !== "local-shell-request") return
    void executeSandboxLocalShellRequest(frame, options)
      .then((result) => options.bridge.acceptResult({ ...result, clientId }, clientId))
      .catch((error) => {
        options.bridge.acceptResult(
          {
            type: "local-shell-result",
            requestId: frame.requestId,
            threadId: frame.threadId,
            clientId,
            approved: true,
            exitCode: null,
            stdout: "",
            stderr: error instanceof Error ? error.message : String(error),
            durationMs: 0,
            timedOut: false,
          },
          clientId,
        )
      })
  }

  options.bridge.setCapability(
    {
      type: "local-shell-capability",
      // No threadId: this client serves every thread, which is what makes it
      // reachable from background jobs and from threads nobody has opened.
      enabled: true,
      approvalMode: "auto",
      sandbox: true,
      label,
      clientId,
      platform: process.platform,
      cwd: options.cwd,
      roots: [options.sandboxRoot],
      fullAccess: false,
    },
    send,
    // Stable owner id: one registration for the life of the process, no
    // reconnect race (the guard only matters for connection-scoped clients).
    "sandbox",
  )
}
