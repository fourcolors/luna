/**
 * MemoryRouter — dispatches reads/writes across backends by namespace rule.
 *
 * Registration: `{ pattern, backend }` pairs. `pattern` is a glob-ish
 * string supporting `*` suffix wildcard (e.g. `"session:*"`). The first
 * matching rule wins; a default rule with pattern `"*"` is required.
 *
 * Writes: route by `rec.namespace`. Reads by `id` fall through all
 * backends in registration order (the router doesn't know ahead of time
 * which backend owns a given id — backends should namespace their ids
 * to avoid collisions, but the router is tolerant).
 */
import { Context, Effect, Stream } from "effect"
import { createHash } from "node:crypto"
import {
  MemoryBackendError,
  type ClockService,
  type ObservabilityApi,
} from "@luna/core"
import { hasVectorSearch, type MemoryBackend, type MemorySearchArgs } from "./backend.js"
import type {
  MemoryExport,
  MemoryQuery,
  MemoryRecord,
} from "./types.js"
import { matchesMemoryScope } from "./types.js"

export interface Rule {
  readonly pattern: string
  readonly backend: MemoryBackend
}

/**
 * Optional instrumentation hooks for `makeRouter`. When provided, every
 * `search()` call emits a `RetrievalCallEvent` to ObservabilityService when
 * the stream terminates (success, error, or empty). Captured at construction
 * — no Tag plumbing in the hot path. Mirrors the cost-store-sqlite pattern.
 */
export interface RouterOptions {
  readonly observability: ObservabilityApi
  readonly clock: ClockService
  readonly embedderInfo: {
    readonly provider: string
    readonly model: string
    readonly dimension: number
  }
}

/**
 * Caps for caller-supplied counts. Internal callers ask for at most a few
 * dozen search hits (50 for the diagnostic sweep) and a few thousand
 * query rows (the memory browser's offset+limit over-fetch), so these
 * bounds sit well above legitimate use.
 */
const MAX_SEARCH_TOP_K = 1000
const MAX_QUERY_LIMIT = 10000

/**
 * Normalize a caller-supplied count (search topK, query limit) before it
 * reaches a backend or a slice/take. The WS memory-search frame carries
 * client-supplied topK unvalidated, and JSON `1e999` parses to Infinity:
 * a negative count hits JS `slice(0, -1)` semantics (all but the last
 * row) and SQLite `LIMIT -1` (unlimited), while Infinity/huge values
 * disable the cap entirely and return the whole store. Non-finite values
 * fall back (mirroring asClampedInt in apps/server core-apps), fractions
 * truncate, and the result clamps to [0, max].
 */
function normalizeCount(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  const n =
    value !== undefined && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(0, n))
}

function matchesPattern(pattern: string, namespace: string): boolean {
  if (pattern === "*") return true
  if (pattern.endsWith(":*")) {
    const prefix = pattern.slice(0, -1) // keep the ":"
    return namespace === pattern.slice(0, -2) || namespace.startsWith(prefix)
  }
  return pattern === namespace
}

export interface MemoryRouter {
  readonly put: (rec: MemoryRecord) => Effect.Effect<void, MemoryBackendError>
  readonly get: (
    id: string,
  ) => Effect.Effect<MemoryRecord | null, MemoryBackendError>
  readonly query: (q: MemoryQuery) => Stream.Stream<MemoryRecord, MemoryBackendError>
  readonly delete: (id: string) => Effect.Effect<boolean, MemoryBackendError>
  readonly backendFor: (namespace: string) => MemoryBackend
  readonly exportAll: () => Effect.Effect<
    ReadonlyArray<MemoryExport>,
    MemoryBackendError
  >
  /**
   * Vector search across the namespace's matched backend. If the backend
   * isn't vector-capable, the stream fails with MemoryBackendError("router",
   * "no vector backend for namespace X"). If no namespace is provided, the
   * router fans out to ALL vector-capable backends (Stream.mergeAll); if
   * none are registered, fails with the same error.
   *
   * `mode: "vec"` (default) does pure cosine ranking. `"hybrid"` (Phase 26)
   * fuses BM25 (FTS5) with vec ranking via Reciprocal Rank Fusion on
   * backends that support it (currently `SqliteVectorBackend`). `"bm25"`
   * (bench harness) ranks purely by FTS5 lexical match, skipping the query
   * embedding entirely. Backends that don't support a mode fail with
   * `MemoryBackendError`; the router does not silently fall back to vec-only.
   */
  readonly search: (args: MemorySearchArgs) => Stream.Stream<
    { readonly record: MemoryRecord; readonly score: number },
    MemoryBackendError
  >
}

