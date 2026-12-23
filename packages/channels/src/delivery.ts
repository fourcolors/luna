/**
 * delivery.ts — THE adaptation module.
 *
 * Given a threadId and a ChannelAdapter, this module subscribes to
 * `chat.subscribe(threadId)`, consumes ChatFrames, and translates the
 * stream to the adapter's declared `DeliveryCapability`:
 *
 *   final-only      — buffer the whole turn, deliver once (split by
 *                     maxMessageLength at sensible boundaries).
 *
 *   discrete-chunks — deliver on natural boundaries (per assistant-done
 *                     message), each chunk split to maxMessageLength.
 *
 *   stream-edit     — deliver a placeholder on the first delta, then edit
 *                     it as more deltas arrive (throttled to ≤1 edit / 1.5s
 *                     to respect platform rate limits). Tool calls render a
 *                     live "Working on it…" step block below the streamed
 *                     text (Moon-timeline parity: chronological ✓/✗/active
 *                     steps, Agent description labels, ↳ nested calls). On
 *                     turn-complete the message finalizes as a collapsed
 *                     "Worked for N steps" summary (">! " expandable-quote
 *                     convention, see telegram-format.ts) above the full
 *                     text; answers longer than maxMessageLength continue
 *                     in follow-up messages (chunk 0 edits in place).
 *
 * The terminal signal is always `turn-complete` (the SDK's `result` frame
 * converted by ChatService). `assistant-done` marks one assistant message
 * within a possibly multi-step agentic turn.
 *
 * Background job results (#124 `chat_thread` / issue #375): ChatService.
 * deliverResult publishes ONLY `assistant-done` (with `message.delivery`
 * set), never `turn-complete`, so a concurrent live turn is not collapsed.
 * Those frames are delivered as standalone one-shot finals for every
 * capability - including stream-edit (Telegram) and final-only - without
 * touching live stream-edit edit state.
 *
 * Chunking: `splitToChunks` splits on the maxMessageLength limit, preferring
 * paragraph (double-newline) and sentence (period/exclamation/question) breaks
 * over hard character cuts.
 *
 * This module does NOT create threads or modify ChatService - it is a
 * PURE DOWNSTREAM CONSUMER of chat.subscribe(), exactly as ui-ws is.
 */
import { Cause, Effect, Exit, Fiber, Ref, Scope, Stream } from "effect"
import { ChatService } from "@luna/chat-service"
import type { ChannelAdapter, DeliveryTarget } from "./types.js"

/* -------------------------------------------------------------------------- */
/* Chunking utility                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Split `text` into chunks of at most `maxLength` characters.
 *
 * Splitting strategy (in order of preference):
 *   1. Paragraph break (double newline) — ideal for Markdown-heavy replies.
 *   2. Sentence end (. ! ?) followed by whitespace.
 *   3. Word boundary (space).
 *   4. Hard cut at maxLength (last resort for long unbroken strings).
 *
 * Returns `[""]` for empty input so callers can always send at least one
 * chunk without special-casing.
 */
export const splitToChunks = (text: string, maxLength: number): string[] => {
  if (maxLength <= 0) throw new Error("maxLength must be > 0")
  if (text.length === 0) return [""]
  if (text.length <= maxLength) return [text]

  const chunks: string[] = []
  let remaining = text

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining)
      break
    }

    const window = remaining.slice(0, maxLength)

    // 1. Paragraph break (double newline)
    const paraIdx = window.lastIndexOf("\n\n")
    if (paraIdx > 0) {
      chunks.push(remaining.slice(0, paraIdx + 2))
      remaining = remaining.slice(paraIdx + 2)
      continue
    }

    // 2. Sentence boundary (. ! ?) followed by space or newline
    const sentenceMatch = [...window.matchAll(/[.!?](?=[\s])/g)]
    if (sentenceMatch.length > 0) {
      const last = sentenceMatch[sentenceMatch.length - 1]
      if (last !== undefined && last.index !== undefined) {
        const cut = last.index + 1
        if (cut > 0) {
          chunks.push(remaining.slice(0, cut))
          remaining = remaining.slice(cut).trimStart()
          continue
        }
      }
    }

    // 3. Word boundary (space)
    const spaceIdx = window.lastIndexOf(" ")
    if (spaceIdx > 0) {
      chunks.push(remaining.slice(0, spaceIdx))
      remaining = remaining.slice(spaceIdx + 1)
      continue
    }

    // 4. Hard cut
    chunks.push(remaining.slice(0, maxLength))
    remaining = remaining.slice(maxLength)
  }

  const filtered = chunks.filter((c) => c.length > 0)
  return filtered.length > 0 ? filtered : [""]
}

/* -------------------------------------------------------------------------- */
/* Step indicator helpers                                                      */
/* -------------------------------------------------------------------------- */

/**
 * One tool invocation in the current agentic turn, tracked in invocation
 * order (chronological, mirroring Moon's timeline).
 *
 * `detail` carries the Agent/Task tool's `input.description` (the only
 * humanized label Moon renders); every other tool shows its raw name.
 * `nested` marks subagent-internal calls (frame.parentToolUseId set), shown
 * with Moon's "↳ " prefix.
 */
export interface ToolStep {
  readonly toolCallId: string
  readonly name: string
  readonly detail?: string
  readonly nested: boolean
  readonly status: "active" | "ok" | "error"
}

/** Max steps rendered in the live status block; older steps collapse. */
const MAX_STATUS_STEPS = 8
/** Max steps rendered in the final turn summary blockquote. */
const MAX_SUMMARY_STEPS = 30

/** Moon's step vocabulary: active spinner, ok check, error cross. */
const stepIcon = (status: ToolStep["status"]): string =>
  status === "active" ? "⚙" : status === "ok" ? "✓" : "✗"

