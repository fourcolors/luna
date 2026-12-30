/**
 * Effort-level primitives + the per-model effort-validity matrix.
 *
 * This module is the server-side single source of truth for which effort
 * levels each model accepts. Two consumers, one matrix:
 *   - chat-server.ts (apps/server) builds the hello frame's
 *     `availableModels[].efforts` from `effortsForModel` (re-exported there).
 *   - chat-service enforces the SAME matrix defensively: createThread →
 *     buildSessionOptions clamps before the SDK options are built, and
 *     setThreadConfig clamps against the thread's reference model before any
 *     live `applyFlagSettings` call. A stale or hand-rolled client sending an
 *     invalid combo (e.g. haiku+max) is clamped/rejected here — the wire
 *     value is never trusted.
 */

/** All valid effort level strings in ascending strength order. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const

/** The wire type for an effort level. */
export type EffortLevel = (typeof EFFORT_LEVELS)[number]

/**
 * Type-guard: returns true iff `v` is one of the five valid effort strings.
 * Use this before persisting or forwarding a wire value to the SDK.
 */
export const isEffort = (v: unknown): v is EffortLevel =>
  typeof v === "string" && (EFFORT_LEVELS as ReadonlyArray<string>).includes(v)

/**
 * Effort-validity matrix — returns the subset of effort levels valid for the
 * given model id. An empty array means the model takes no effort parameter.
 *
 * CAPABILITY EVIDENCE. Through SDK 0.3.219 the model catalog was a readable
 * table in sdk.mjs; from 0.3.257 onward it moved into the native binary and can
 * no longer be grepped. The current source of truth is the SDK's own
 * `query().supportedModels()`. Probed against 0.3.280 on 2026-09-23:
 *
 *   default   → claude-opus-5-5[1m]  "Default (recommended)"
 *               supportsEffort: true, levels [low, medium, high, xhigh, max]
 *   opus[1m]  → claude-opus-5-5[1m]  same five levels
 *   fable-5-1 → claude-fable-5-1     same five levels
 *   sonnet    → claude-sonnet-5      same five levels
 *   haiku     → claude-haiku-4-5-*   no effort field at all
 *
 * That probe confirms Opus 5.5 is xhigh-capable, so it correctly inherits the
 * full matrix (and ultracode eligibility) from the /opus-5/ branch below even
 * though its DEFAULT effort is deliberately "medium" — see
 * defaultEffortForModel. Re-run the probe when adding a model rather than
 * inferring capability from an id's shape.
 *
 * Pattern rules (lowest-specificity first):
 *   - Haiku / Mythos / Opus 4.0–4.5 → no effort (no effort capability in SDK).
 *   - Fable / Opus 4.7 / Opus 4.8 / Opus 5 / Sonnet 5 → all five levels
 *     including xhigh (SDK: xhigh_effort capability present for these models).
 *   - Sonnet 4.6 / Opus 4.6 → low/medium/high/max (SDK: effort+max_effort but
 *     NOT xhigh_effort).
 *   - Everything else → no effort (safest default for unknown models).
 *
 * The `/sonnet-5/` branch does NOT match `claude-sonnet-4-5` — that id contains
 * the substring `sonnet-4-5`, not `sonnet-5` — so the prior-gen model is
 * untouched. Mythos 5 has empty capabilities[] in the SDK catalog and is
 * first-party only (no bedrock/vertex), so no effort param. Opus 5 confirmed
 * xhigh_effort capable in SDK 0.3.219 (the version PR #388 bumps to).
 */
export const effortsForModel = (id: string): ReadonlyArray<EffortLevel> => {
  const m = id.toLowerCase()
  if (/haiku|mythos/.test(m)) return []
  // xhigh-capable: fable, opus-4-7/4-8, opus-5, sonnet-5 (all have xhigh_effort in SDK)
  if (/fable|opus-4-(7|8)|opus-4\.?[78]|opus-5|sonnet-5/.test(m)) return EFFORT_LEVELS
  // max-capable only: sonnet-4-6, opus-4-6 (effort+max_effort but no xhigh)
  if (/sonnet-4-6|sonnet-4\.?6|opus-4-6|opus-4\.?6/.test(m)) return ["low", "medium", "high", "max"]
  return []
}

