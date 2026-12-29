/**
 * SqliteVectorBackend — sqlite-backed memory backend with vector search.
 *
 * Phase 25 (advisor verdict ⚠️ MODIFY):
 *   - Owns BOTH `memory_keyed` and `memory_vectors` tables in one DB.
 *   - Auto-embeds on `put()` ONLY when `rec.content.text` is a string.
 *     Records without text are keyed-only (no row in memory_vectors).
 *
 * Phase 27 (vector scale-up — Vectorlite HNSW):
 *   - On Layer build, attempt to load the Vectorlite SQLite extension via
 *     `vectorlite-init.ts` (process-wide one-shot — `Database.setCustomSQLite`
 *     must run before the first `new Database()`). On macOS this requires
 *     Homebrew's libsqlite3 (`/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib`)
 *     because Apple's stock libsqlite3 ships with `SQLITE_OMIT_LOAD_EXTENSION`.
 *   - When the extension loads: create `memory_vectors_hnsw` (vectorlite v-table)
 *     and AFTER INSERT/DELETE/UPDATE triggers on `memory_vectors` keep it in
 *     sync. Idempotent backfill on open (`INSERT … SELECT … WHERE rowid NOT IN`)
 *     covers pre-Phase-27 dbs.
 *   - When the extension does NOT load (non-bun runtime, missing brew sqlite,
 *     missing prebuilt, init too late, etc.): warn ONCE and fall back to the
 *     naive `SELECT * → JS cosine → topK` ranker. Per §6.1 this is a graceful
 *     degradation — never raises a `MemoryBackendError`.
 *   - With HNSW active, ranking uses `knn_search(embedding, knn_param(?, K))`
 *     against the v-table. Vectorlite returns L2² distance; embeddings are
 *     L2-normalized upstream so we recover cosine similarity via
 *     `score = 1 - distance / 2`.
 *   - Naive cosine wall (pre-Phase-27 fallback path): ~1k records / 372ms p95
 *     per Operator's `sqlite-vec-scaling` skill. With HNSW: 0.037ms p95 @ 10k
 *     measured on arm64-darwin (same skill).
 *   - search() honors namespace filter via SQL `WHERE namespace = ?`.
 *   - search() supports every `MemorySearchMode` (@luna/core). `"hybrid"` (Phase 26)
 *     fuses BM25 (FTS5 over `text`) with cosine vector ranking via
 *     Reciprocal Rank Fusion (k=60). Backends that don't have FTS5 in
 *     scope MUST fail; we never silently degrade.
 *   - `"bm25"` (bench harness, additive) ranks purely by the existing FTS5
 *     bm25() ordering, skipping the query-embedding call and vector scoring
 *     entirely. Useful for isolating lexical recall from embedding quality.
 *
 * Schema (DESIGN.md §5.1 reserved this; we add the indexes):
 *
 *   CREATE TABLE memory_vectors (
 *     id            TEXT PRIMARY KEY REFERENCES memory_keyed(id) ON DELETE CASCADE,
 *     namespace     TEXT NOT NULL,
 *     embedding     BLOB NOT NULL,
 *     dimension     INTEGER NOT NULL,
 *     text          TEXT NOT NULL,
 *     ts            INTEGER NOT NULL
 *   );
 *   CREATE INDEX idx_vectors_ns ON memory_vectors(namespace);
 *
 * Tests skip-if when not running under bun (same pattern as SqliteBackend).
 */
import { Context, Effect, Layer, Stream } from "effect"
import {
  EmbedderService,
  LunaSqliteBootstrap,
  MemoryBackendError,
  bufferToFloat32,
  cosineSimilarity,
  float32ToBuffer,
} from "@luna/core"
import {
  MEMORY_ENVELOPE_VERSION,
  effectiveMemoryScope,
  matchesQuery,
  type MemoryExport,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScopeQuery,
} from "../types.js"
import {
  backfillVectorScopes,
  ensureMemoryVectorSchema,
  extractEnrichmentPhrases,
  extractMemoryText,
  formatMemoryQueryEmbeddingInput,
  formatMemoryRecordEmbeddingInput,
  hashEmbeddingInput,
} from "./sqlite-vector-maintenance.js"
import {
  backfillHnswIfEmpty,
  fingerprintHnswSource,
  probeHnswPopulation,
  readDataVersion,
} from "./hnsw-backfill.js"
import type { MemorySearchArgs } from "../backend.js"
import {
  HYBRID_WEIGHTED_DEFAULTS,
  expansionMatch,
  extractTerms,
  minMatchTermsMatch,
  quoteFts,
  termsMatch,
  weightedRrf,
} from "../lexical-query.js"
import {
  deriveHnswSidecarPath,
  discardSidecar,
  isHnswSidecarTrusted,
  removeHnswMeta,
  secureSidecar,
  statHnswSidecar,
  writeHnswMeta,
} from "./hnsw-sidecar.js"

export interface SqliteVectorBackendApi {
  readonly backendName: "sqlite-vector"
  /**
   * True when the Vectorlite HNSW v-table loaded successfully on this DB
   * connection (Phase 27 fast path active). False when the backend fell back
   * to naive in-process cosine ranking (extension-load failure, non-bun
   * runtime, missing brew sqlite, etc.). Operators / tests can read this to
   * detect the dev-time race the Phase 27a bootstrap Layer was added to fix.
   */
  readonly hnswEnabled: boolean
  readonly put: (rec: MemoryRecord) => Effect.Effect<void, MemoryBackendError>
  readonly get: (
    id: string,
  ) => Effect.Effect<MemoryRecord | null, MemoryBackendError>
  readonly query: (q: MemoryQuery) => Stream.Stream<MemoryRecord, MemoryBackendError>
  readonly delete: (id: string) => Effect.Effect<boolean, MemoryBackendError>
  readonly exportAll: () => Effect.Effect<MemoryExport, MemoryBackendError>
  readonly importAll: (
    env: MemoryExport,
  ) => Effect.Effect<number, MemoryBackendError>
  readonly search: (args: MemorySearchArgs) => Stream.Stream<
    { readonly record: MemoryRecord; readonly score: number },
    MemoryBackendError
  >
  readonly close: () => Effect.Effect<void>
}

interface DbRow {
  id: string
  namespace: string
  kind: string
  content_json: string
  schema_version: number
  created_at: number
  updated_at: number
  tags_json: string
  scope_json: string | null
  provenance_json: string | null
  superseded_by: string | null
}

interface VecRow {
  id: string
  namespace: string
  embedding: Uint8Array | Buffer
  dimension: number
  text: string
}

function rowToRecord(row: DbRow): MemoryRecord {
  return {
    id: row.id,
    namespace: row.namespace,
    kind: row.kind,
    content: JSON.parse(row.content_json),
    schemaVersion: row.schema_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    tags: JSON.parse(row.tags_json) as ReadonlyArray<string>,
    ...(row.scope_json !== null
      ? {
          scope: JSON.parse(
            row.scope_json,
          ) as NonNullable<MemoryRecord["scope"]>,
        }
      : {}),
    ...(row.provenance_json !== null
      ? {
          provenance: JSON.parse(
            row.provenance_json,
          ) as NonNullable<MemoryRecord["provenance"]>,
        }
      : {}),
    ...(row.superseded_by !== null ? { supersededBy: row.superseded_by } : {}),
  }
}

function asError(op: string, cause: unknown): MemoryBackendError {
  return new MemoryBackendError({ backend: "sqlite-vector", op, cause })
}

// Warn-once flag (process-scoped). The fallback path is fine; the operator
// just needs to know about it once so they can investigate if unexpected.
let _vectorliteFallbackWarned = false
function warnFallbackOnce(reason: string): void {
  if (_vectorliteFallbackWarned) return
  _vectorliteFallbackWarned = true
  // eslint-disable-next-line no-console
  console.warn(
    `[luna/sqlite-vector] Vectorlite HNSW unavailable (${reason}); ` +
      `falling back to naive in-process cosine ranking.`,
  )
}

