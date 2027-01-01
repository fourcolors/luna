import { randomUUID } from "node:crypto"
import type {
  LocalShellCapabilityFrame,
  LocalShellRequestFrame,
  LocalShellResultFrame,
  LocalShellStatusFrame,
} from "./protocol.js"

export type SendLocalShellFrame = (
  frame: LocalShellRequestFrame | LocalShellStatusFrame,
) => void

/**
 * Thread tags that mark a thread as UNATTENDED — nobody is watching it in a UI.
 * A non-sandbox client (a desktop/CLI shell on someone's actual machine) is
 * never resolvable from these, because an inbound channel message is an
 * injection surface, and a forked child or an agent-created chat
 * (create_thread) runs its first turn without anyone present.
 *
 * The single source of truth: local-shell-tools reads this list too. The
 * strings match FORK_CHILD_TAG / AGENT_CREATED_TAG in @luna/thread-tools
 * (thread-tools test pins that).
 */
export const UNATTENDED_THREAD_TAGS: ReadonlyArray<string> = [
  "forked-from-parent",
  "channel",
  "agent-created",
]

const isUnattended = (tags: ReadonlyArray<string> | undefined): boolean =>
  (tags ?? []).some((t) => UNATTENDED_THREAD_TAGS.includes(t))

/**
 * Slack added to the bridge's own rejection deadline beyond the command
 * timeout sent to the executor. The executor's clock starts later than the
 * bridge's (frame transit, plus the CLI's approval prompt, which is awaited
 * before its execution timer is armed) and runs past expiry (SIGTERM, the
 * 250ms force-kill grace, up to 1s of pipe drain). Arming the bridge timer
 * for exactly `timeoutMs` therefore rejects essentially every command that
 * hits its timeout before the executor's `timedOut: true` result (with the
 * captured partial output) can arrive, and rejects prompt-mode commands
 * whose approval merely took a while — after which the approved command
 * still runs, unseen, and its result is dropped. The bridge deadline is a
 * liveness bound for a client that never answers, not the command timeout;
 * disconnect/disable already reject in-flight requests immediately.
 */
export const LOCAL_SHELL_RESULT_GRACE_MS = 30_000

/**
 * Per-stream byte cap applied to result frames at the bridge. Every
 * first-party executor already caps stdout/stderr at 64 KiB (CLI, sandbox,
 * Moon shell.rs), but the result frame is client-authored JSON under the
 * WS layer's 32 MB ceiling, and the tool returns both streams verbatim into
 * the model context. The bridge is the last server-side point that can
 * enforce the bound the executors promise.
 */
export const LOCAL_SHELL_MAX_RESULT_STREAM_BYTES = 64 * 1024

/**
 * Slack past the cap for an executor's own "\n[truncated N bytes]" marker,
 * which rides on top of a full 64 KiB stream. Without it the bridge would
 * re-truncate every legitimately truncated result and mangle the marker.
 */
const RESULT_STREAM_MARKER_SLACK_BYTES = 64

const capResultStream = (value: string): string => {
  const buffer = Buffer.from(value, "utf8")
  if (
    buffer.byteLength <=
    LOCAL_SHELL_MAX_RESULT_STREAM_BYTES + RESULT_STREAM_MARKER_SLACK_BYTES
  ) {
    return value
  }
  const omitted = buffer.byteLength - LOCAL_SHELL_MAX_RESULT_STREAM_BYTES
  const kept = buffer
    .subarray(0, LOCAL_SHELL_MAX_RESULT_STREAM_BYTES)
    .toString("utf8")
  return `${kept}\n[truncated ${omitted} bytes]`
}

/**
 * Runtime shape check for a result frame. The wire type is a bare cast of
 * client JSON, so a buggy client can send a numeric stdout or a string
 * exitCode straight through to the tool result. Mirrors the capability
 * frame guard in server.ts.
 */
const isWellFormedResult = (frame: LocalShellResultFrame): boolean =>
  typeof frame.approved === "boolean" &&
  typeof frame.timedOut === "boolean" &&
  (frame.exitCode === null ||
    (typeof frame.exitCode === "number" && Number.isFinite(frame.exitCode))) &&
  typeof frame.stdout === "string" &&
  typeof frame.stderr === "string" &&
  typeof frame.durationMs === "number" &&
  Number.isFinite(frame.durationMs) &&
  frame.durationMs >= 0