/**
 * The default effort a fresh thread should start on for model `id` when the
 * caller supplies none. Returns undefined for most models → today's behavior is
 * preserved (the SDK's own default applies; a UI dropdown falls back to the
 * weakest supported level).
 *
 * Sonnet 5 defaults to "high": it is a strong reasoning model and "high" is the
 * intended out-of-the-box level. This single value is consumed both server-side
 * (buildSessionOptions normalizes an absent effort through it) and by every
 * client (advertised per-model on the hello frame as `defaultEffort`), so the
 * default is enforced end-to-end from one place.
 *
 * Invariant: a defined return value is ALWAYS a member of effortsForModel(id) —
 * otherwise clampEffort would silently rewrite it. It is also never the
 * "ultracode" token: this returns a real EffortLevel only.
 */
export const defaultEffortForModel = (id: string): EffortLevel | undefined => {
  const m = id.toLowerCase()
  // Opus 5.6 (and 5.5 before it) is the recommended default model, and it defaults to "medium"
  // rather than "high": it is the strongest model Luna offers, so the
  // out-of-the-box level is deliberately one notch below the family default to
  // keep the default thread's cost and latency reasonable. The operator can
  // still raise it per-thread from the effort dropdown.
  //
  // ORDER MATTERS: "opus-5" is a SUBSTRING of "claude-opus-5-5", so this branch
  // MUST precede the generic /opus-5/ branch below or 5.5 would silently
  // inherit "high". A test pins this exact precedence.
  if (/opus-5-[56]|opus-5\.[56]/.test(m)) return "medium"
  // SDK: claude-fable-5, claude-opus-5, and claude-sonnet-5 all have default_effort: "high"
  if (/fable|opus-5|sonnet-5/.test(m)) return "high"
  return undefined
}

/**
 * Clamp an effort value to what the given model actually supports.
 * Returns the effort unchanged when it is valid for the model, drops it when
 * the model takes no effort param (e.g. Haiku), and falls back to the highest
 * supported level when the exact level is unsupported.
 *
 * `dropped: true` means the caller should omit the effort field entirely.
 * An undefined modelId passes the effort through — no matrix data means no
 * opinion; the SDK's own silent per-model downgrade is the final backstop.
 */
export const clampEffort = (
  modelId: string | undefined,
  effort: EffortLevel | undefined,
): { effort?: EffortLevel; dropped: boolean } => {
  if (effort === undefined) return { dropped: false }
  if (modelId === undefined) return { effort, dropped: false }
  const supported = effortsForModel(modelId)
  if (supported.length === 0) return { dropped: true }
  if ((supported as ReadonlyArray<string>).includes(effort)) {
    return { effort, dropped: false }
  }
  // Unsupported level: fall back to highest supported
  return { effort: supported[supported.length - 1]!, dropped: false }
}

// ─── Ultracode ────────────────────────────────────────────────────────────────
//
// "ultracode" is the Agent SDK's most-powerful mode: xhigh effort PLUS standing
// dynamic-workflow orchestration (the model spawns multi-agent Workflow scripts
// on its own for substantive tasks). In the SDK it is NOT an effort level — it
// is a separate boolean on `Settings` (sdk.d.ts: `ultracode?: boolean`), gated
// on a workflows-enabled session and an xhigh-capable model.
//
// Luna surfaces it as the strongest entry of the effort dropdown, but it stays
// OUT of EFFORT_LEVELS / effortsForModel / clampEffort above: those feed
// `Options.effort` and `applyFlagSettings({ effortLevel })`, which accept only
// the five real levels. Leaking "ultracode" there would send an illegal effort
// to the SDK — and clampEffort's "fall back to the strongest supported" rule
// could even select it. So it is a SEPARATE menu/wire token the server demuxes
// into `Settings`; it is never an EffortLevel.

/** The dropdown/wire token for ultracode. Deliberately NOT an EffortLevel. */
export const ULTRACODE = "ultracode" as const
export type UltracodeToken = typeof ULTRACODE

/** What a client may SELECT in the effort dropdown: a real effort, or ultracode. */
export type EffortOption = EffortLevel | UltracodeToken

/** Type-guard for the ultracode token. */
export const isUltracode = (v: unknown): v is UltracodeToken => v === ULTRACODE

/**
 * Type-guard for ANY value a client may pick in the effort dropdown — a real
 * effort level OR the ultracode token. Use this (not isEffort) at the
 * persistence + recovery boundaries (thread-session-map read/write, subscribe
 * rebuild) so an ultracode selection survives a restart instead of being
 * silently dropped by the strict five-level isEffort guard.
 */