// Separate one-shot for sidecar discards. A discard is a routine, expected
// event (first boot after a status run, untrusted/stale sidecar) that
// rebuilds the graph (not a fallback to naive ranking), so it must neither
// print the naive-fallback message nor consume warnFallbackOnce's flag,
// which would silently swallow a genuine later fallback warning.
let _sidecarDiscardWarned = false
function warnSidecarDiscardOnce(reason: string): void {
  if (_sidecarDiscardWarned) return
  _sidecarDiscardWarned = true
  // eslint-disable-next-line no-console
  console.warn(`[luna/sqlite-vector] ${reason}.`)
}

/** Test-only: reset the one-shot warning flags. Not exported from package index. */
export function _resetSqliteVectorWarnFlagsForTests(): void {
  _vectorliteFallbackWarned = false
  _sidecarDiscardWarned = false
}

// NOTE: text extraction for embedding lives in sqlite-vector-maintenance.ts
// as `extractMemoryText` (kind-aware: beliefs embed `content.statement`).
// Do not add a second local copy here; the write path and the maintenance
// paths must agree on what is searchable.

// Enrichment phrase extraction lives in sqlite-vector-maintenance.ts
// (`extractEnrichmentPhrases`) next to the FTS schema it feeds.

export class SqliteVectorBackend extends Context.Service<SqliteVectorBackend, SqliteVectorBackendApi>()("luna/SqliteVectorBackend") {
  /**
   * Build a sqlite-vector-backed Layer. Requires `EmbedderService` from
   * environment. `dbPath` can be `":memory:"` for ephemeral databases.
   *
   * `opts.exactScanMaxRows` (default 2000): with HNSW on, a namespace/scope
   * filtered search whose filter matches at most this many rows is ranked
   * by an exact scan instead of HNSW. Tests lower it to 0 to exercise the
   * HNSW over-fetch loop without inserting thousands of rows.
   */
  static fromPath(
    dbPath: string,
    opts: { readonly exactScanMaxRows?: number } = {},
  ): Layer.Layer<
    SqliteVectorBackend,
    MemoryBackendError,
    EmbedderService | LunaSqliteBootstrap
  > {
    return Layer.effect(
      SqliteVectorBackend,
      Effect.gen(function* () {
        const embedder = yield* EmbedderService

        // Phase 27a: the process-wide `setCustomSQLite()` swap is now
        // owned by `LunaSqliteBootstrap` (Tag in @luna/core, Live Layer
        // in @luna/memory). Pulling the Tag here BEFORE the dynamic
        // `import("bun:sqlite")` makes ordering explicit in the type
        // system: any composition that wires this backend MUST also
        // provide `LunaSqliteBootstrapLive`, which runs first. Single
        // source of truth — no double init path.
        const vlInit = yield* LunaSqliteBootstrap

        const bunSqliteSpec = "bun:sqlite"
        const mod = yield* Effect.tryPromise({
          try: () =>
            (import(/* @vite-ignore */ bunSqliteSpec) as Promise<unknown>),
          catch: (cause) => asError("import", cause),
        })
        const Database = (mod as { default?: unknown; Database?: unknown })
          .Database as new (p: string) => {
            run: (sql: string) => void
            query: (sql: string) => {
              get: (...p: unknown[]) => unknown
              all: (...p: unknown[]) => unknown[]
              run: (...p: unknown[]) => { changes: number }
            }
            close: () => void
          }

        if (!Database) {
          yield* Effect.fail(
            asError(
              "import",
              new Error("bun:sqlite has no Database export"),
            ),
          )
        }

        const db = new Database(dbPath)
        db.run("PRAGMA foreign_keys = ON")
        // Wait for a contended write lock (e.g. a concurrent `luna memory`
        // maintenance connection) rather than failing fast with SQLITE_BUSY.
        db.run("PRAGMA busy_timeout = 5000")
        // Load the vectorlite extension (or drop the stale HNSW objects)
        // BEFORE any statement against memory_vectors is prepared: a
        // previous HNSW-enabled open leaves the sync triggers in the
        // schema, and preparing a statement that touches memory_vectors
        // resolves those trigger bodies. With the extension not yet
        // loaded that throws 'no such module: vectorlite' — e.g. the
        // scope backfill below dies on any pre-existing scope-less row
        // instead of backfilling it, so the backend cannot boot at all.
        // (Each Database needs its own loadExtension() call even when
        // vlInit succeeded process-wide; see the setup block below.)
        // Drop the HNSW v-table + its three sync triggers. Defined here
        // (not in the setup block below) so the open-time extension
        // handling above can also use it; the setup block's
        // spec-mismatch path, corruption recovery, and catch-block
        // teardown share this one definition so the four DROPs can't
        // drift out of sync.
        const dropHnswObjects = (): void => {
          db.run(`DROP TRIGGER IF EXISTS memory_vectors_hnsw_ai`)
          db.run(`DROP TRIGGER IF EXISTS memory_vectors_hnsw_ad`)
          db.run(`DROP TRIGGER IF EXISTS memory_vectors_hnsw_au`)
          db.run(`DROP TABLE IF EXISTS memory_vectors_hnsw`)
        }
        if (vlInit.ok) {
          try {
            ;(db as unknown as { loadExtension: (p: string) => void })
              .loadExtension(vlInit.path)
          } catch {
            // The load failed after vlInit succeeded (e.g. the vectorlite
            // .so cannot load on this connection: Homebrew sqlite ABI skew
            // vs the prebuilt). The setup block below falls back to naive
            // cosine ranking when v-table setup fails — but only if no stale
            // HNSW trigger bodies are left for the schema/scope work below
            // to resolve: drop them now, mirroring the !vlInit.ok branch.
            // Best-effort: the triggers are dropped first, so even if the
            // v-table DROP itself throws (no such module), no later
            // statement can hit a stale trigger.
            try {
              dropHnswObjects()
            } catch {
              /* best-effort */
            }
          }
        } else {
          // Same prepare-time hazard on the naive path: drop the stale
          // triggers/v-table up front so the schema and backfill work
          // below never resolve a vectorlite trigger body. Best-effort:
          // the triggers are dropped first, so even if the v-table DROP
          // itself throws, no later statement can hit a stale trigger.
          try {
            dropHnswObjects()
          } catch {
            /* best-effort */
          }
        }
        ensureMemoryVectorSchema(db)
        // Denormalized scope columns predate some vector rows; backfill once
        // (no-op when every row already carries its effective scope).
        backfillVectorScopes(db)
        // Compute the HNSW sidecar path up-front so the close-time
        // chmod can see it (vectorlite is *supposed* to write the file on
        // db.close(), but the flush is best-effort — see below).
        // Null for in-memory / special-URI DBs — secureSidecar no-ops.
        //
        // NOTE (2026-09-12): The close-time sidecar flush does NOT reliably
        // happen when this backend's full set of prepared statements is
        // active. Bisection showed: with only the base statements the
        // sidecar flushes; adding the new scoped/hash statements back (in
        // any combination of 2+ groups) prevents vectorlite from ever
        // opening the sidecar file (verified via strace — zero openat
        // attempts). The mechanism is unclear (finalizing statements before
        // close does not help), but the RELIABLE contract is: memory_vectors
        // is the canonical store, and backfillHnswIfEmpty rebuilds the HNSW
        // index on open when the sidecar is missing/empty. Tests 7k/7l/7m
        // assert the rebuild behavior, not the flush.
        const sidecarPath = deriveHnswSidecarPath(dbPath)
        // Set once HNSW + sidecar setup completed on open: the dimension the
        // graph covers and PRAGMA data_version as read BEFORE the open-time
        // validation. Null when there is no sidecar to vouch for.
        let hnswProvenance: { dimension: number; dataVersion: number } | null =
          null
        // Close the connection (vectorlite flushes the sidecar here) and
        // record which sidecar file we flushed, so the next open can tell it
        // apart from one a second connection rewrote later. Idempotent: both
        // the scope finalizer and `close()` route through here.
        let closed = false
        const closeAndRecordSidecar = (): void => {
          if (closed) return
          closed = true
          let before: {
            stat: string | null
            source: string
            clean: boolean
          } | null = null
          if (hnswProvenance !== null && sidecarPath !== null) {
            try {
              before = {
                stat: statHnswSidecar(sidecarPath),
                source: fingerprintHnswSource(db, hnswProvenance.dimension),
                // False when another connection committed to the DB while we
                // were open: our graph then misses (or holds stale) rows.
                clean: readDataVersion(db) === hnswProvenance.dataVersion,
              }
            } catch {
              before = null
            }
          }
          db.close()
          if (sidecarPath === null) return
          secureSidecar(sidecarPath)
          if (hnswProvenance === null) return
          const after = statHnswSidecar(sidecarPath)
          // Only vouch for a file this close actually wrote. If the flush
          // was skipped (see the NOTE above) the file is an older graph, and
          // pairing it with today's rows would bless a stale snapshot.
          // Known narrow race: stat cannot tell our flush from a foreign
          // connection that rewrote the sidecar between the before-stat and
          // here without committing to the DB (data_version stays clean),
          // so we would vouch for its file; no ordering of these stats closes it.
          const rewritten = after !== (before?.stat ?? null)
          if (rewritten && after !== null && before !== null && before.clean) {
            writeHnswMeta(sidecarPath, {
              dimension: hnswProvenance.dimension,
              sidecar: after,
              source: before.source,
            })
          } else if (rewritten || before === null || !before.clean) {
            removeHnswMeta(sidecarPath)
          }
        }
        yield* Effect.addFinalizer(() => Effect.sync(closeAndRecordSidecar))

        // The extension was loaded on this connection right after open
        // (see above). Even if vlInit succeeded earlier (process-wide
        // setCustomSQLite), each Database needs its own loadExtension()
        // call, which is why the load lives at open time rather than here.
        let hnswEnabled = false
        if (vlInit.ok) {
          try {
            // The extension was already loaded on this connection right
            // after open (see above) so trigger bodies resolve during
            // the schema/scope work; do not load it a second time here.
            // Baseline for "did another connection commit while we were open"
            // (checked at close, see closeAndRecordSidecar). Read before any
            // open-time validation so a concurrent write cannot slip between.
            const dataVersionAtOpen = readDataVersion(db)
            // Sidecar policy (Phase 27e — persistent HNSW):
            //
            // Vectorlite's third CREATE-time argument is the
            // `index_file_path` — when provided, vectorlite loads the
            // graph from the file on connection open and rewrites it on
            // close. With persistence active the per-connection backfill
            // cost (O(N · log N · M) per open) becomes a one-time
            // construction cost amortized across every subsequent boot
            // and every short-lived maintenance connection.
            //
            // `sidecarPath` is hoisted above the finalizer so close-time
            // chmod can see it. It is null for in-memory / special-URI
            // DBs (`:memory:`, `""`, anything starting with `:`); the
            // legacy memory-only v-table is created in that case and
            // the backfill below still self-heals on every open. For
            // disk-backed DBs the sidecar lives next to the db file
            // (`memory.db.hnsw.bin`) so it's globbable for backup ops.

            // Drop-and-recreate trigger: a v-table from a prior boot
            // that doesn't match the current spec (different embedding
            // dimension, OR memory-only when we now want a sidecar, OR
            // wrong sidecar path) must be torn down before CREATE — the
            // `IF NOT EXISTS` clause turns CREATE into a no-op when the
            // table already exists, regardless of its parameters.
            // Single-quote-escaped sidecar path as it appears VERBATIM in
            // `sqlite_master.sql` — sqlite stores the CREATE text we typed,
            // with embedded `'` doubled. Both the CREATE below and the
            // existing-spec match must use this form; comparing against the
            // raw path would spuriously miss any dbPath containing an
            // apostrophe (`/Users/o'brien/...`), forcing a needless
            // DROP+recreate on every open and defeating persistence.
            const escapedSidecar =
              sidecarPath !== null ? sidecarPath.replace(/'/g, "''") : null

            const existingHnsw = db
              .query(
                `SELECT sql FROM sqlite_master
                  WHERE type='table' AND name='memory_vectors_hnsw'`,
              )
              .get() as { sql: string | null } | null | undefined
            const existingMatches = (sql: string): boolean => {
              if (!sql.includes(`float32[${embedder.dimension}]`)) return false
              if (escapedSidecar === null) {
                // We want memory-only. Existing must not reference a path.
                return !/'[^']+'/.test(sql)
              }
              // We want a specific sidecar path. Match the escaped literal
              // as stored verbatim in sqlite_master (handles apostrophes).
              return sql.includes(escapedSidecar)
            }
            if (existingHnsw?.sql != null && !existingMatches(existingHnsw.sql)) {
              dropHnswObjects()
            }

            // CREATE + corruption recovery.
            //
            // Vectorlite defers sidecar-file deserialization: CREATE
            // VIRTUAL TABLE succeeds even when the file is garbage, and
            // the deserialization error ("Failed to load index from
            // file: Index seems to be corrupted or unsupported") fires
            // on the first knn_search / INSERT against the v-table.
            // So we CREATE, then probe with knn_search(k=1) against any
            // stored embedding — that's where corruption surfaces. If
            // the probe throws AND we have a sidecar, we treat it as
            // corruption: drop everything, discard the sidecar, and
            // retry CREATE empty. `knownPopulated` stays false on this
            // path, so the `backfillHnswIfEmpty` call below rebuilds the
            // graph from `memory_vectors` (the canonical source of truth)
            // and vectorlite re-serializes a healthy sidecar on close.
            //
            // The retry is bounded to a single attempt — if recreating
            // also throws, the surrounding try/catch falls back to the
            // naive in-process cosine path.
            // max_elements is required at create-time; 100k is well above any
            // realistic single-process working set and small in memory. The
            // optional third arg is the sidecar `index_file_path` (omitted for
            // the memory-only path).
            const createSql = `CREATE VIRTUAL TABLE IF NOT EXISTS memory_vectors_hnsw
                 USING vectorlite(embedding float32[${embedder.dimension}],
                                  hnsw(max_elements=100000)${
                                    escapedSidecar !== null
                                      ? `,\n                                  '${escapedSidecar}'`
                                      : ""
                                  })`
            db.run(createSql)

            // Sidecar trust check. The persisted graph can be a STALE
            // snapshot, not just empty or corrupt: vectorlite rewrites the
            // sidecar from whichever connection closes last, and a second
            // connection (e.g. `luna memory status`) holds its own in-memory
            // graph from an earlier moment. If that connection closes after
            // the server, its snapshot wins.
            //
            // No probe of the graph can detect that reliably. An edit is
            // DELETE + INSERT, so the row count stays the same, and because
            // memory_vectors has no AUTOINCREMENT the newest row's rowid is
            // reused with a different embedding; a count (or a rowid-join)
            // calls such a graph complete. So trust is decided by
            // provenance instead: the backend records the signature of the
            // sidecar file it flushed at close, plus a fingerprint of the
            // memory_vectors rows behind that graph (see hnsw-sidecar.ts).
            // A sidecar that exists but does not match both is rebuilt from
            // memory_vectors, the canonical source of truth. This includes
            // sidecars written before provenance existed and any sidecar a
            // status/maintenance connection rewrote. The price is one
            // rebuild on the first boot after such a rewrite, even when the
            // graph content happens to be identical - correct and bounded,
            // so do not "optimise" the check away.
            //
            // Only for a trusted sidecar do we run the cheap graph probe,
            // which still catches a truncated or corrupt file. The probe
            // doubles as the emptiness check the backfill below would
            // otherwise re-run: when it recalls every row the graph is
            // healthy AND populated, so `backfillHnswIfEmpty` would no-op -
            // we set `knownPopulated` and skip its redundant probe.
            //
            // With no sidecar file (first boot, or sidecar=null) there is
            // nothing to distrust; the unconditional backfill below covers
            // the legitimate empty case without drop/discard churn.
            let knownPopulated = false
            if (sidecarPath !== null) {
              const discardAndRecreate = (why: string): void => {
                warnSidecarDiscardOnce(why)
                try {
                  dropHnswObjects()
                } catch {
                  /* best-effort */
                }
                discardSidecar(sidecarPath)
                db.run(createSql)
              }
              const expected = (
                db
                  .query(
                    `SELECT count(*) AS c FROM memory_vectors
                      WHERE dimension = ${embedder.dimension}`,
                  )
                  .get() as { c: number }
              ).c
              if (statHnswSidecar(sidecarPath) !== null) {
                // Existing sidecar: it must be provably ours and current
                // before we let it stand (this also covers expected === 0,
                // where a ghost graph would collide with future rowids).
                const trusted = isHnswSidecarTrusted(
                  sidecarPath,
                  embedder.dimension,
                  fingerprintHnswSource(db, embedder.dimension),
                )
                if (!trusted) {
                  discardAndRecreate(
                    "HNSW sidecar was not flushed by this backend or memory_vectors changed since; discarding and rebuilding from memory_vectors",
                  )
                } else if (expected > 0) {
                  try {
                    const population = probeHnswPopulation(
                      db,
                      embedder.dimension,
                      expected,
                    )
                    if (population >= expected) {
                      knownPopulated = true
                    } else if (population > 0) {
                      discardAndRecreate(
                        `HNSW sidecar is incomplete (graph recalls ${population}/${expected} rows); discarding and rebuilding from memory_vectors`,
                      )
                    }
                  } catch (probeCause) {
                    // Vectorlite defers sidecar deserialization, so a
                    // corrupt file surfaces here on the first knn_search.
                    discardAndRecreate(
                      `HNSW sidecar appears corrupt; discarding and rebuilding from memory_vectors: ${String(probeCause)}`,
                    )
                  }
                }
              }
            }

            // AFTER triggers keep HNSW in sync with memory_vectors. The FTS5
            // triggers from MIGRATION fire independently — both run per row
            // mutation; vectorlite is happy inside trigger bodies (verified).
            db.run(`
              CREATE TRIGGER IF NOT EXISTS memory_vectors_hnsw_ai
                AFTER INSERT ON memory_vectors BEGIN
                  INSERT INTO memory_vectors_hnsw(rowid, embedding)
                    VALUES (new.rowid, new.embedding);
                END;
              CREATE TRIGGER IF NOT EXISTS memory_vectors_hnsw_ad
                AFTER DELETE ON memory_vectors BEGIN
                  DELETE FROM memory_vectors_hnsw WHERE rowid = old.rowid;
                END;
              CREATE TRIGGER IF NOT EXISTS memory_vectors_hnsw_au
                AFTER UPDATE ON memory_vectors BEGIN
                  DELETE FROM memory_vectors_hnsw WHERE rowid = old.rowid;
                  INSERT INTO memory_vectors_hnsw(rowid, embedding)
                    VALUES (new.rowid, new.embedding);
                END;
            `)
            // Backfill is now (a) the one-time first-boot population
            // and (b) the corruption/stale-snapshot recovery rebuild —
            // both no-ops on a healthy persisted index. We skip it only
            // when the probe above already proved the graph fully
            // populated; every other path (sidecar=null, healthy-but-empty,
            // post-recovery) still runs it, so the legacy memory-only and
            // new persistent paths share the same correctness guarantee.
            // `backfillHnswIfEmpty` also self-probes, so the skip is an
            // optimization, not a contract.
            if (!knownPopulated) backfillHnswIfEmpty(db, embedder.dimension)

            // Tighten sidecar permissions to 0o600 so the persisted
            // graph inherits the same owner-only access posture as
            // memory.db. Vectorlite creates the file on first close, so
            // this chmod is best-effort — if the file doesn't exist
            // yet (no rows ever inserted, or the close that materializes
            // it hasn't happened), the helper silently no-ops. The
            // finalizer below also chmods on close.
            if (sidecarPath !== null) secureSidecar(sidecarPath)
            if (sidecarPath !== null) {
              hnswProvenance = {
                dimension: embedder.dimension,
                dataVersion: dataVersionAtOpen,
              }
            }
            hnswEnabled = true
          } catch (cause) {
            // The extension loaded but v-table setup or the backfill failed
            // (e.g. max_elements exceeded, or an unreadable embedding). Tear
            // the half-built v-table down and fall back to naive cosine — a
            // correct, if slower, search path — rather than serve an
            // incomplete index. The cause string carries the specific error.
            warnFallbackOnce(
              `HNSW unavailable (extension load, v-table setup, or backfill failed); using naive cosine ranking: ${String(cause)}`,
            )
            // Best-effort cleanup so the half-created v-table + triggers
            // don't break subsequent put()s. If these fail (e.g. extension
            // never actually loaded), ignore — the next open will retry.
            try {
              dropHnswObjects()
            } catch {
              /* best-effort */
            }
          }
        } else {
          warnFallbackOnce(vlInit.reason)
          // A previous HNSW-enabled open leaves the sync triggers (and the
          // vectorlite v-table) in the schema. SQLite compiles trigger bodies
          // at prepare time, and those bodies reference the vectorlite
          // module, so preparing ANY statement against memory_vectors would
          // throw 'no such module: vectorlite'. Drop them (best-effort) so
          // the naive path can open the file. A later HNSW-enabled open
          // recreates them (all creates are IF NOT EXISTS) and rebuilds the
          // graph from the sidecar / memory_vectors.
          try {
            dropHnswObjects()
          } catch {
            /* best-effort */
          }
        }

        // Prepared statements
        const putKeyedStmt = db.query(
          `INSERT INTO memory_keyed
             (id, namespace, kind, content_json, schema_version,
              created_at, updated_at, tags_json, scope_json, provenance_json,
              superseded_by)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET
             namespace = excluded.namespace,
             kind = excluded.kind,
             content_json = excluded.content_json,
             schema_version = excluded.schema_version,
             created_at = excluded.created_at,
             updated_at = excluded.updated_at,
             tags_json = excluded.tags_json,
             scope_json = excluded.scope_json,
             provenance_json = excluded.provenance_json,
             superseded_by = excluded.superseded_by`,
        )
        // Explicit DELETE + INSERT (rather than INSERT OR REPLACE) so the
        // FTS5 sync triggers fire predictably: the AFTER DELETE trigger
        // removes the old `memory_fts` index entry (using OLD.text), and
        // the AFTER INSERT trigger reinserts with NEW.text. INSERT OR
        // REPLACE in bun:sqlite was observed to leave a stale FTS row in
        // some scenarios, so we sequence the two operations ourselves.
        const insertVecStmt = db.query(
          `INSERT INTO memory_vectors
             (id, namespace, embedding, dimension, text, ts,
              embedding_provider, embedding_model, embedding_format,
              embedding_input_hash, embedded_at, enrichment,
              observer_id, subject_id, visibility)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        const delVecStmt = db.query(`DELETE FROM memory_vectors WHERE id = ?`)
        // Fix 2 support: skip re-embedding when the embedding input is
        // unchanged (hash match) — select hash, dimension, and enrichment so
        // a dimension drift still forces a re-embed and a phrases-only change
        // still refreshes the FTS enrichment text without re-embedding.
        // Also select the stored provider/model/format: a hash match alone
        // does not mean the stored vector is in the active embedder's
        // space (an embedder swap at the same dimension keeps the hash),
        // so a provider/model/format mismatch must force a re-embed too.
        // This mirrors the staleness definition in auditRow
        // (sqlite-vector-maintenance.ts).
        const getVecHashStmt = db.query(
          `SELECT embedding_input_hash AS h, dimension AS d, enrichment AS e,
                  embedding_provider AS p, embedding_model AS m,
                  embedding_format AS f
             FROM memory_vectors WHERE id = ?`,
        )
        const touchVecStmt = db.query(
          `UPDATE memory_vectors SET ts = ?, enrichment = ? WHERE id = ?`,
        )
        const touchVecScopeStmt = db.query(
          `UPDATE memory_vectors
              SET observer_id = ?, subject_id = ?, visibility = ?
            WHERE id = ?`,
        )
        const getStmt = db.query(`SELECT * FROM memory_keyed WHERE id = ?`)
        const delStmt = db.query(`DELETE FROM memory_keyed WHERE id = ?`)
        const selectAllStmt = db.query(
          `SELECT * FROM memory_keyed ORDER BY updated_at DESC`,
        )
        // Superseded predicate: exclude superseded rows BEFORE ranking
        // truncates to topK, unless the caller opts in (bound flag 1).
        // Post-rank filtering starved search: near-duplicate revisions
        // cluster at the top, so more revisions than topK ranked the live
        // record out entirely. superseded_by lives on memory_keyed, hence
        // the EXISTS probe by id (PK lookup per candidate row).
        const LIVE_WHERE = (alias: string) =>
          `(? = 1 OR NOT EXISTS (SELECT 1 FROM memory_keyed k
              WHERE k.id = ${alias}.id AND k.superseded_by IS NOT NULL))`
        const selectVecAllStmt = db.query(
          `SELECT id, namespace, embedding, dimension, text
             FROM memory_vectors v WHERE ${LIVE_WHERE("v")}`,
        )
        const selectVecByNsStmt = db.query(
          `SELECT id, namespace, embedding, dimension, text
             FROM memory_vectors v
            WHERE v.namespace = ? AND ${LIVE_WHERE("v")}`,
        )
        // Scope predicate (Fix 4): filter by visibility BEFORE ranking so
        // out-of-scope rows can't starve the top-K. Mirrors
        // matchesMemoryScope: same subject, and (shared OR same observer).
        const SCOPE_WHERE = (alias: string) =>
          `${alias}.subject_id = ? AND (${alias}.visibility = 'shared' OR ${alias}.observer_id = ?)`
        const selectVecByNsScopeStmt = db.query(
          `SELECT id, namespace, embedding, dimension, text
             FROM memory_vectors v
            WHERE v.namespace = ? AND ${SCOPE_WHERE("v")}
              AND ${LIVE_WHERE("v")}`,
        )
        const selectVecAllScopeStmt = db.query(
          `SELECT id, namespace, embedding, dimension, text
             FROM memory_vectors v
            WHERE ${SCOPE_WHERE("v")} AND ${LIVE_WHERE("v")}`,
        )
        // FTS5 hybrid: BM25-ranked candidates from memory_fts joined back to
        // memory_vectors for namespace filter + id resolution. The FTS table
        // has no namespace column; join through memory_vectors.rowid.
        const ftsByNsStmt = db.query(
          `SELECT v.id AS id
             FROM memory_vectors v
             JOIN memory_fts f ON f.rowid = v.rowid
            WHERE memory_fts MATCH ?
              AND v.namespace = ?
              AND ${LIVE_WHERE("v")}
            ORDER BY bm25(memory_fts)
            LIMIT ?`,
        )
        const ftsAllStmt = db.query(
          `SELECT v.id AS id
             FROM memory_vectors v
             JOIN memory_fts f ON f.rowid = v.rowid
            WHERE memory_fts MATCH ?
              AND ${LIVE_WHERE("v")}
            ORDER BY bm25(memory_fts)
            LIMIT ?`,
        )
        const ftsByNsScopeStmt = db.query(
          `SELECT v.id AS id
             FROM memory_vectors v
             JOIN memory_fts f ON f.rowid = v.rowid
            WHERE memory_fts MATCH ?
              AND v.namespace = ?
              AND ${SCOPE_WHERE("v")}
              AND ${LIVE_WHERE("v")}
            ORDER BY bm25(memory_fts)
            LIMIT ?`,
        )
        const ftsAllScopeStmt = db.query(
          `SELECT v.id AS id
             FROM memory_vectors v
             JOIN memory_fts f ON f.rowid = v.rowid
            WHERE memory_fts MATCH ?
              AND ${SCOPE_WHERE("v")}
              AND ${LIVE_WHERE("v")}
            ORDER BY bm25(memory_fts)
            LIMIT ?`,
        )

        // Row counts for adaptive HNSW over-fetch in rankByVec. The total is
        // the cap for K (knn with K >= the table size returns every row).
        // The filtered counts say how many rows the namespace/scope filter
        // can ever yield: small filtered sets are ranked exactly by a scan
        // instead of growing K toward the whole table, and larger ones stop
        // growing K once every in-filter row has been found.
        const countVecStmt = db.query(`SELECT COUNT(*) AS n FROM memory_vectors`)
        const countVecByNsStmt = db.query(
          `SELECT COUNT(*) AS n FROM memory_vectors v
            WHERE v.namespace = ? AND ${LIVE_WHERE("v")}`,
        )
        const countVecByNsScopeStmt = db.query(
          `SELECT COUNT(*) AS n FROM memory_vectors v
            WHERE v.namespace = ? AND ${SCOPE_WHERE("v")}
              AND ${LIVE_WHERE("v")}`,
        )
        const countVecAllScopeStmt = db.query(
          `SELECT COUNT(*) AS n FROM memory_vectors v
            WHERE ${SCOPE_WHERE("v")} AND ${LIVE_WHERE("v")}`,
        )
        const countVecLiveStmt = db.query(
          `SELECT COUNT(*) AS n FROM memory_vectors v WHERE ${LIVE_WHERE("v")}`,
        )
        // At or below this many in-filter rows, an exact in-process cosine
        // scan of just those rows is cheaper than an HNSW pass with a large
        // K, and it has perfect recall.
        const EXACT_SCAN_MAX_ROWS = opts.exactScanMaxRows ?? 2000

        // Phase 27 HNSW prepared statements (only used when hnswEnabled).
        // Vectorlite returns L2² distance; embeddings are L2-normalized
        // upstream so cosine ≈ 1 - distance/2. We bind a Buffer (Float32
        // little-endian) and an integer K; the namespace filter happens on
        // the JOIN side (memory_vectors.namespace).
        const hnswByNsStmt = hnswEnabled
          ? db.query(
              `SELECT v.id AS id, h.distance AS distance
                 FROM memory_vectors_hnsw h
                 JOIN memory_vectors v ON v.rowid = h.rowid
                WHERE knn_search(h.embedding, knn_param(?, ?))
                  AND v.namespace = ?
                  AND ${LIVE_WHERE("v")}`,
            )
          : null
        const hnswAllStmt = hnswEnabled
          ? db.query(
              `SELECT v.id AS id, h.distance AS distance
                 FROM memory_vectors_hnsw h
                 JOIN memory_vectors v ON v.rowid = h.rowid
                WHERE knn_search(h.embedding, knn_param(?, ?))
                  AND ${LIVE_WHERE("v")}`,
            )
          : null
        // Scoped HNSW variants: the scope predicate applies on the JOIN side
        // (memory_vectors), exactly like the namespace filter. HNSW still
        // returns top-K globally before the WHERE prunes, so callers
        // over-fetch when a scope is present (same 4x rule as namespaces).
        const hnswByNsScopeStmt = hnswEnabled
          ? db.query(
              `SELECT v.id AS id, h.distance AS distance
                 FROM memory_vectors_hnsw h
                 JOIN memory_vectors v ON v.rowid = h.rowid
                WHERE knn_search(h.embedding, knn_param(?, ?))
                  AND v.namespace = ?
                  AND ${SCOPE_WHERE("v")}
                  AND ${LIVE_WHERE("v")}`,
            )
          : null
        const hnswAllScopeStmt = hnswEnabled
          ? db.query(
              `SELECT v.id AS id, h.distance AS distance
                 FROM memory_vectors_hnsw h
                 JOIN memory_vectors v ON v.rowid = h.rowid
                WHERE knn_search(h.embedding, knn_param(?, ?))
                  AND ${SCOPE_WHERE("v")}
                  AND ${LIVE_WHERE("v")}`,
            )
          : null

        // ─── put ────────────────────────────────────────────────────────
        // Atomicity (Phase 26 follow-up, advisor ⚠️ MODIFY):
        //   1. Embed FIRST (async, outside any txn) — if it fails we have
        //      not touched the DB yet.
        //   2. Wrap the keyed + vec writes in a single BEGIN IMMEDIATE
        //      transaction. Run inside Effect.uninterruptible so a Fiber
        //      interrupt mid-txn cannot leave the connection holding an
        //      open write lock (§3.4 rule 4).
        //   3. On any throw inside the txn, ROLLBACK before propagating
        //      the MemoryBackendError (§6.1: no other error type).
        const put: SqliteVectorBackendApi["put"] = (rec) =>
          Effect.gen(function* () {
            const text = extractMemoryText(rec.content, rec.kind)

            // Step 1: embed first (only if needed). No DB state mutated yet.
            // Skip the embedder call entirely when the embedding input is
            // unchanged: the input hash covers namespace/kind/tags/text, so
            // a hash match — plus a match on the stored provider, model,
            // format, and dimension — means the stored vector is still in
            // the active embedder's space. The vector row's ts is still
            // refreshed to track rec.updatedAt.
            let vecBuf: Uint8Array | null = null
            let embeddingInputHash: string | null = null
            let embeddedAt = 0
            let vecUnchanged = false
            if (text !== null) {
              const embeddingInput = formatMemoryRecordEmbeddingInput({
                namespace: rec.namespace,
                kind: rec.kind,
                tags: rec.tags,
                text,
              })
              const inputHash = hashEmbeddingInput(embeddingInput)
              const existing = yield* Effect.try({
                try: () =>
                  getVecHashStmt.get(rec.id) as
                    | { h: string; d: number; e: string; p: string; m: string; f: string }
                    | null
                    | undefined,
                catch: (cause) => asError("put.hash", cause),
              })
              if (
                existing?.h === inputHash &&
                existing.d === embedder.dimension &&
                existing.p === embedder.provider &&
                existing.m === embedder.model &&
                existing.f === embedder.embeddingFormat
              ) {
                vecUnchanged = true
                embeddingInputHash = inputHash
              } else {
                const vec = yield* embedder.embed(embeddingInput).pipe(
                  Effect.mapError((cause) => asError("put.embed", cause)),
                )
                if (vec.length !== embedder.dimension) {
                  yield* Effect.fail(
                    asError(
                      "put.embed",
                      new Error(
                        `dimension mismatch: got ${vec.length} expected ${embedder.dimension}`,
                      ),
                    ),
                  )
                }
                vecBuf = float32ToBuffer(vec)
                embeddingInputHash = inputHash
                embeddedAt = Date.now()
              }
            }

            // Step 2+3: atomic keyed + vec writes under BEGIN IMMEDIATE.
            yield* Effect.uninterruptible(
              Effect.try({
                try: () => {
                  db.run("BEGIN IMMEDIATE")
                  try {
                    putKeyedStmt.run(
                      rec.id,
                      rec.namespace,
                      rec.kind,
                      JSON.stringify(rec.content),
                      rec.schemaVersion,
                      rec.createdAt,
                      rec.updatedAt,
                      JSON.stringify(rec.tags),
                      rec.scope !== undefined ? JSON.stringify(rec.scope) : null,
                      rec.provenance !== undefined
                        ? JSON.stringify(rec.provenance)
                        : null,
                      rec.supersededBy ?? null,
                    )
                    if (vecBuf === null) {
                      if (vecUnchanged) {
                        // Embedding input unchanged: keep the stored vector,
                        // refresh ts, denormalized scope, and the FTS
                        // enrichment text (phrases-only edits must not leave
                        // the FTS index stale). The UPDATE fires the
                        // memory_vectors_au trigger to resync memory_fts.
                        touchVecStmt.run(
                          rec.updatedAt,
                          extractEnrichmentPhrases(rec.content).join(" "),
                          rec.id,
                        )
                        const eff = effectiveMemoryScope(rec)
                        touchVecScopeStmt.run(
                          eff.observerId,
                          eff.subjectId,
                          eff.visibility,
                          rec.id,
                        )
                      } else {
                        // No text → drop any stale vec row (idempotent).
                        delVecStmt.run(rec.id)
                      }
                    } else {
                      // DELETE+INSERT so AFTER DELETE + AFTER INSERT triggers
                      // both fire in order, keeping memory_fts in sync.
                      delVecStmt.run(rec.id)
                      const eff = effectiveMemoryScope(rec)
                      insertVecStmt.run(
                        rec.id,
                        rec.namespace,
                        vecBuf,
                        embedder.dimension,
                        text!,
                        rec.updatedAt,
                        embedder.provider,
                        embedder.model,
                        embedder.embeddingFormat,
                        embeddingInputHash,
                        embeddedAt,
                        extractEnrichmentPhrases(rec.content).join(" "),
                        eff.observerId,
                        eff.subjectId,
                        eff.visibility,
                      )
                    }
                    db.run("COMMIT")
                  } catch (txnErr) {
                    try {
                      db.run("ROLLBACK")
                    } catch {
                      /* rollback best-effort; original error wins */
                    }
                    throw txnErr
                  }
                },
                catch: (cause) => asError("put", cause),
              }),
            )
          })

        // ─── get / delete / query / export / import (keyed) ─────────────
        const get: SqliteVectorBackendApi["get"] = (id) =>
          Effect.try({
            try: () => {
              const row = getStmt.get(id) as DbRow | null | undefined
              return row ? rowToRecord(row) : null
            },
            catch: (cause) => asError("get", cause),
          })

        const query: SqliteVectorBackendApi["query"] = (q) => {
          try {
            // Push the selective filters into SQL; the full-table scan this
            // replaced did not survive contact with 100k-row stores.
            // Scope matching stays in JS: effectiveMemoryScope's legacy
            // defaults are subtle enough to keep in one tested place
            // (matchesQuery), and it runs over the already-narrowed set.
            const clauses: string[] = []
            const params: unknown[] = []
            if (q.namespace !== undefined) {
              clauses.push(`namespace = ?`)
              params.push(q.namespace)
            }
            if (q.kind !== undefined) {
              clauses.push(`kind = ?`)
              params.push(q.kind)
            }
            if (q.since !== undefined) {
              clauses.push(`updated_at >= ?`)
              params.push(q.since)
            }
            if (q.tag !== undefined) {
              clauses.push(
                `EXISTS (SELECT 1 FROM json_each(memory_keyed.tags_json) WHERE value = ?)`,
              )
              params.push(q.tag)
            }
            let sql = `SELECT * FROM memory_keyed`
            if (clauses.length > 0) sql += ` WHERE ${clauses.join(" AND ")}`
            sql += ` ORDER BY updated_at DESC`
            // LIMIT can only be pushed when no JS-side filter remains;
            // otherwise it applies after matchesQuery, preserving semantics.
            // JS-side filters: scope matching, and superseded-row exclusion
            // (unless includeSuperseded is true).
            const needsJsFilter =
              q.scope !== undefined || q.includeSuperseded !== true
            if (q.limit !== undefined && !needsJsFilter) {
              sql += ` LIMIT ?`
              params.push(q.limit)
            }
            const rows = db.query(sql).all(...params) as DbRow[]
            const matches = rows
              .map(rowToRecord)
              .filter((r) => matchesQuery(r, q))
            const limited =
              q.limit !== undefined && needsJsFilter
                ? matches.slice(0, q.limit)
                : matches
            return Stream.fromIterable(limited)
          } catch (cause) {
            return Stream.fail(asError("query", cause))
          }
        }

        const del: SqliteVectorBackendApi["delete"] = (id) =>
          Effect.try({
            try: () => delStmt.run(id).changes > 0,
            catch: (cause) => asError("delete", cause),
          })

        const exportAll: SqliteVectorBackendApi["exportAll"] = () =>
          Effect.try({
            try: () => {
              const rows = selectAllStmt.all() as DbRow[]
              return {
                backend: "sqlite-vector" as const,
                envelopeVersion: MEMORY_ENVELOPE_VERSION,
                exportedAt: Date.now(),
                records: rows.map(rowToRecord),
              }
            },
            catch: (cause) => asError("exportAll", cause),
          })

        const importAll: SqliteVectorBackendApi["importAll"] = (env) =>
          Effect.gen(function* () {
            let n = 0
            for (const rec of env.records) {
              yield* put(rec)
              n++
            }
            return n
          })

        // ─── search ─────────────────────────────────────────────────────
        // Compute vec-only ranking for query against namespace-scoped rows.
        // Returned ids are sorted by descending cosine score, truncated to
        // `limit`. Shared by mode:"vec" and mode:"hybrid".
        const rankByVec = (
          queryVec: Float32Array,
          namespace: string | undefined,
          limit: number,
          scope: MemoryScopeQuery | undefined,
          includeSuperseded: boolean,
        ): { id: string; score: number }[] => {
          const liveFlag = includeSuperseded ? 1 : 0
          // Fast path: Vectorlite HNSW. The namespace/scope filters are
          // applied on the JOIN to memory_vectors. We over-fetch when a
          // namespace or scope is supplied (HNSW returns top-K globally
          // before the JOIN's WHERE prunes), then truncate to `limit`.
          if (hnswEnabled && hnswByNsStmt && hnswAllStmt) {
            const queryBuf = Buffer.from(
              queryVec.buffer,
              queryVec.byteOffset,
              queryVec.byteLength,
            )
            const filtered =
              namespace !== undefined || scope !== undefined || !includeSuperseded
            const runHnsw = (k: number) =>
              (
                scope !== undefined
                  ? namespace !== undefined
                    ? hnswByNsScopeStmt!.all(
                        queryBuf,
                        k,
                        namespace,
                        scope.subjectId,
                        scope.observerId,
                        liveFlag,
                      )
                    : hnswAllScopeStmt!.all(
                        queryBuf,
                        k,
                        scope.subjectId,
                        scope.observerId,
                        liveFlag,
                      )
                  : namespace !== undefined
                    ? hnswByNsStmt.all(queryBuf, k, namespace, liveFlag)
                    : hnswAllStmt.all(queryBuf, k, liveFlag)
              ) as {
                id: string
                distance: number
              }[]
            // Adaptive over-fetch: HNSW returns the global top-K before the
            // namespace/scope WHERE prunes, so a fixed over-fetch can starve
            // a small or distant namespace (the search returns [] despite
            // matches existing). Grow K until `limit` in-filter rows are
            // found or K covers the whole vector table, which guarantees the
            // same recall as the naive fallback. Unfiltered searches need no
            // loop: nothing prunes, so K = limit is exact.
            //
            // Cost guard: count the in-filter rows first. A small filtered
            // set is ranked exactly by a scan (cheaper than K near the table
            // size, and full recall). Otherwise the loop stops as soon as it
            // has min(limit, in-filter rows), so a filter with fewer rows
            // than `limit` no longer forces K up to the whole table.
            let k = filtered ? Math.max(limit * 4, 50) : limit
            let rows: { id: string; distance: number }[]
            if (filtered) {
              const inFilter = (
                (scope !== undefined
                  ? namespace !== undefined
                    ? countVecByNsScopeStmt.get(
                        namespace,
                        scope.subjectId,
                        scope.observerId,
                        liveFlag,
                      )
                    : countVecAllScopeStmt.get(
                        scope.subjectId,
                        scope.observerId,
                        liveFlag,
                      )
                  : namespace !== undefined
                    ? countVecByNsStmt.get(namespace, liveFlag)
                    : countVecLiveStmt.get(liveFlag)) as { n: number }
              ).n
              if (inFilter === 0) return []
              if (inFilter <= EXACT_SCAN_MAX_ROWS) {
                return rankNaive(queryVec, namespace, limit, scope, includeSuperseded)
              }
              const target = Math.min(limit, inFilter)
              const total = (countVecStmt.get() as { n: number }).n
              rows = runHnsw(k)
              while (rows.length < target && k < total) {
                k = Math.min(k * 4, total)
                rows = runHnsw(k)
              }
            } else {
              rows = runHnsw(k)
            }
            // L2² → cosine for L2-normalized embeddings. Clamp to [-1, 1]
            // to be safe for tiny floating-point overshoots.
            const scored = rows.map((r) => {
              const cos = 1 - r.distance / 2
              const clamped = cos > 1 ? 1 : cos < -1 ? -1 : cos
              return { id: r.id, score: clamped }
            })
            scored.sort((a, b) => b.score - a.score)
            return scored.slice(0, limit)
          }

          // Fallback: naive in-process cosine over all (or namespace/scope
          // filtered) memory_vectors rows. Hit when extension load failed or
          // runtime is non-bun.
          return rankNaive(queryVec, namespace, limit, scope, includeSuperseded)
        }

        // Exact in-process cosine ranking over the (optionally namespace/
        // scope filtered) memory_vectors rows. Used as the no-HNSW fallback
        // and, with HNSW on, for small filtered sets.
        function rankNaive(
          queryVec: Float32Array,
          namespace: string | undefined,
          limit: number,
          scope: MemoryScopeQuery | undefined,
          includeSuperseded: boolean,
        ): { id: string; score: number }[] {
          const liveFlag = includeSuperseded ? 1 : 0
          const vecRows = (
            scope !== undefined
              ? namespace !== undefined
                ? selectVecByNsScopeStmt.all(
                    namespace,
                    scope.subjectId,
                    scope.observerId,
                    liveFlag,
                  )
                : selectVecAllScopeStmt.all(
                    scope.subjectId,
                    scope.observerId,
                    liveFlag,
                  )
              : namespace !== undefined
                ? selectVecByNsStmt.all(namespace, liveFlag)
                : selectVecAllStmt.all(liveFlag)
          ) as VecRow[]
          const scored: { id: string; score: number }[] = []
          for (const vr of vecRows) {
            if (vr.dimension !== queryVec.length) continue
            const candidate = bufferToFloat32(vr.embedding as Uint8Array)
            scored.push({
              id: vr.id,
              score: cosineSimilarity(queryVec, candidate),
            })
          }
          scored.sort((a, b) => b.score - a.score)
          return scored.slice(0, limit)
        }

        // BM25 ranking via FTS5. Returns ids ordered best-first, or [] for an
        // empty MATCH (nothing survived term extraction: the arm abstains
        // instead of matching everything or throwing). MATCH strings are
        // built by ../lexical-query.ts, which quotes every token, so user
        // text never reaches FTS5 as syntax.
        const rankByFts = (
          match: string,
          namespace: string | undefined,
          limit: number,
          scope: MemoryScopeQuery | undefined,
          includeSuperseded: boolean,
        ): string[] => {
          if (match.length === 0) return []
          const liveFlag = includeSuperseded ? 1 : 0
          const rows = (
            scope !== undefined
              ? namespace !== undefined
                ? ftsByNsScopeStmt.all(
                    match,
                    namespace,
                    scope.subjectId,
                    scope.observerId,
                    liveFlag,
                    limit,
                  )
                : ftsAllScopeStmt.all(
                    match,
                    scope.subjectId,
                    scope.observerId,
                    liveFlag,
                    limit,
                  )
              : namespace !== undefined
                ? ftsByNsStmt.all(match, namespace, liveFlag, limit)
                : ftsAllStmt.all(match, liveFlag, limit)
          ) as { id: string }[]
          return rows.map((r) => r.id)
        }

        // The single lexical MATCH for bm25 / hybrid / hybrid-terms. These
        // modes IGNORE expansionTerms (only hybrid-weighted can weight them
        // below the query), so "hybrid" - production - stays byte-identical.
        //   "hybrid"               the whole query as ONE quoted phrase
        //   "bm25", "hybrid-terms" every query word OR'd, no stopwords
        const singleArmMatch = (args: MemorySearchArgs, style: "phrase" | "terms"): string =>
          style === "phrase" ? quoteFts(args.queryText) : termsMatch(extractTerms(args.queryText))

        const search: SqliteVectorBackendApi["search"] = (args) => {
          const mode = args.mode ?? "vec"
          const topK = args.topK ?? 10
          const scope = args.scope
          const includeSuperseded = args.includeSuperseded === true

          const ranked = Stream.unwrap(
            Effect.gen(function* () {
              // bm25: pure lexical rank via FTS5, no embedding call needed
              // (unlike "vec"/"hybrid" below, which both embed the query).
              if (mode === "bm25") {
                const bm25Ranked = yield* Effect.try({
                  try: () =>
                    rankByFts(singleArmMatch(args, "terms"), args.namespace, topK, scope, includeSuperseded),
                  catch: (cause) => asError("search.bm25", cause),
                })
                // Score = 1/(rank+1), 1-indexed rank from bm25() order. This
                // is not a bm25 magnitude (those aren't comparable across
                // queries/corpora); it's the simplest strictly-decreasing
                // score consistent with "rank-1 scores highest".
                const out: { record: MemoryRecord; score: number }[] = []
                bm25Ranked.forEach((id, idx) => {
                  const row = getStmt.get(id) as DbRow | null | undefined
                  if (row)
                    out.push({ record: rowToRecord(row), score: 1 / (idx + 2) })
                })
                return Stream.fromIterable(out)
              }

              // 1. Embed the query text (needed by both modes; hybrid still
              //    uses vec ranking as one of the two fused signals).
              const queryVec = yield* embedder
                .embed(formatMemoryQueryEmbeddingInput(args.queryText))
                .pipe(
                  Effect.mapError((cause) => asError("search.embed", cause)),
                )

              if (mode === "vec") {
                const top = yield* Effect.try({
                  try: () => rankByVec(queryVec, args.namespace, topK, scope, includeSuperseded),
                  catch: (cause) => asError("search.scan", cause),
                })
                const out: { record: MemoryRecord; score: number }[] = []
                for (const s of top) {
                  const row = getStmt.get(s.id) as DbRow | null | undefined
                  if (row)
                    out.push({ record: rowToRecord(row), score: s.score })
                }
                return Stream.fromIterable(out)
              }

              // mode === "hybrid" | "hybrid-terms" | "hybrid-weighted"
              // Pull max(topK, 50) candidates per arm; fuse via RRF (k=60).
              const candidateLimit = Math.max(topK, 50)

              const vecRanked = yield* Effect.try({
                try: () =>
                  rankByVec(queryVec, args.namespace, candidateLimit, scope, includeSuperseded),
                catch: (cause) => asError("search.hybrid.vec", cause),
              })
              const vecIds = vecRanked.map((e) => e.id)

              let top: ReadonlyArray<{ readonly id: string; readonly score: number }>
              if (mode === "hybrid-weighted") {
                // Stopword-filtered query terms and expansion keywords are
                // SEPARATE lexical arms, each with its own RRF weight below
                // the vector arm's 1.0: a noisy lexical rank-1 can no longer
                // outvote a strong vector rank-1 (the hybrid-terms failure on
                // vocabulary-mismatch queries), and keywords cannot swamp the
                // query's own words.
                const cfg = { ...HYBRID_WEIGHTED_DEFAULTS, ...args.fusion }
                // With the query arm off (weight 0) its search is skipped, and
                // keywords are not de-duplicated against query words: a keyword
                // restating a query word is then its ONLY lexical match.
                const queryArmOn = cfg.lexicalWeight > 0
                const queryTerms = queryArmOn ? extractTerms(args.queryText, cfg.stopwords) : []
                const [queryRanked, expansionRanked] = yield* Effect.try({
                  try: () => [
                    queryArmOn
                      ? rankByFts(minMatchTermsMatch(queryTerms, cfg.minMatch), args.namespace, candidateLimit, scope, includeSuperseded)
                      : [],
                    rankByFts(
                      expansionMatch(args.expansionTerms ?? [], cfg.stopwords, queryTerms),
                      args.namespace,
                      candidateLimit,
                      scope,
                      includeSuperseded,
                    ),
                  ] as const,
                  catch: (cause) => asError("search.hybrid.bm25", cause),
                })
                top = weightedRrf([
                  { ids: vecIds, weight: 1 },
                  { ids: queryRanked, weight: cfg.lexicalWeight },
                  { ids: expansionRanked, weight: cfg.expansionWeight },
                ]).slice(0, topK)
              } else {
                // "hybrid" keeps the historical exact-phrase BM25 arm; the
                // additive "hybrid-terms" mode fuses the bag-of-words arm
                // instead. Both are equal-weight RRF.
                const bm25Ranked = yield* Effect.try({
                  try: () =>
                    rankByFts(
                      singleArmMatch(args, mode === "hybrid-terms" ? "terms" : "phrase"),
                      args.namespace,
                      candidateLimit,
                      scope,
                      includeSuperseded,
                    ),
                  catch: (cause) => asError("search.hybrid.bm25", cause),
                })
                top = weightedRrf([
                  { ids: vecIds, weight: 1 },
                  { ids: bm25Ranked, weight: 1 },
                ]).slice(0, topK)
              }

              const out: { record: MemoryRecord; score: number }[] = []
              for (const s of top) {
                const row = getStmt.get(s.id) as DbRow | null | undefined
                if (row)
                  out.push({ record: rowToRecord(row), score: s.score })
              }
              return Stream.fromIterable(out)
            }),
          )
          // Superseded records are excluded inside the ranking queries
          // (LIVE_WHERE) unless the caller opts in, so they cannot crowd
          // live records out of the topK truncation.
          return ranked
        }

        return {
          backendName: "sqlite-vector" as const,
          hnswEnabled,
          put,
          get,
          query,
          delete: del,
          exportAll,
          importAll,
          search,
          close: () => Effect.sync(closeAndRecordSidecar),
        }
      }),
    )
  }
}