/** "↳ Agent - Research lunar cycles…" — one rendered step line. */
const stepLabel = (step: ToolStep): string => {
  const prefix = step.nested ? "↳ " : ""
  const name = step.detail !== undefined ? `${step.name} - ${step.detail}` : step.name
  const suffix = step.status === "active" ? "…" : ""
  return `${stepIcon(step.status)} ${prefix}${name}${suffix}`
}

/**
 * Extract the display detail for a tool-call frame the way Moon does
 * (chat.html buildToolStep): only Agent/Task get a humanized label, taken
 * from input.description, with input untrusted and read defensively.
 */
export const toolStepDetail = (name: string, input: unknown): string | undefined => {
  if (name !== "Agent" && name !== "Task") return undefined
  if (typeof input !== "object" || input === null) return undefined
  const description = (input as Record<string, unknown>)["description"]
  return typeof description === "string" && description.length > 0 ? description : undefined
}

/**
 * Build the in-flight step-indicator block from the turn's steps, in
 * chronological order. When the list exceeds MAX_STATUS_STEPS, older steps
 * collapse into one "… +N earlier steps" line so long agentic turns can't
 * crowd out the streamed text.
 *
 * Returns "" when there are no steps to report.
 */
export const buildStatusLine = (steps: ReadonlyArray<ToolStep>): string => {
  if (steps.length === 0) return ""
  const overflow = steps.length - MAX_STATUS_STEPS
  const visible = overflow > 0 ? steps.slice(overflow) : steps
  const lines = visible.map(stepLabel)
  if (overflow > 0) lines.unshift(`… +${overflow} earlier step${overflow === 1 ? "" : "s"}`)
  return lines.join("\n")
}

/**
 * Build the completed-turn summary — the Telegram analog of Moon's collapsed
 * "Worked for N steps" timeline pill. Rendered as an EXPANDABLE blockquote
 * (each line prefixed ">! ", the internal channels convention understood by
 * telegram-format.ts): collapsed, Telegram shows just the first line — the
 * pill; tapping it expands the full step list.
 *
 * Returns "" for a turn with no tool steps (pure-text answers stay clean).
 */
export const buildTurnSummary = (steps: ReadonlyArray<ToolStep>): string => {
  if (steps.length === 0) return ""
  const n = steps.length
  const overflow = n - MAX_SUMMARY_STEPS
  const visible = overflow > 0 ? steps.slice(0, MAX_SUMMARY_STEPS) : steps
  const lines = [
    `⚙ Worked for ${n} step${n === 1 ? "" : "s"}`,
    ...visible.map(stepLabel),
  ]
  if (overflow > 0) lines.push(`… +${overflow} more step${overflow === 1 ? "" : "s"}`)
  return lines.map((l) => `>! ${l}`).join("\n")
}

/** Header line shown above the live step block (Moon: "Working on it…"). */
const WORKING_HEADER = "⏳ Working on it…"

/** Compose the live status block: working header + chronological steps. */
const buildWorkingBlock = (steps: ReadonlyArray<ToolStep>): string => {
  const status = buildStatusLine(steps)
  if (status.length === 0) return ""
  return `${WORKING_HEADER}\n${status.split("\n").map((l) => `> ${l}`).join("\n")}`
}

/**
 * An open fenced block: the normalized 3-char marker plus the block's info
 * string (the language tag and any extra attributes, e.g.
 * `typescript title=example.ts`). The info string is what makes a reopened
 * continuation keep its syntax highlighting. `length` is the opening run's
 * length: per CommonMark a closing fence must be at least this long, and the
 * inserted closer / reopen echo it, so a short run can never close a long
 * block.
 */
interface OpenFence {
  readonly marker: "```" | "~~~"
  readonly info: string
  readonly length: number
}

/** Length of the normalized fence marker we emit ("```" / "~~~"). */
const FENCE_MARKER_LEN = 3

/**
 * Parse one line as a CommonMark code fence, or null if it is not one.
 *
 * A fence line is a run of 3+ backticks or tildes at (optionally indented)
 * line start; everything after the run is the info string. Per CommonMark
 * a backtick fence's info string may not contain backticks, so a one-line
 * "```hello```" is an inline span, not a fence — without this check chunk
 * repair treated it as an opener and appended/reopened bogus fences.
 * (Tilde fences have no such restriction.)
 */
const parseFenceLine = (line: string): OpenFence | null => {
  const m = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
  if (m === null) return null
  const info = (m[2] ?? "").trim()
  if ((m[1] ?? "").startsWith("`") && info.includes("`")) return null
  return {
    marker: (m[1] ?? "").startsWith("`") ? "```" : "~~~",
    info,
    length: (m[1] ?? "").length,
  }
}

/** The full opening marker run, e.g. "````" for a 4-backtick block. */
const fenceMarker = (f: OpenFence): string => (f.marker[0] ?? "`").repeat(f.length)

/** The text of the line that reopens `f` in a continuation chunk. */
const reopenLine = (f: OpenFence): string => fenceMarker(f) + f.info

/**
 * Walk `text` line by line and return the fence still open at the end, or
 * null if the text is balanced.
 *
 * Two CommonMark rules are enforced here:
 *   1. MARKER ISOLATION — a ``` block is only closed by a ``` line (a ~~~
 *      line inside it is content), and vice versa.
 *   2. A CLOSING FENCE CARRIES NO INFO STRING — so a ```json line appearing
 *      inside an already-open ``` block is CONTENT, not a closer. This is
 *      what keeps "markdown about markdown" (which the agent writes
 *      constantly when explaining code) from being mis-parsed.
 *   3. THE CLOSING RUN IS AT LEAST AS LONG AS THE OPENING RUN — so a ```
 *      line inside a ```` block is CONTENT, not a closer.
 */
const scanFences = (text: string): OpenFence | null => {
  let state: OpenFence | null = null
  for (const line of text.split("\n")) {
    const fence = parseFenceLine(line)
    if (fence === null) continue
    if (state === null) {
      state = fence
    } else if (
      fence.marker === state.marker &&
      fence.info.length === 0 &&
      fence.length >= state.length
    ) {
      state = null
    }
  }
  return state
}