interface RegisteredClient {
  readonly capability: LocalShellCapabilityFrame
  readonly send: SendLocalShellFrame
  /** Monotonic registration order: the newest live client wins a label collision. */
  readonly seq: number
  /**
   * Per-connection owner id (the connection's `secretConnId`, or a stable id
   * for the in-process sandbox). Only the connection that holds the CURRENT
   * registration may remove it — a stale connection closing after a reconnect
   * (same clientId, newer registration already live) must not wipe the live
   * one. Mirrors SecretRequestBridge's connId guard.
   */
  readonly connId: string
}

/**
 * Who actually ran a command. Snapshotted at DISPATCH time, not at result
 * time: a client can register or drop while a request is in flight, and a
 * result that named the *current* resolution rather than the one it was sent
 * to would misreport history — the precise failure this field prevents.
 */
// Declared as a `type`, not an `interface`, deliberately: this value is
// returned straight out of the `local_shell_run` MCP tool, whose output must
// satisfy a JSON index signature. TypeScript gives object *type aliases* an
// implicit index signature but never gives interfaces one, so an interface
// here fails to typecheck at the tool boundary.
export type LocalShellDispatchIdentity = {
  readonly clientId: string
  readonly label: string
  readonly platform: string
  /** Effective working directory: the request's `cwd` if it set one, else the client's. */
  readonly cwd: string
  readonly roots: ReadonlyArray<string>
  readonly fullAccess: boolean
  readonly sandbox: boolean
}

/** One addressable machine, as offered to the agent. */
export type LocalShellTarget = {
  readonly label: string
  readonly clientId: string
  readonly platform: string
  readonly cwd: string
  readonly roots: ReadonlyArray<string>
  readonly fullAccess: boolean
  readonly sandbox: boolean
}

/** A completed request plus the identity of the client that served it. */
export interface LocalShellRequestOutcome {
  readonly result: LocalShellResultFrame
  readonly dispatchedTo: LocalShellDispatchIdentity
}

export interface LocalShellRequestInput {
  readonly threadId: string
  readonly command: string
  readonly cwd?: string
  readonly timeoutMs: number
  /** Label of the machine to run on. Required when more than one is attached. */
  readonly target?: string
  /** Thread tags, used to refuse non-sandbox targets for unattended threads. */
  readonly threadTags?: ReadonlyArray<string>
}