export const isEffortOption = (v: unknown): v is EffortOption =>
  isEffort(v) || isUltracode(v)

/**
 * Whether `id` can run ultracode. Ultracode requires an xhigh-capable model
 * (the SDK rejects it otherwise), so this is defined against the SAME matrix as
 * everything else: ultracode-capable ⟺ the model supports xhigh. Today that is
 * Fable 5 / Opus 4.7 / Opus 4.8.
 */
export const modelSupportsUltracode = (id: string): boolean =>
  (effortsForModel(id) as ReadonlyArray<string>).includes("xhigh")

/**
 * The ordered effort-dropdown options the hello frame advertises for `id`: the
 * real effort levels, plus ULTRACODE appended for xhigh-capable models. Empty
 * when the model takes no effort param (e.g. Haiku).
 *
 * This is the MENU list (display + wire) — distinct from effortsForModel(), the
 * clamp/Options.effort matrix. Ultracode is appended LAST (the strongest
 * option) rather than prepended, so it never becomes a `<select>`'s default
 * value (which falls back to options[0] when no effort is persisted). The UI
 * may still style it as the headline pick.
 */
export const effortOptionsForModel = (id: string): ReadonlyArray<EffortOption> => {
  const base = effortsForModel(id)
  return modelSupportsUltracode(id) ? [...base, ULTRACODE] : base
}

/**
 * The subset of SDK `Settings` keys ultracode toggles. Declared structurally so
 * this pure module need not import the SDK — both consumers
 * (`buildSessionOptions` → `sdkOptions.settings`, `setThreadConfig` →
 * `handle.applyFlagSettings(...)`) accept a partial `Settings`, and every key
 * here is a valid `Settings` key, so it flows by structural typing.
 */
// A `type` alias (not an `interface`): the SDK's applyFlagSettings takes a
// mapped `Partial<Settings>` that carries a string index signature, and an
// interface is not assignable to an index-signatured target (it gets no
// implicit index signature) whereas an object-literal type alias is.
export type UltracodeSettings = {
  readonly enableWorkflows: boolean
  readonly ultracode: boolean
  /** ultracode implies xhigh; pin it for robustness if you choose. */
  readonly effortLevel?: "low" | "medium" | "high" | "xhigh"
  /** SDK default is true (typing "ultracode" in any prompt opts that turn in). */
  readonly workflowKeywordTriggerEnabled?: boolean
}

/**
 * Demux a dropdown "ultracode" pick into the Agent SDK `Settings` partial that
 * turns the mode on. This is the KEYSTONE of the feature: the single point
 * where "the dropdown says ultracode" becomes "the SDK behaves as ultracode".
 *
 * SDK contract (sdk.d.ts → interface Settings):
 *   • enableWorkflows               — gates the Workflows feature
 *   • ultracode                     — xhigh effort + standing orchestration
 *   • effortLevel ('low'..'xhigh')  — ultracode implies 'xhigh'
 *   • workflowKeywordTriggerEnabled — "ultracode" keyword opt-in (SDK default true)
 *
 * NOTE: enabling the mode is necessary but not sufficient — the session must
 * also expose the `Workflow` built-in tool (added in buildSessionOptions). The
 * tool set is fixed at query construction and cannot be added by
 * applyFlagSettings, so a mid-thread switch enables the mode live but full
 * orchestration tooling lands on the next thread rebuild.
 *
 * Decisions baked in (chosen 2026-06-13):
 *   • enableWorkflows + ultracode — REQUIRED; together they ARE the mode
 *     (ultracode no-ops without workflows enabled).
 *   • effortLevel — left implicit; ultracode already drives xhigh today.
 *   • workflowKeywordTriggerEnabled: false — the effort dropdown is the
 *     deliberate, ONLY entry point. Otherwise the SDK default (true) lets the
 *     literal word "ultracode" in any chat message spin up a workflow fleet on
 *     a thread the operator never opted into — an unwanted cost/blast-radius
 *     path, especially given Luna's un-railed web egress + file read.
 */
export const ultracodeFlagSettings = (): UltracodeSettings => ({
  enableWorkflows: true,
  ultracode: true,
  workflowKeywordTriggerEnabled: false,
})