/**
 * Repair markdown code fences across chunk boundaries: when splitToChunks
 * cuts inside a fenced block, the open fence is closed at the chunk's end
 * and reopened at the start of the next chunk, so every delivered message
 * parses as complete markdown on its own.
 *
 * The reopen carries the block's FULL info string (```typescript
 * title=example.ts, not a bare ```), so the second half of a split code
 * block keeps its syntax highlighting. The INSERTED CLOSER is always a bare
 * marker, because per CommonMark a closing fence must not carry an info
 * string — and it echoes the opening run's length, because a shorter run
 * cannot close a longer block.
 *
 * See `scanFences` for the tracking rules.
 */
export const repairSplitFences = (chunks: ReadonlyArray<string>): string[] => {
  const out: string[] = []
  let open: OpenFence | null = null
  for (const chunk of chunks) {
    let c: string = open !== null ? reopenLine(open) + "\n" + chunk : chunk
    open = scanFences(c)
    if (open !== null) c = c + "\n" + fenceMarker(open)
    out.push(c)
  }
  return out
}

/**
 * Characters `repairSplitFences` may add to any ONE chunk of `text`, so the
 * caller can reserve exactly that much of the platform's message budget
 * before splitting.
 *
 * DERIVED, NOT A MAGIC NUMBER. Repair can add at most two things to a single
 * chunk: a reopen line (`reopenLine(f)` + "\n") at the front and a bare
 * closer ("\n" + marker) at the back. So the worst case is
 *
 *     longest possible reopen + 1 + 1 + longest run in the text
 *
 * The closer echoes the opening run's length (a shorter run cannot close a
 * longer block), so it is bounded by the longest run, not by
 * FENCE_MARKER_LEN. The bound on "longest possible reopen" is taken over
 * every 3+ backtick / tilde run ANYWHERE in the text, not just at line
 * starts, because splitToChunks is fence-blind and may cut mid-line: a chunk
 * that begins exactly at such a run turns it into a fence line whose info
 * string is the rest of that line. Scanning every run therefore covers every
 * reopen the repair could ever emit for this text, whatever the cut positions
 * are.
 *
 * Consequences worth noting:
 *   - Text with no fence run at all reserves 0 — repair provably inserts
 *     nothing, so no budget need be spent.
 *   - For a bare ``` block this evaluates to 8 (3+1+1+3), which is exactly the
 *     constant this replaced. The old 8 was not wrong, it was the special case
 *     of an empty info string; a 40-char language tag needs 48 and would have
 *     overflowed the platform limit.
 */
interface FenceRepairStats {
  readonly longestReopen: number
  readonly longestRun: number
}