export function makeRouter(
  rules: ReadonlyArray<Rule>,
  opts?: RouterOptions,
): MemoryRouter {
  if (rules.length === 0) {
    throw new Error("MemoryRouter: at least one rule required")
  }
  if (!rules.some((r) => r.pattern === "*")) {
    throw new Error("MemoryRouter: a default rule (pattern:'*') is required")
  }

  const backendFor = (namespace: string): MemoryBackend => {
    for (const rule of rules) {
      if (matchesPattern(rule.pattern, namespace)) return rule.backend
    }
    // Unreachable because "*" is required, but TS wants it.
    throw new Error(`MemoryRouter: no backend matched namespace ${namespace}`)
  }

  // Fan-out ranking: Stream.mergeAll interleaves the per-backend streams
  // without comparing scores or timestamps, so a plain take() on the
  // merged stream would keep the first arrivals instead of the best rows
  // (e.g. a 0.2 hit emitted before a 0.9 hit wins topK: 1). Each backend
  // already caps its own output at the requested limit/topK, so the
  // merged set is bounded (limit/topK per backend); collect it, rank it
  // globally, then take. A backend failure still fails the whole stream
  // via runCollect, matching mergeAll's failure behavior (minus partial
  // emission before the failure, which no caller relies on).
  const takeRanked = <A>(
    stream: Stream.Stream<A, MemoryBackendError>,
    limit: number,
    compare: (a: A, b: A) => number,
  ): Stream.Stream<A, MemoryBackendError> =>
    Stream.unwrap(
      stream.pipe(
        Stream.runCollect,
        Effect.map((chunk) =>
          Stream.fromIterable(Array.from(chunk).sort(compare).slice(0, limit)),
        ),
      ),
    )

  const put: MemoryRouter["put"] = (rec) => backendFor(rec.namespace).put(rec)

  const get: MemoryRouter["get"] = (id) =>
    Effect.gen(function* () {
      for (const rule of rules) {
        const hit = yield* rule.backend.get(id)
        if (hit) return hit
      }
      return null
    })

  const query: MemoryRouter["query"] = (q) => {
    // Normalize the limit before any backend sees it (see
    // normalizeCount). An unset limit stays uncapped, and an explicit 0
    // keeps its existing backend-defined contract (see below); a
    // negative or non-finite limit is invalid input and fails closed
    // with no rows rather than slice/LIMIT semantics returning the
    // whole store.
    // limit < 1 also covers a fractional limit below 1, which would
    // otherwise normalize to the backend-defined limit-0 contract
    // (uncapped on in-memory) instead of failing closed. An explicit
    // integer 0 is the one case that keeps that contract.
    if (
      q.limit !== undefined &&
      q.limit !== 0 &&
      (!Number.isFinite(q.limit) || q.limit < 1)
    ) {
      return Stream.empty
    }
    const limit =
      q.limit === undefined
        ? undefined
        : normalizeCount(q.limit, 0, MAX_QUERY_LIMIT)
    const queryArgs: MemoryQuery =
      limit === undefined || limit === q.limit ? q : { ...q, limit }
    if (q.namespace !== undefined) {
      return backendFor(q.namespace).query(queryArgs)
    }
    // No namespace filter → fan out across all backends and merge.
    // Each backend applies `limit` to its own results, so without a
    // cap here the merged stream returns up to limit-per-backend.
    // Cap the merged stream at the requested limit, ranked newest-first
    // (each backend already orders its own results by updatedAt desc, so
    // the global newest-first order is the merge of those orders).
    // Note on limit 0: an unset limit means uncapped; a limit of 0 is
    // NOT uniformly uncapped across backends (in-memory treats 0 as
    // uncapped, sqlite-vector applies LIMIT 0 and returns no rows), so
    // the router only treats an unset limit as uncapped here and leaves
    // the 0 contract to the backends.
    const streams = rules.map((r) => r.backend.query(queryArgs))
    const merged = Stream.mergeAll(streams, { concurrency: rules.length })
    return limit
      ? takeRanked(merged, limit, (a, b) => b.updatedAt - a.updatedAt)
      : merged
  }

  const del: MemoryRouter["delete"] = (id) =>
    Effect.gen(function* () {
      for (const rule of rules) {
        const hit = yield* rule.backend.delete(id)
        if (hit) return true
      }
      return false
    })

  const exportAll: MemoryRouter["exportAll"] = () =>
    Effect.gen(function* () {
      const out: MemoryExport[] = []
      for (const rule of rules) {
        const env = yield* rule.backend.exportAll()
        out.push(env)
      }
      return out
    })

  const search: MemoryRouter["search"] = (args) => {
    // Normalize before the backend or any slice/take sees the count
    // (see normalizeCount): topK arrives unvalidated from the WS
    // memory-search frame.
    const requestedTopK = normalizeCount(args.topK, 10, MAX_SEARCH_TOP_K)
    // Scope is pushed to the backend. Keyed queries and FTS filter by scope
    // in SQL before ranking. The HNSW vector path still ranks globally then
    // prunes by scope (vectorlite limitation), so the 4x over-fetch below
    // mitigates starvation there. The post-filter is a safety net for
    // backends that ignore the scope arg entirely.
    const backendArgs = {
      ...args,
      topK:
        args.scope !== undefined
          ? Math.max(requestedTopK * 4, 20)
          : requestedTopK,
    }
    const inner = ((): Stream.Stream<
      { readonly record: MemoryRecord; readonly score: number },
      MemoryBackendError
    > => {
      if (args.namespace !== undefined) {
        const backend = backendFor(args.namespace)
        if (!hasVectorSearch(backend)) {
          return Stream.fail(
            new MemoryBackendError({
              backend: "router",
              op: "search",
              namespace: args.namespace,
              cause: new Error(
                `no vector backend for namespace ${args.namespace}`,
              ),
            }),
          )
        }
        return backend.search(backendArgs)
      }
      // No namespace → fan out across every vector-capable backend.
      const vecBackends = rules
        .map((r) => r.backend)
        .filter(hasVectorSearch)
      if (vecBackends.length === 0) {
        return Stream.fail(
          new MemoryBackendError({
            backend: "router",
            op: "search",
            cause: new Error("no vector backends registered"),
          }),
        )
      }
      const streams = vecBackends.map((b) => b.search(backendArgs))
      return Stream.mergeAll(streams, { concurrency: vecBackends.length })
    })()

    // Without a scope the per-backend topK cap is not a total cap: fan-out
    // would return up to topK-per-backend. Cap the merged stream at the
    // requested topK, ranked by score desc across backends (see
    // takeRanked: a plain take would keep first arrivals, not best hits).
    // With a namespace the single backend already caps at topK, so the
    // take is a no-op there. The scoped path keeps its existing
    // filter-then-take shape (pre-existing behavior, unchanged here).
    const scoped =
      args.scope === undefined
        ? args.namespace === undefined
          ? takeRanked(inner, requestedTopK, (a, b) => b.score - a.score)
          : inner.pipe(Stream.take(requestedTopK))
        : inner.pipe(
            Stream.filter((hit) => matchesMemoryScope(hit.record, args.scope!)),
            Stream.take(requestedTopK),
          )

    if (opts === undefined) return scoped

    // Instrumented path: accumulate per-call stats via Stream.tap, then emit
    // a RetrievalCallEvent once when the stream terminates. Status flips to
    // "error" via Stream.tapError; success is the default (interruption is
    // treated as success since no error occurred).
    const startMs = Date.now()
    let candidateCount = 0
    let topScore: number | undefined
    let status: "success" | "error" = "success"

    const emit = Effect.gen(function* () {
      const ts = yield* opts.clock.nowIso()
      const queryDigest = createHash("sha256")
        .update(args.queryText)
        .digest("hex")
        .slice(0, 16)
      yield* opts.observability.emit({
        ts,
        kind: "RetrievalCall",
        level: "info",
        mode: args.mode ?? "vec",
        queryDigest,
        embedderProvider: opts.embedderInfo.provider,
        embedderModel: opts.embedderInfo.model,
        embedderDimension: opts.embedderInfo.dimension,
        candidateCount,
        ...(topScore !== undefined ? { topScore } : {}),
        ...(args.namespace !== undefined ? { namespace: args.namespace } : {}),
        durationMs: Date.now() - startMs,
        status,
      })
    })

    return scoped.pipe(
      Stream.tap((hit) =>
        Effect.sync(() => {
          candidateCount++
          if (topScore === undefined || hit.score > topScore) {
            topScore = hit.score
          }
        }),
      ),
      Stream.tapError(() => Effect.sync(() => { status = "error" })),
      Stream.ensuring(emit),
    )
  }

  return { put, get, query, delete: del, backendFor, exportAll, search }
}

/**
 * MemoryRouterTag — Effect Context Tag for the MemoryRouter.
 *
 * Additive in Phase 25b; the existing `MemoryRouter` interface and
 * `makeRouter` factory are unchanged. Use the `MemoryLayer` composition
 * helper (`./layer.ts`) to build a Layer that provides this Tag.
 *
 * Note: uses `Context.Service` rather than a class Tag because the
 * Service identity is structural (the `MemoryRouter` interface), not a
 * class wrapping its own implementation — mirroring the SDKAdapter
 * Tag-aliasing convention in `packages/core/src/session/session-service.ts`.
 */
export const MemoryRouterTag = Context.Service<MemoryRouter>(
  "luna/MemoryRouter",
)