interface PendingRequest {
  readonly threadId: string
  readonly clientId: string
  /**
   * The connection the request was dispatched over (the registering
   * connection's owner id at dispatch time). A reconnect re-registers the
   * same clientId under a new connId, so clientId alone cannot tell a
   * request dispatched on the dead connection from one on the live one.
   */
  readonly connId: string
  readonly dispatchedTo: LocalShellDispatchIdentity
  readonly resolve: (outcome: LocalShellRequestOutcome) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

export interface LocalShellBridge {
  /**
   * Register (or refresh) a client's capability. `connId` is the registering
   * connection's stable owner id; it is stored with the registration so the
   * connection finalizer's `removeClient` can prove it still owns the
   * registration it is tearing down.
   */
  readonly setCapability: (
    frame: LocalShellCapabilityFrame,
    send: SendLocalShellFrame,
    connId: string,
  ) => LocalShellStatusFrame
  /**
   * Drop a client on connection teardown. No-op for the REGISTRATION unless
   * `connId` matches the CURRENT one — a stale connection closing after a
   * reconnect (same clientId, newer connection already active) does not wipe
   * the live registration or reject the live connection's in-flight requests.
   * It does reject the requests dispatched over the DEPARTING connection:
   * that socket is dead, so no result can ever arrive for them, and leaving
   * them to the bridge timeout misreports a dead client as a
   * slow command.
   */
  readonly removeClient: (clientId: string, connId: string) => void
  /** Every machine addressable from this thread, newest-per-label, deduped. */
  readonly listTargets: (
    threadTags?: ReadonlyArray<string>,
  ) => ReadonlyArray<LocalShellTarget>
  readonly request: (input: LocalShellRequestInput) => Promise<LocalShellRequestOutcome>
  /**
   * `fromClientId` is the identity the TRANSPORT vouches for (the connection's
   * registered client, or the sandbox's own id) — never a value read out of the
   * frame, which the sender authors and could forge.
   */
  readonly acceptResult: (
    frame: LocalShellResultFrame,
    fromClientId: string,
  ) => void
}

export const createLocalShellBridge = (): LocalShellBridge => {
  const clients = new Map<string, RegisteredClient>()
  const pending = new Map<string, PendingRequest>()
  let seq = 0

  const rejectPendingForClient = (clientId: string, message: string): void => {
    for (const [requestId, request] of pending) {
      if (request.clientId !== clientId) continue
      clearTimeout(request.timer)
      pending.delete(requestId)
      request.reject(new Error(message))
    }
  }

  /**
   * Reject only the requests dispatched over one (now dead) connection.
   * A reconnect re-registers the same clientId under a new connId, so
   * rejecting by clientId here would kill the live connection's requests
   * too; the connId recorded at dispatch time is what separates them.
   */
  const rejectPendingForConn = (connId: string, message: string): void => {
    for (const [requestId, request] of pending) {
      if (request.connId !== connId) continue
      clearTimeout(request.timer)
      pending.delete(requestId)
      request.reject(new Error(message))
    }
  }

  /**
   * Clients this thread may address, before label dedup. Every registered
   * client serves every thread; the only filter is the unattended-origin gate.
   */
  const eligibleFor = (
    threadTags: ReadonlyArray<string> | undefined,
  ): ReadonlyArray<RegisteredClient> =>
    isUnattended(threadTags)
      ? [...clients.values()].filter((c) => c.capability.sandbox)
      : [...clients.values()]

  /** Newest live client per label — a reconnect or a second window never locks anyone out. */
  const dedupeByLabel = (
    list: ReadonlyArray<RegisteredClient>,
  ): ReadonlyArray<RegisteredClient> => {
    const best = new Map<string, RegisteredClient>()
    for (const c of list) {
      const prev = best.get(c.capability.label)
      if (prev === undefined || c.seq > prev.seq) best.set(c.capability.label, c)
    }
    return [...best.values()].sort((a, b) =>
      a.capability.label.localeCompare(b.capability.label),
    )
  }

  const toTarget = (c: RegisteredClient): LocalShellTarget => ({
    label: c.capability.label,
    clientId: c.capability.clientId,
    platform: c.capability.platform,
    cwd: c.capability.cwd,
    roots: c.capability.roots,
    fullAccess: c.capability.fullAccess,
    sandbox: c.capability.sandbox,
  })

  const listTargets = (
    threadTags?: ReadonlyArray<string>,
  ): ReadonlyArray<LocalShellTarget> =>
    dedupeByLabel(eligibleFor(threadTags)).map(toTarget)

  const setCapability = (
    frame: LocalShellCapabilityFrame,
    send: SendLocalShellFrame,
    connId: string,
  ): LocalShellStatusFrame => {
    const base = {
      type: "local-shell-status" as const,
      clientId: frame.clientId,
    }

    if (!frame.enabled) {
      const cur = clients.get(frame.clientId)
      // Only the CURRENT registration's own connection may remove it, same
      // guard as removeClient: a stale connection disabling after a reconnect
      // must not wipe the live registration or reject its in-flight requests.
      // But the requests dispatched over the disabling connection itself can
      // never settle: that client just turned its shell off, and the
      // transport drops its result frames once it disables, so reject those
      // (and only those) instead of leaving them to the bridge timeout.
      // Mirrors removeClient's stale-teardown handling.
      if (cur !== undefined && cur.connId !== connId) {
        rejectPendingForConn(
          connId,
          `local shell disabled for ${frame.clientId}`,
        )
        return { ...base, enabled: false, accepted: true, message: "local shell disabled" }
      }
      if (clients.delete(frame.clientId)) {
        rejectPendingForClient(
          frame.clientId,
          `local shell disabled for ${frame.clientId}`,
        )
      }
      return { ...base, enabled: false, accepted: true, message: "local shell disabled" }
    }

    // Coexistence: registering never displaces anyone. Re-registering the same
    // clientId refreshes its scope in place. This is the change that retires
    // the old preempt-and-reattach handoff entirely.
    seq += 1
    clients.set(frame.clientId, { capability: frame, send, seq, connId })

    return { ...base, enabled: true, accepted: true, message: "local shell enabled" }
  }

  const removeClient = (clientId: string, connId: string): void => {
    const cur = clients.get(clientId)
    // Only the CURRENT registration's own connection may remove it. A stale
    // connection closing after a reconnect (newer conn already active for the
    // same clientId) must not wipe the live registration — but the requests
    // dispatched over the departing connection can never be answered (that
    // socket is dead), so reject those, and only those, instead of leaving
    // them to hang until the bridge timeout.
    if (cur === undefined) return
    if (cur.connId !== connId) {
      rejectPendingForConn(
        connId,
        `local shell client connection closed: ${clientId}`,
      )
      return
    }
    clients.delete(clientId)
    rejectPendingForClient(clientId, `local shell client removed: ${clientId}`)
  }

  const resolve = (input: LocalShellRequestInput): RegisteredClient => {
    const targets = dedupeByLabel(eligibleFor(input.threadTags))

    if (input.target !== undefined) {
      const want = input.target.trim().toLowerCase()
      const matches = targets.filter(
        (c) => c.capability.label.toLowerCase() === want,
      )
      // Labels dedupe case-sensitively, so "Mac" and "mac" are two machines.
      // A case-insensitive target matching both must not silently pick the
      // first: that runs the command on a machine the caller did not name.
      // An exact label still wins, since it names one machine unambiguously.
      const hit =
        matches.length > 1
          ? matches.find((c) => c.capability.label === input.target?.trim())
          : matches[0]
      if (matches.length > 1 && hit === undefined) {
        const names = matches.map((c) => c.capability.label).join(", ")
        throw new Error(
          `local shell target "${input.target}" is ambiguous for ${input.threadId}: it matches ${names}; pass the exact label`,
        )
      }
      if (hit === undefined) {
        const names =
          targets.map((c) => c.capability.label).join(", ") || "(none)"
        // Never fall back to "some other machine": running a command somewhere
        // the caller did not name is the failure this whole design removes.
        throw new Error(
          `local shell target "${input.target}" is not attached to ${input.threadId}. Attached: ${names}`,
        )
      }
      return hit
    }

    if (targets.length === 0) {
      throw new Error(`local shell unavailable for ${input.threadId}`)
    }
    if (targets.length > 1) {
      const names = targets.map((c) => c.capability.label).join(", ")
      // No implicit default. Every candidate default rule is either the silent
      // reassignment this design removes or a foot-gun for a cwd-less command.
      throw new Error(
        `local shell has ${targets.length} targets attached (${names}); pass "target" to choose one`,
      )
    }
    return targets[0] as RegisteredClient
  }

  const request = (
    input: LocalShellRequestInput,
  ): Promise<LocalShellRequestOutcome> => {
    let client: RegisteredClient
    try {
      client = resolve(input)
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)))
    }

    const dispatchedTo: LocalShellDispatchIdentity = {
      clientId: client.capability.clientId,
      label: client.capability.label,
      platform: client.capability.platform,
      cwd: input.cwd ?? client.capability.cwd,
      roots: client.capability.roots,
      fullAccess: client.capability.fullAccess,
      sandbox: client.capability.sandbox,
    }

    const requestId = `lsh_${randomUUID()}`

    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        rej(new Error(`local shell request timed out: ${requestId}`))
      }, input.timeoutMs + LOCAL_SHELL_RESULT_GRACE_MS)

      pending.set(requestId, {
        threadId: input.threadId,
        clientId: client.capability.clientId,
        connId: client.connId,
        dispatchedTo,
        resolve: res,
        reject: rej,
        timer,
      })

      client.send({
        type: "local-shell-request",
        requestId,
        threadId: input.threadId,
        command: input.command,
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        timeoutMs: input.timeoutMs,
        ...(input.threadTags !== undefined ? { threadTags: input.threadTags } : {}),
      })
    })
  }

  const acceptResult = (
    frame: LocalShellResultFrame,
    fromClientId: string,
  ): void => {
    const entry = pending.get(frame.requestId)
    if (!entry) return
    if (entry.threadId !== frame.threadId) return
    // With several clients attached, any of them could otherwise answer another
    // client's pending request. The transport's identity is the authority.
    if (fromClientId !== entry.clientId) return

    clearTimeout(entry.timer)
    pending.delete(frame.requestId)
    if (!isWellFormedResult(frame)) {
      // Settle now with a failure the agent can read. Passing the frame
      // through would hand the tool non-string streams; dropping it would
      // hang the request to the bridge timeout and misreport a buggy
      // client as a slow command.
      entry.resolve({
        result: {
          type: "local-shell-result",
          requestId: frame.requestId,
          threadId: entry.threadId,
          clientId: entry.clientId,
          approved: false,
          exitCode: null,
          stdout: "",
          stderr: "malformed local-shell-result frame from client",
          durationMs:
            typeof frame.durationMs === "number" &&
            Number.isFinite(frame.durationMs) &&
            frame.durationMs >= 0
              ? frame.durationMs
              : 0,
          timedOut: false,
        },
        dispatchedTo: entry.dispatchedTo,
      })
      return
    }
    entry.resolve({
      result: {
        ...frame,
        stdout: capResultStream(frame.stdout),
        stderr: capResultStream(frame.stderr),
      },
      dispatchedTo: entry.dispatchedTo,
    })
  }

  return { setCapability, removeClient, listTargets, request, acceptResult }
}