const fenceRepairStats = (text: string): FenceRepairStats => {
  let longestReopen = 0
  let longestRun = 0
  for (const m of text.matchAll(/(`{3,}|~{3,})([^\n]*)/g)) {
    const runLen = (m[1] ?? "").length
    if (runLen > longestRun) longestRun = runLen
    const candidate = runLen + (m[2] ?? "").trim().length
    if (candidate > longestReopen) longestReopen = candidate
  }
  return { longestReopen, longestRun }
}

const fenceRepairReserve = (text: string): number => {
  const { longestReopen, longestRun } = fenceRepairStats(text)
  if (longestReopen === 0) return 0
  return longestReopen + 1 + 1 + longestRun
}

/**
 * The per-chunk length limit to hand `splitToChunks` so that, after
 * `repairSplitFences`, no chunk exceeds `maxLen`. That promise is proved below
 * for `maxLen >= R + 4`, where `R` is the longest fence run in the text (7
 * for an ordinary 3-char fence), and it is NOT made below that: see the NOTE
 * in step 4, where the band is recorded as degenerate rather than quietly
 * worded around.
 *
 * The reserve is derived from the text (see `fenceRepairReserve`) rather than
 * fixed, so short answers keep essentially their whole budget and only a long
 * info string pays for itself. The reserve is honoured in full while it leaves
 * a usable body; past that it is CLAMPED at `bodyFloor`, so the limit never
 * collapses toward 1 and one answer never shatters into hundreds of tiny,
 * rate-limited messages. That collapse is reachable from ORDINARY prose,
 * because `fenceRepairReserve` is a worst case over cut positions (see its
 * comment: `splitToChunks` is fence-blind and cuts mid-line, so a mid-sentence
 * ``` mention really can become a chunk-leading fence) and is therefore
 * bounded only by a line length.
 *
 * The clamp is a POLICY choice, not an impossibility claim. A reserve of
 * 0.6 * maxLen could be honoured exactly, by splitting at 0.4 * maxLen; that
 * is simply not worth a 2.5x message count for a bound that, at that size, is
 * almost always an unrealised worst case over cut positions.
 *
 * THE FLOOR IS DERIVED, AND THE CLAMPED BAND IS PROVED — not sampled. When the
 * clamp binds, the reserve is by definition NOT paid in full, so the floor
 * itself has to carry the guarantee. It does:
 *
 *   1. `splitToChunks` emits chunks of at most `limit`, so every fence-line
 *      candidate inside a chunk is at most `limit` characters and a reopen
 *      line (run + info) is at most `limit` characters.
 *   2. `repairSplitFences` prepends `reopenLine(f) + "\n"`, which is at most
 *      `limit + 1`, and appends a bare closer `"\n" + <the full opening
 *      run>`, i.e. `1 + R`, where `R` is the longest fence run in the text
 *      (`fenceRepairStats`; `R >= 3` whenever a fence is present, and the
 *      floor falls back to `FENCE_MARKER_LEN` when there is none).
 *   3. A reopened chunk is therefore at most
 *          limit + 1 + limit + 1 + R  =  2 * limit + 2 + R.
 *   4. Substituting the floor below, `limit = floor((maxLen - 2 - R) / 2)`:
 *          2 * floor((maxLen - 2 - R) / 2) + 2 + R  <=  (maxLen - 2 - R) + 2 + R  =  maxLen
 *      for every integer `maxLen`. That is an identity, not a measurement, and
 *      the floor is the LARGEST integer satisfying it, so nothing is
 *      over-reserved: `2*b + 2 + R <= maxLen` iff `b <= (maxLen - 2 - R) / 2`.
 *
 *      NOTE, RECORDED RATHER THAN WORDED AROUND: the identity governs the
 *      FLOOR TERM ONLY, not the value this function returns. `Math.max(1, ...)`
 *      dominates the floor for `maxLen <= R + 3`, where
 *      `floor((maxLen - 2 - R) / 2)` is already `<= 0` (for an ordinary 3-char
 *      fence that is the old band, `maxLen <= 6`). Whenever a fence is present
 *      at all the returned limit is then exactly 1, because any match forces
 *      `reserve >= 8` (a bare marker with an empty info string) and so
 *      `maxLen - reserve < 0` too; the bound of step 3 reads
 *      `2 * 1 + 2 + R > maxLen`. Steps 1 to 4 therefore prove nothing at
 *      those sizes, which is exactly why the headline above is qualified.
 *      (With no fence the limit is just `maxLen`, but then `repairSplitFences`
 *      prepends no reopen line and a chunk cannot exceed `maxLen` anyway.)
 *      Confirmed exhaustively over `maxLen` 1..8192 for ordinary 3-char
 *      fences: the bound is violated at 1..6, first satisfied at 7, and holds
 *      from there.
 *
 *      Nothing is guaranteed in that band and nothing needs to be: a bare
 *      marker plus its closer is already `R + 1 + R` characters (7 for a
 *      3-char fence), so fence repair is degenerate below it. The `1` is a
 *      crash guard, not a bound (`splitToChunks` throws on `maxLength <= 0`), and no current caller can
 *      reach the band: the sole producer is `adapter.maxMessageLength`, and the
 *      only two shipping adapters are 2000 (discord.ts) and 4096 (telegram.ts).
 *      Left as prose deliberately. A runtime guard would be dead by
 *      construction and would put a branch in a function whose whole virtue is
 *      that it is four lines of provable arithmetic; a documented precondition
 *      would push a constraint into the public `ChannelAdapter` contract to
 *      serve a size at which the feature is meaningless anyway.
 *
 * The floor this replaced, `floor(maxLen / 2)`, makes step 4 read
 * `maxLen + 2 + R` (maxLen + 5 for a 3-char fence).
 * Overflow was then REACHABLE whenever the clamp bound AND a fence-line
 * candidate filled the window. Clamp-binding alone is NECESSARY, NOT
 * SUFFICIENT, and the counterexample is already in the suite: the Slice 2b
 * shatter fixture at maxLen 2000 binds the clamp (measured reserve 1987, so
 * `maxLen - reserve` is 13 and the old floor of 1000 wins) yet its worst chunk
 * under that old floor is 998, well inside the limit. Where both conditions did
 * hold, the overflow was measured at exactly 5 characters over at maxLen 500,
 * 1000, 2000 and 4096 alike. Two claims in the comment this replaced were false
 * and are recorded here so they are not reintroduced. (a) A fence line longer
 * than the limit is hard-cut, and that does NOT make what ends up open shorter
 * than the bound assumes — it PINS the carried info string at exactly
 * `limit` minus the opening run's length, i.e. at the worst case. (b) Closing the gap does
 * not need a fence-aware splitter; it needs this one expression. A lower floor
 * is also not "stricter and therefore worse": it makes the clamp bind LATER
 * and reserves MORE, which is the safe direction, so the only question is what
 * it costs in message count — hence taking the largest floor that still proves.
 *
 * Cost: 997 rather than 1000 usable body characters at Discord's 2000, and the
 * floor only binds at all once the derived reserve already exceeds half the
 * budget. Inert on every ordinary path. A longer run in the text lowers the
 * floor by half its excess over 3 — a 4-run costs nothing at 2000, a 5-run
 * costs one character.
 */
const fenceRepairChunkLimit = (text: string, maxLen: number): number => {
  const reserve = fenceRepairReserve(text)
  // The closer term is the longest fence run in the text (see step 2); with
  // no fence in the text it falls back to FENCE_MARKER_LEN, the old value
  // exactly, so the floor is unchanged for ordinary 3-char fences.
  const { longestRun } = fenceRepairStats(text)
  const closerLen = Math.max(longestRun, FENCE_MARKER_LEN)
  const bodyFloor = Math.floor((maxLen - (1 + 1 + closerLen)) / 2)
  return Math.max(1, maxLen - reserve, bodyFloor)
}

const buildStreamEditText = (
  currentText: string,
  statusLine: string,
  maxLength: number,
): string => {
  if (maxLength <= 0) return ""

  const clippedStatus = statusLine.slice(0, maxLength)
  if (currentText.length === 0) return clippedStatus
  if (clippedStatus.length === 0) return currentText.slice(0, maxLength)

  const separator = "\n\n"
  const availableText = maxLength - clippedStatus.length - separator.length
  if (availableText <= 0) return clippedStatus

  return `${currentText.slice(0, availableText)}${separator}${clippedStatus}`
}

/* -------------------------------------------------------------------------- */
/* Delivery helpers                                                            */
/* -------------------------------------------------------------------------- */

/** Minimum ms between stream-edit updates to respect platform rate limits. */
const STREAM_EDIT_THROTTLE_MS = 1500

/* -------------------------------------------------------------------------- */
/* Stream-edit finalize loop (stop at the first failed chunk)                  */
/* -------------------------------------------------------------------------- */

/**
 * Wall-clock budget for one turn's finalize loop: chunk 0 (usually the
 * placeholder edit) plus every follow-up chunk. Ported as-is from Sol Agent
 * (DELIVERY_DEADLINE_MS, sol flo-local lib/discord/streaming.ts:36): past
 * two minutes the user has moved on, so remaining chunks are abandoned and
 * the truncation marker says what arrived. Wired in deliverFinalChunks;
 * exported for the spec's pin test.
 *
 * The SAME budget applies to standalone (background-job) deliveries, and not
 * merely for symmetry: subscribeAndDeliver pushes every frame for a thread
 * through ONE sequential Stream.runForEach, so a stuck standalone delivery
 * head-of-line-blocks that thread's LIVE frames. The deadline is what bounds
 * that starvation.
 */
export const deliveryDeadlineMs = 120_000

/**
 * One-line truncation notice (donor: sol flo-local lib/discord/streaming.ts
 * finalize loop). Pinned by spec: matches /reply truncated/i and /resend/i,
 * carries "<delivered> of <total>", single line, at most 100 chars, which is
 * the headroom the 1900 chunk budget leaves against Discord's 2000 hard
 * limit.
 */
const truncationMarker = (delivered: number, total: number): string =>
  `⚠️ Reply truncated: ${String(delivered)} of ${String(total)} parts delivered. Ask me to resend the rest.`

/**
 * Finalize-phase chunk loop, stop-at-first-failure (donor: sol flo-local
 * lib/discord/streaming.ts finalize loop). The failure mode this replaces:
 * the old per-chunk swallow kept sending AFTER a failed chunk, so the user
 * got an answer with its middle silently missing that still LOOKED complete,
 * the donor's measured multi-chunk-loss incident. Rules:
 *
 *  - A chunk whose deliver() fails (defect or typed failure) stops the loop.
 *    Later chunks are never attempted, and the loop never re-sends a chunk:
 *    a loop-level retry would duplicate an already-delivered message, so all
 *    retrying lives INSIDE adapter.deliver (the discord classifier's single
 *    re-attempt). There is deliberately no loop-level retry schedule.
 *  - The failure cause is logged. The swallow this replaces was silent.
 *  - When at least one chunk was delivered, a one-line truncation marker is
 *    sent as a fresh non-partial message AFTER the failure, so the user
 *    knows the reply is torn and how to get the rest. When chunk 0 itself
 *    failed nothing was delivered, so there is no torn reply to explain and
 *    no marker is sent. The marker gets exactly one attempt; if it fails
 *    too, the log line above is the record.
 *  - The whole loop runs under deliveryDeadlineMs of wall clock. Once the
 *    budget is spent, remaining chunks are abandoned and counted as
 *    undelivered; same marker rules apply.
 *
 * `standalone` (task #12) selects the BACKGROUND-JOB flavour of the same loop:
 * the delivery-stamped assistant-done path (#375), which used to run a
 * per-chunk swallow of its own and could therefore leave silent holes. It is
 * threaded into the per-chunk metadata AND into the truncation marker's, and
 * the marker's flag is load-bearing: both shipping adapters run
 * `if (opts.isFinal) sentMessageIds.delete(turnKey)` BEFORE any chunkIndex
 * check, the marker is isFinal, and service.ts reuses ONE DeliveryTarget per
 * (threadId, adapter) for every frame — so a non-standalone marker on a
 * background frame would evict a CONCURRENT live turn's edit-routing entry and
 * fork the live reply. There is no isPartial parameter: partial delivery goes
 * through deliverStreamEdit and the inline placeholder send, never here.
 */
const deliverFinalChunks = (
  adapter: ChannelAdapter,
  target: DeliveryTarget,
  chunks: string[],
  standalone = false,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const standaloneOpt = standalone ? { standalone: true as const } : {}
    const total = chunks.length
    const deadlineAt = Date.now() + deliveryDeadlineMs
    let delivered = 0
    let why: string | null = null
    for (const [idx, chunk] of chunks.entries()) {
      if (Date.now() >= deadlineAt) {
        why = `delivery deadline (${String(deliveryDeadlineMs)}ms) exceeded`
        break
      }
      const exit = yield* Effect.exit(
        adapter.deliver(target, chunk, {
          isPartial: false,
          isFinal: idx === total - 1,
          chunkIndex: idx,
          totalChunks: total,
          ...standaloneOpt,
        }),
      )
      if (Exit.isFailure(exit)) {
        why = `chunk ${String(idx + 1)}/${String(total)} failed: ${Cause.pretty(exit.cause)}`
        break
      }
      delivered++
    }
    if (why === null) return
    console.error(
      `[channels/delivery] TRUNCATED REPLY: delivered ${String(delivered)}/${String(total)} chunks; ${why}`,
    )
    if (delivered === 0) return
    const markerExit = yield* Effect.exit(
      adapter.deliver(target, truncationMarker(delivered, total), {
        isPartial: false,
        isFinal: true,
        chunkIndex: total,
        totalChunks: total + 1,
        ...standaloneOpt,
      }),
    )
    if (Exit.isFailure(markerExit)) {
      console.error(
        `[channels/delivery] truncation marker failed too: ${Cause.pretty(markerExit.cause)}`,
      )
    }
  })

/* -------------------------------------------------------------------------- */
/* Public: subscribeAndDeliver                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Subscribe to a thread's frames and deliver them through `adapter`.
 *
 * `targetRef` is a Ref because the delivery fiber is long-lived (one per
 * thread+adapter, see ChannelService) while the delivery target belongs to
 * the inbound message that triggered the current turn: ChannelService
 * refreshes the Ref on every inbound message for the thread. The fiber
 * snapshots it once per turn (see `turnTarget` below) so a message that
 * arrives mid-turn cannot hijack the in-flight turn's reply routing, and a
 * later turn never delivers against the first message's target.
 */
export const subscribeAndDeliver = (
  threadId: string,
  adapter: ChannelAdapter,
  targetRef: Ref.Ref<DeliveryTarget>,
  serviceScope: Scope.Scope,
): Effect.Effect<Fiber.Fiber<void, never>, never, ChatService> =>
  Effect.gen(function* () {
    const chat = yield* ChatService

    // Accumulated text for the current turn across all assistant-done messages.
    // Reset on turn-complete.
    const turnBuffer = yield* Ref.make<string>("")
    // Last text delivered in stream-edit mode (for throttle comparison).
    const lastEditedText = yield* Ref.make<string>("")
    // Current delta text (for stream-edit throttle).
    const currentDeltaText = yield* Ref.make<string>("")
    // Whether we have sent the initial placeholder in stream-edit mode.
    const editStarted = yield* Ref.make<boolean>(false)
    // Throttle fiber for stream-edit (we cancel and restart it on each delta).
    const throttleFiber = yield* Ref.make<Fiber.Fiber<void, never> | null>(null)
    // Tool steps of the current turn, in invocation order (Moon's timeline).
    const toolSteps = yield* Ref.make<ReadonlyArray<ToolStep>>([])
    // Current rendered tool-status block for stream-edit adapters.
    const currentStatusLine = yield* Ref.make<string>("")
    // Delivery target for the CURRENT turn, snapshotted from targetRef at
    // the turn's first delivery and cleared on turn-complete /
    // assistant-error. The service refreshes targetRef on every inbound
    // message, so resolving it per frame would let a message that arrives
    // mid-turn hijack the in-flight turn's reply routing (Telegram turnKey
    // + reply_parameters); resolving once per turn keeps the whole turn
    // addressed to the message that triggered it.
    const turnTarget = yield* Ref.make<DeliveryTarget | null>(null)

    /**
     * Target for the current turn: the cached snapshot, or the latest
     * target from the service when no turn is in flight. Standalone
     * (background-job) deliveries deliberately do NOT use this — they are
     * not part of a turn and must not pin the next turn's snapshot.
     */
    const resolveTarget = Effect.gen(function* () {
      const cached = yield* Ref.get(turnTarget)
      if (cached !== null) return cached
      const fresh = yield* Ref.get(targetRef)
      yield* Ref.set(turnTarget, fresh)
      return fresh
    })

    const capability = adapter.capability
    const maxLen = adapter.maxMessageLength

    const cancelPendingEdit = Effect.gen(function* () {
      const prev = yield* Ref.get(throttleFiber)
      if (prev !== null) {
        yield* Fiber.interrupt(prev)
        yield* Ref.set(throttleFiber, null)
      }
    })

    const renderCurrentEdit = Effect.gen(function* () {
      // Live text is the finished messages (turnBuffer, accumulated on
      // assistant-done) plus the message still streaming
      // (currentDeltaText). assistant-done moves the just-finished
      // message into turnBuffer and clears currentDeltaText, so the two
      // never double-count.
      const done = yield* Ref.get(turnBuffer)
      const current = yield* Ref.get(currentDeltaText)
      const text =
        done.length > 0 && current.length > 0
          ? `${done}\n\n${current}`
          : `${done}${current}`
      const status = yield* Ref.get(currentStatusLine)
      return buildStreamEditText(text, status, maxLen)
    })

    const deliverStreamEdit = (
      content: string,
      isFinal: boolean,
      target: DeliveryTarget,
    ): Effect.Effect<void> =>
      adapter
        .deliver(target, content.slice(0, maxLen), {
          isPartial: !isFinal,
          isFinal,
          chunkIndex: 0,
          totalChunks: 1,
        })
        .pipe(Effect.catchCause(() => Effect.void))

    const scheduleThrottledEdit = (target: DeliveryTarget): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* cancelPendingEdit

        const editFiber = yield* Effect.gen(function* () {
          yield* Effect.sleep(`${STREAM_EDIT_THROTTLE_MS} millis`)
          const current = yield* renderCurrentEdit
          const last = yield* Ref.get(lastEditedText)
          if (current !== last) {
            yield* deliverStreamEdit(current, false, target)
            yield* Ref.set(lastEditedText, current)
          }
        }).pipe(Effect.forkChild)

        yield* Ref.set(throttleFiber, editFiber as Fiber.Fiber<void, never>)
      })

    /**
     * Deliver a status-only update (tool steps). For stream-edit adapters:
     * edit the current placeholder message to show the status below accumulated
     * text. For other adapters: no-op (status indicators require edit capability).
     *
     * The first status creates the placeholder immediately; follow-up status
     * edits share the same throttle path as assistant deltas.
     */
    const deliverStatusLine = (statusLine: string, target: DeliveryTarget): Effect.Effect<void> => {
      if (capability !== "stream-edit") return Effect.void
      if (statusLine.length === 0) return Effect.void
      return Effect.gen(function* () {
        yield* Ref.set(currentStatusLine, statusLine)
        const started = yield* Ref.get(editStarted)
        if (!started) {
          const content = yield* renderCurrentEdit
          yield* Ref.set(editStarted, true)
          yield* deliverStreamEdit(content, false, target)
          yield* Ref.set(lastEditedText, content)
        } else {
          yield* scheduleThrottledEdit(target)
        }
      })
    }

    const fiber = yield* chat
      .subscribe(threadId)
      .pipe(
        Stream.runForEach((frame) =>
          Effect.gen(function* () {
            switch (frame.type) {
              case "assistant-delta": {
                const text = frame.text // cumulative

                if (capability === "stream-edit") {
                  // Empty deltas carry no content (Anthropic emits
                  // text_delta {text: ""} and the SDK publishes them as
                  // assistant-delta frames with cumulative text ""). Do
                  // not send the "…" placeholder for one: a turn that then
                  // completes with no text never finalizes (turn-complete
                  // skips empty finalContent), so the placeholder would
                  // strand in the chat forever. A later non-empty delta
                  // starts the placeholder normally.
                  //
                  // Still resolve the turn's target here: the service
                  // refreshes targetRef on every inbound message, so
                  // resolving only on the first non-empty delta would let
                  // a follow-up that lands in between hijack this turn's
                  // routing (its placeholder and final answer would attach
                  // to the follow-up instead of the message that triggered
                  // the turn). The placeholder and throttle stay behind
                  // the guard.
                  if (text.length === 0) {
                    yield* resolveTarget
                    break
                  }
                  yield* Ref.set(currentDeltaText, text)
                  const target = yield* resolveTarget

                  // Send placeholder on first delta
                  const started = yield* Ref.get(editStarted)
                  if (!started) {
                    yield* Ref.set(editStarted, true)
                    yield* adapter
                      .deliver(target, "…", {
                        isPartial: true,
                        isFinal: false,
                        chunkIndex: 0,
                        totalChunks: 1,
                      })
                      .pipe(Effect.catchCause(() => Effect.void))
                    yield* Ref.set(lastEditedText, "…")
                  }

                  yield* scheduleThrottledEdit(target)
                }
                // For final-only and discrete-chunks we wait for assistant-done
                break
              }

              case "assistant-done": {
                const text = frame.message.text

                // Background job / chat_thread delivery (#375): deliverResult
                // stamps message.delivery and never emits turn-complete. Fan
                // out immediately as a standalone final so stream-edit
                // (Telegram) and final-only adapters receive it without
                // waiting for turn-complete or mutating a live stream-edit.
                //
                // Task #12: this runs the SAME stop-at-first-failure loop as
                // the live finalize path (standalone=true only changes the
                // per-chunk and marker metadata). A multi-chunk job result
                // that fails halfway now stops and says so instead of leaving
                // a silent hole in the middle of the answer.
                if (frame.message.delivery !== undefined) {
                  if (text.trim().length > 0) {
                    // Standalone one-shots resolve the LATEST target without
                    // touching the turn cache: they are not part of a turn
                    // and must not pin the next turn's snapshot.
                    const target = yield* Ref.get(targetRef)
                    // Fence-repaired like every other split site: a long job
                    // result split mid-block must parse as complete markdown
                    // per message, within the adapter budget (see
                    // fenceRepairChunkLimit for the bound's proof).
                    const chunks = repairSplitFences(
                      splitToChunks(text, fenceRepairChunkLimit(text, maxLen)),
                    )
                    yield* deliverFinalChunks(adapter, target, chunks, true)
                  }
                  break
                }

                if (capability === "final-only") {
                  yield* Ref.update(turnBuffer, (prev) =>
                    prev.length > 0 ? prev + "\n\n" + text : text,
                  )
                } else if (capability === "discrete-chunks") {
                  // Fires once per assistant-done, so stop-at-first is
                  // per-MESSAGE here. Worst case a marker is followed by more
                  // content later, which is strictly better than a hole.
                  // Fence-repaired like the stream-edit finalize path: a
                  // message split mid-block must parse as complete markdown
                  // on its own, within the adapter budget.
                  const target = yield* resolveTarget
                  const chunks = repairSplitFences(
                    splitToChunks(text, fenceRepairChunkLimit(text, maxLen)),
                  )
                  yield* deliverFinalChunks(adapter, target, chunks)
                } else if (capability === "stream-edit") {
                  // The turn's text is cumulative PER MESSAGE, not per
                  // turn: chat-service resets its in-flight text after
                  // each assistant message, so the next message's deltas
                  // restart from "" and overwrite currentDeltaText.
                  // Without this, turn-complete would deliver only the
                  // LAST message's text and silently drop the earlier
                  // ones. Accumulate each finished message here (the
                  // projected message text is authoritative) and let
                  // renderCurrentEdit / turn-complete read the combined
                  // text; clearing currentDeltaText keeps the live view
                  // from double-counting it. Tool-only messages carry no
                  // text and leave both refs untouched.
                  if (text.length > 0) {
                    yield* Ref.update(turnBuffer, (prev) =>
                      prev.length > 0 ? prev + "\n\n" + text : text,
                    )
                    yield* Ref.set(currentDeltaText, "")
                  }
                }
                break
              }

              case "tool-call": {
                // Record the step in invocation order and refresh the display.
                const detail = toolStepDetail(frame.name, frame.input)
                yield* Ref.update(toolSteps, (steps) => [
                  ...steps,
                  {
                    toolCallId: frame.toolCallId,
                    name: frame.name,
                    ...(detail !== undefined ? { detail } : {}),
                    nested: frame.parentToolUseId !== undefined,
                    status: "active" as const,
                  },
                ])
                const steps = yield* Ref.get(toolSteps)
                const target = yield* resolveTarget
                yield* deliverStatusLine(buildWorkingBlock(steps), target)
                break
              }

              case "tool-result": {
                // Settle the step in place (chronological order preserved).
                yield* Ref.update(toolSteps, (steps) =>
                  steps.map((s) =>
                    s.toolCallId === frame.toolCallId
                      ? { ...s, status: frame.status === "ok" ? ("ok" as const) : ("error" as const) }
                      : s,
                  ),
                )
                const steps = yield* Ref.get(toolSteps)
                const target = yield* resolveTarget
                yield* deliverStatusLine(buildWorkingBlock(steps), target)
                break
              }

              case "assistant-error": {
                // Deliver an error notice. For stream-edit: edit the placeholder.
                // For others: no-op (the UI handles errors separately).
                // A user Stop reads as "Stopped", not as a failure — and any
                // text streamed before the error is kept, not overwritten.
                if (capability === "stream-edit") {
                  const notice =
                    frame.error.kind === "interrupted"
                      ? "⏹ Stopped."
                      : "⚠ Something went wrong. Please try again."
                  yield* cancelPendingEdit
                  // Partial text is the finished messages (turnBuffer)
                  // plus the message still streaming (currentDeltaText).
                  // Drain the buffer as we read it: the turn is over, and
                  // the next turn's assistant-done appends to turnBuffer —
                  // leaving the stopped answer buffered would prepend it
                  // to the next turn's reply.
                  const done = yield* Ref.getAndSet(turnBuffer, "")
                  const streaming = yield* Ref.get(currentDeltaText)
                  const partial =
                    done.length > 0 && streaming.length > 0
                      ? `${done}\n\n${streaming}`
                      : `${done}${streaming}`
                  const errText = partial.length > 0 ? `${partial}\n\n${notice}` : notice
                  const target = yield* resolveTarget
                  yield* deliverStreamEdit(errText.slice(0, maxLen), true, target)
                  yield* Ref.set(editStarted, false)
                  yield* Ref.set(currentDeltaText, "")
                  yield* Ref.set(lastEditedText, "")
                  yield* Ref.set(currentStatusLine, "")
                }
                // The turn is over for every capability: a failed
                // final-only / discrete-chunks turn ends with
                // assistant-error and no turn-complete, so the snapshot
                // must be dropped here too, or the next turn keeps
                // replying against the failed turn's message.
                yield* Ref.set(turnTarget, null)
                // Same for the turn buffer: a failed final-only turn
                // leaves its partial text buffered, and the next turn's
                // assistant-done would append to it — delivering the
                // failed turn's stale text prepended to the fresh answer.
                // (Stream-edit accumulates into the buffer too, so this
                // reset is unconditional, not capability-gated.)
                yield* Ref.set(turnBuffer, "")
                // Same for the tool steps: tool-call / tool-result append
                // for every capability, but only stream-edit ever read or
                // reset them — a failed final-only / discrete-chunks turn
                // would leave its steps in place, and the array would grow
                // by one entry per tool call for the fiber's lifetime.
                // (Stream-edit accumulates into the steps too, so this
                // reset is unconditional, not capability-gated.)
                yield* Ref.set(toolSteps, [])
                break
              }

              case "turn-complete": {
                // Resolve (and snapshot) this turn's target before any
                // finalize delivery below; cleared at the end of the case.
                const target = yield* resolveTarget
                // Cancel any pending throttle fiber
                if (capability === "stream-edit") {
                  yield* cancelPendingEdit
                  // Final content: the collapsed step summary (Moon's
                  // "Worked for N steps" pill, as an expandable quote) above
                  // the complete turn text. Text-only turns get no summary.
                  // The complete text is the finished messages (turnBuffer,
                  // accumulated on assistant-done) plus the message still
                  // streaming (currentDeltaText); either may be empty.
                  const done = yield* Ref.get(turnBuffer)
                  const streaming = yield* Ref.get(currentDeltaText)
                  const finalText =
                    done.length > 0 && streaming.length > 0
                      ? `${done}\n\n${streaming}`
                      : `${done}${streaming}`
                  const steps = yield* Ref.get(toolSteps)
                  const summary = buildTurnSummary(steps)
                  const finalContent =
                    summary.length > 0 && finalText.length > 0
                      ? `${summary}\n\n${finalText}`
                      : finalText.length > 0
                        ? finalText
                        : summary
                  const started = yield* Ref.get(editStarted)
                  if (finalContent.length > 0 && (finalText.length > 0 || started)) {
                    // Long answers no longer truncate at maxMessageLength:
                    // chunk 0 edits the placeholder in place; follow-up
                    // chunks arrive as fresh messages (fence-repaired so
                    // split code blocks stay valid markdown per message).
                    //
                    // The fence reserve applies to EVERY finalize, including
                    // the single-chunk case: repairSplitFences still appends
                    // a bare closer ("\n" + marker) when the content ends
                    // inside an open fence, so a chunk sized at exactly
                    // maxLen overflows by up to the reserve. Discord absorbs
                    // that (its 1900 budget sits 100 below the 2000 platform
                    // limit), but Telegram budgets at its 4096 platform
                    // limit — a +4 repair there is a rejected edit and a
                    // total loss. types.ts promises maxMessageLength is a
                    // hard limit enforced by delivery.ts, so the reserve is
                    // unconditional; a short fenced answer may now arrive as
                    // two in-budget messages instead of one over-budget one.
                    const chunkLimit = fenceRepairChunkLimit(finalContent, maxLen)
                    const chunks = repairSplitFences(splitToChunks(finalContent, chunkLimit))
                    yield* deliverFinalChunks(adapter, target, chunks)
                  }
                  yield* Ref.set(editStarted, false)
                  yield* Ref.set(currentDeltaText, "")
                  yield* Ref.set(turnBuffer, "")
                  yield* Ref.set(lastEditedText, "")
                  yield* Ref.set(currentStatusLine, "")
                } else if (capability === "final-only") {
                  const buffered = yield* Ref.get(turnBuffer)
                  if (buffered.length > 0) {
                    // Fence-repaired like the stream-edit finalize path.
                    const chunks = repairSplitFences(
                      splitToChunks(buffered, fenceRepairChunkLimit(buffered, maxLen)),
                    )
                    yield* deliverFinalChunks(adapter, target, chunks)
                  }
                  yield* Ref.set(turnBuffer, "")
                } else if (capability === "discrete-chunks") {
                  yield* Ref.set(turnBuffer, "")
                }
                // Reset tool tracking state for the next turn. This is
                // unconditional, not capability-gated: tool-call /
                // tool-result append steps for every capability, but only
                // the stream-edit branch above ever read or reset them —
                // leaving a final-only / discrete-chunks turn's steps in
                // place would grow the array by one entry per tool call
                // for the fiber's lifetime.
                yield* Ref.set(toolSteps, [])
                // The turn is over; drop its target snapshot so the next
                // turn resolves the (possibly newer) target from the service.
                yield* Ref.set(turnTarget, null)
                break
              }

              default:
                // snapshot, user-accepted, artifacts-extracted, suggested-action-* — not forwarded
                break
            }
          }),
        ),
        Effect.catchCause(() => Effect.void),
        Effect.forkIn(serviceScope),
      )

    return fiber as Fiber.Fiber<void, never>
  })
/* -------------------------------------------------------------------------- */
/* Stream-edit throttle schedule (exported for tests)                         */
/* -------------------------------------------------------------------------- */

export const streamEditThrottleMs = STREAM_EDIT_THROTTLE_MS

