import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { Effect } from "effect"
import { MemoryBackendError, type EmbedderApi } from "@luna/core"
import {
  effectiveMemoryScope,
  type MemoryRecord,
  type MemoryScope,
} from "../types.js"
import { initVectorlite } from "./vectorlite-init.js"
import { probeHnswPopulation, backfillHnswRows } from "./hnsw-backfill.js"
import {
  deriveHnswSidecarPath,
  removeHnswMeta,
  secureSidecar,
} from "./hnsw-sidecar.js"

type BunStatement = {
  readonly get: (...p: unknown[]) => unknown
  readonly all: (...p: unknown[]) => unknown[]
  readonly run: (...p: unknown[]) => { changes: number }
}

type BunDatabase = {
  readonly run: (sql: string) => void
  readonly query: (sql: string) => BunStatement
  readonly loadExtension?: (path: string) => void
  readonly close: () => void
}

interface TableInfoRow {
  readonly name: string
}

interface SqliteMasterRow {
  readonly sql: string | null
}

interface VectorAuditRow {
  readonly id: string
  readonly namespace: string
  readonly kind: string | null
  readonly content_json: string | null
  readonly tags_json: string | null
  readonly dimension: number
  readonly text: string
  readonly embedding_provider: string
  readonly embedding_model: string
  readonly embedding_format: string
  readonly embedding_input_hash: string
  readonly embedded_at: number
}

export interface MemoryVectorStatusGroup {
  readonly count: number
  readonly dimension: number
  readonly embeddingProvider: string
  readonly embeddingModel: string
  readonly embeddingFormat: string
  readonly compatible: boolean
}

export interface MemoryVectorStatusRow {
  readonly id: string
  readonly namespace: string
  readonly dimension: number
  readonly embeddingProvider: string
  readonly embeddingModel: string
  readonly embeddingFormat: string
  readonly embeddingInputHash: string
  readonly expectedInputHash: string
  readonly embeddedAt: number
  readonly stale: boolean
  readonly reasons: ReadonlyArray<string>
}

export interface MemoryVectorHnswStatus {
  readonly present: boolean
  readonly dimension: number | null
  readonly compatible: boolean | null
  /**
   * Whether the vectorlite extension loaded on THIS connection. False when
   * the load failed (or the file never resolved): the persisted v-table is
   * then inert schema, not a usable index — `present`/`compatible` still
   * describe the schema, but no caller may treat the index as active.
   * The CLI reembed preflight consults this so a degraded connection does
   * not block the dimension-change recovery it exists to serve.
   */
  readonly extensionAvailable: boolean
  /**
   * `null` when `present` is false (no v-table) or when the index is
   * unprobeable (compat mismatch / extension not loaded). Otherwise the
   * number of source rows the index can recall — measured by issuing
   * `knn_search` with `k = totalVectors` against any stored embedding.
   * Used to detect the memory-only-HNSW-after-restart failure mode
   * (schema persists, in-memory graph is empty).
   */
  readonly indexedCount: number | null
}

export interface MemoryVectorStatus {
  readonly active: {
    readonly provider: string
    readonly model: string
    readonly dimension: number
    readonly embeddingFormat: string
  }
  readonly totalVectors: number
  readonly staleVectors: number
  readonly hnsw: MemoryVectorHnswStatus
  readonly groups: ReadonlyArray<MemoryVectorStatusGroup>
  readonly rows: ReadonlyArray<MemoryVectorStatusRow>
}

export interface MemoryReembedRow {
  readonly id: string
  readonly namespace: string
  readonly reasons: ReadonlyArray<string>
  readonly action: "would-reembed" | "reembedded" | "backfilled" | "skipped"
  readonly skipReason?: string
}

export interface MemoryReembedResult {
  readonly dryRun: boolean
  readonly scannedRows: number
  readonly staleRows: number
  readonly reembedded: number
  readonly backfilled: number
  readonly skipped: number
  readonly rows: ReadonlyArray<MemoryReembedRow>
}

export const MEMORY_VECTOR_SCHEMA_MIGRATION = `
  CREATE TABLE IF NOT EXISTS memory_keyed (
    id              TEXT PRIMARY KEY,
    namespace       TEXT NOT NULL,
    kind            TEXT NOT NULL,
    content_json    TEXT NOT NULL,
    schema_version  INTEGER NOT NULL,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    tags_json       TEXT NOT NULL,
    scope_json      TEXT,
    provenance_json TEXT,
    superseded_by   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_memory_ns ON memory_keyed(namespace);
  CREATE INDEX IF NOT EXISTS idx_memory_kind ON memory_keyed(kind);
  CREATE INDEX IF NOT EXISTS idx_memory_updated ON memory_keyed(updated_at);

  CREATE TABLE IF NOT EXISTS memory_vectors (
    id                    TEXT PRIMARY KEY REFERENCES memory_keyed(id) ON DELETE CASCADE,
    namespace             TEXT NOT NULL,
    embedding             BLOB NOT NULL,
    dimension             INTEGER NOT NULL,
    text                  TEXT NOT NULL,
    ts                    INTEGER NOT NULL,
    embedding_provider    TEXT NOT NULL DEFAULT 'unknown',
    embedding_model       TEXT NOT NULL DEFAULT 'unknown',
    embedding_format      TEXT NOT NULL DEFAULT 'raw-v0',
    embedding_input_hash  TEXT NOT NULL DEFAULT '',
    embedded_at           INTEGER NOT NULL DEFAULT 0,
    enrichment            TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_vectors_ns ON memory_vectors(namespace);
`

// "enrichment" is a lexical-index-only signal (SIRA-style corpus enrichment,
// Experiment A): LLM-generated alias phrases that let bm25 match vocabulary
// the record's own text never uses. It is indexed as a second FTS5 column
// here but is NEVER fed to the embedder - vector search input stays
// text-only (see put() in sqlite-vector.ts).
//
// This is deliberately NOT part of MEMORY_VECTOR_SCHEMA_MIGRATION above:
// `memory_vectors.enrichment` must exist BEFORE this FTS (re)creation runs,
// or the 'rebuild' below (which reads both declared columns from the
// content table by name) fails against a legacy `memory_vectors` that
// hasn't been ALTERed yet. ensureMemoryVectorSchema() calls this only after
// every column-ALTER guard has run, so the ordering is enforced by
// construction, not by convention.
const MEMORY_FTS_SCHEMA = `
  CREATE VIRTUAL TABLE memory_fts
    USING fts5(text, enrichment, content='memory_vectors', content_rowid='rowid', tokenize='porter unicode61');

  CREATE TRIGGER memory_vectors_ai AFTER INSERT ON memory_vectors BEGIN
    INSERT INTO memory_fts(rowid, text, enrichment) VALUES (new.rowid, new.text, new.enrichment);
  END;

  CREATE TRIGGER memory_vectors_ad AFTER DELETE ON memory_vectors BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, text, enrichment) VALUES('delete', old.rowid, old.text, old.enrichment);
  END;

  CREATE TRIGGER memory_vectors_au AFTER UPDATE ON memory_vectors BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, text, enrichment) VALUES('delete', old.rowid, old.text, old.enrichment);
    INSERT INTO memory_fts(rowid, text, enrichment) VALUES (new.rowid, new.text, new.enrichment);
  END;

  INSERT INTO memory_fts(memory_fts) VALUES('rebuild');
`

const METADATA_COLUMNS = [
  {
    name: "embedding_provider",
    sql: "ALTER TABLE memory_vectors ADD COLUMN embedding_provider TEXT NOT NULL DEFAULT 'unknown'",
  },
  {
    name: "embedding_model",
    sql: "ALTER TABLE memory_vectors ADD COLUMN embedding_model TEXT NOT NULL DEFAULT 'unknown'",
  },
  {
    name: "embedding_format",
    sql: "ALTER TABLE memory_vectors ADD COLUMN embedding_format TEXT NOT NULL DEFAULT 'raw-v0'",
  },
  {
    name: "embedding_input_hash",
    sql: "ALTER TABLE memory_vectors ADD COLUMN embedding_input_hash TEXT NOT NULL DEFAULT ''",
  },
  {
    name: "embedded_at",
    sql: "ALTER TABLE memory_vectors ADD COLUMN embedded_at INTEGER NOT NULL DEFAULT 0",
  },
] as const

const ENRICHMENT_COLUMN = {
  name: "enrichment",
  sql: "ALTER TABLE memory_vectors ADD COLUMN enrichment TEXT NOT NULL DEFAULT ''",
} as const

/**
 * Denormalized effective scope on `memory_vectors` so vector ranking can
 * filter by visibility BEFORE ranking (no post-filter starvation). Written
 * by `put()` from `effectiveMemoryScope(rec)` — never NULL — and backfilled
 * for pre-existing rows by `backfillVectorScopes`.
 */
const VECTOR_SCOPE_COLUMNS = [
  {
    name: "observer_id",
    sql: "ALTER TABLE memory_vectors ADD COLUMN observer_id TEXT NOT NULL DEFAULT ''",
  },
  {
    name: "subject_id",
    sql: "ALTER TABLE memory_vectors ADD COLUMN subject_id TEXT NOT NULL DEFAULT ''",
  },
  {
    name: "visibility",
    sql: "ALTER TABLE memory_vectors ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'",
  },
] as const

const RECORD_METADATA_COLUMNS = [
  {
    name: "scope_json",
    sql: "ALTER TABLE memory_keyed ADD COLUMN scope_json TEXT",
  },
  {
    name: "provenance_json",
    sql: "ALTER TABLE memory_keyed ADD COLUMN provenance_json TEXT",
  },
  {
    name: "superseded_by",
    sql: "ALTER TABLE memory_keyed ADD COLUMN superseded_by TEXT",
  },
] as const

function asError(op: string, cause: unknown): MemoryBackendError {
  return new MemoryBackendError({ backend: "sqlite-vector", op, cause })
}

export function formatMemoryRecordEmbeddingInput(input: {
  readonly namespace: string
  readonly kind: string
  readonly tags: ReadonlyArray<string>
  readonly text: string
}): string {
  return `title: ${input.namespace}/${input.kind} tags:${input.tags.join(",")} | text: ${input.text}`
}

export function formatMemoryQueryEmbeddingInput(query: string): string {
  return `task: search result | query: ${query}`
}

export function hashEmbeddingInput(input: string): string {
  return createHash("sha256").update(input).digest("hex")
}

/**
 * SIRA-style corpus enrichment phrases carried at `content.enrichmentPhrases`.
 * Joined into the `memory_vectors.enrichment` column, indexed as a second
 * FTS5 column so bm25()/hybrid-terms match query vocabulary the record's own
 * text never uses. Lexical-index-only: never embedded.
 */
export function extractEnrichmentPhrases(
  content: unknown,
): ReadonlyArray<string> {
  if (
    content !== null &&
    typeof content === "object" &&
    "enrichmentPhrases" in content
  ) {
    const raw = (content as { enrichmentPhrases: unknown }).enrichmentPhrases
    if (Array.isArray(raw) && raw.every((p) => typeof p === "string")) {
      return raw as ReadonlyArray<string>
    }
  }
  return []
}

/**
 * Kind-aware text extraction for embedding.
 *
 * `content.text` is the default text-bearing field. Kinds that carry their
 * text under a different field declare the fallback here — beliefs, for
 * example, store their text in `content.statement` (see `BeliefContent` in
 * `@luna/core`). Records with no extractable text stay keyed-only and are
 * invisible to vector search by design.
 *
 * This is the single canonical extractor: both the write path
 * (`sqlite-vector.ts`'s `put`) and the maintenance paths (audit, reembed,
 * backfill) must use it, or records and their vectors silently disagree
 * about what is searchable.
 */
export function extractMemoryText(
  content: unknown,
  kind?: string,
): string | null {
  if (content !== null && typeof content === "object") {
    const record = content as Record<string, unknown>
    if (typeof record.text === "string") return record.text
    // The kind literal is intentionally local: importing BELIEF_KIND from
    // @luna/core would cycle (@luna/core/beliefs imports @luna/memory).
    if (kind === "belief" && typeof record.statement === "string") {
      return record.statement
    }
  }
  return null
}

function parseTags(raw: string | null): ReadonlyArray<string> {
  if (raw === null) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string")
      ? parsed
      : []
  } catch {
    return []
  }
}

function expectedHashForRow(row: VectorAuditRow): string {
  const fromKeyed = keyedTextForRow(row)
  const text = fromKeyed ?? row.text
  return hashEmbeddingInput(
    formatMemoryRecordEmbeddingInput({
      namespace: row.namespace,
      kind: row.kind ?? "unknown",
      tags: parseTags(row.tags_json),
      text,
    }),
  )
}

function keyedTextForRow(row: VectorAuditRow): string | null {
  if (row.content_json === null) return null
  try {
    return extractMemoryText(JSON.parse(row.content_json), row.kind ?? undefined)
  } catch {
    return null
  }
}

/**
 * Guarded (re)creation of `memory_fts`. Handles two cases with the same
 * check, since both leave `memory_fts` without an "enrichment" column:
 *   - Fresh / pre-FTS DB: `memory_fts` doesn't exist yet (PRAGMA table_info
 *     returns nothing) - DROP is a no-op, CREATE builds the final 2-column
 *     shape directly, and 'rebuild' seeds it from whatever rows already
 *     exist in `memory_vectors` (zero for a truly fresh DB).
 *   - Legacy DB: `memory_fts` exists with only "text" - must be dropped and
 *     recreated (FTS5 has no ALTER ADD COLUMN), then repopulated via
 *     'rebuild' from `memory_vectors` (the canonical source).
 * Callers MUST ensure `memory_vectors.enrichment` already exists before
 * calling this - 'rebuild' reads both declared columns from the content
 * table by name and fails if either is missing.
 * Old triggers are DROPped (not `CREATE TRIGGER IF NOT EXISTS`, which would
 * silently keep stale single-column trigger bodies) and recreated to write
 * both columns.
 */
function ensureMemoryFtsSchema(db: BunDatabase): void {
  const ftsCols = new Set(
    (db.query("PRAGMA table_info(memory_fts)").all() as TableInfoRow[]).map(
      (row) => row.name,
    ),
  )
  if (ftsCols.has("enrichment")) return // already final shape - no-op

  // All-or-nothing: without a transaction, a crash after CREATE VIRTUAL
  // TABLE commits but before 'rebuild' finishes would leave a final-shaped
  // but EMPTY index that the guard above then treats as migrated forever
  // (permanent silent bm25/hybrid degradation). BEGIN IMMEDIATE also
  // serializes two connections racing this migration on the same file.
  db.run("BEGIN IMMEDIATE")
  try {
    db.run(`
      DROP TRIGGER IF EXISTS memory_vectors_ai;
      DROP TRIGGER IF EXISTS memory_vectors_ad;
      DROP TRIGGER IF EXISTS memory_vectors_au;
      DROP TABLE IF EXISTS memory_fts;
    `)
    db.run(MEMORY_FTS_SCHEMA)
    db.run("COMMIT")
  } catch (cause) {
    try {
      db.run("ROLLBACK")
    } catch {
      // connection may have already rolled back (e.g. on close/crash)
    }
    throw cause
  }
}

export function ensureMemoryVectorSchema(db: BunDatabase): void {
  db.run(MEMORY_VECTOR_SCHEMA_MIGRATION)
  const keyedCols = new Set(
    (db.query("PRAGMA table_info(memory_keyed)").all() as TableInfoRow[]).map(
      (row) => row.name,
    ),
  )
  for (const col of RECORD_METADATA_COLUMNS) {
    if (!keyedCols.has(col.name)) db.run(col.sql)
  }
  const cols = new Set(
    (db.query("PRAGMA table_info(memory_vectors)").all() as TableInfoRow[]).map(
      (row) => row.name,
    ),
  )
  for (const col of METADATA_COLUMNS) {
    if (!cols.has(col.name)) db.run(col.sql)
  }
  // Enrichment column must land on memory_vectors BEFORE memory_fts is
  // (re)created below - see ensureMemoryFtsSchema's doc comment.
  if (!cols.has(ENRICHMENT_COLUMN.name)) db.run(ENRICHMENT_COLUMN.sql)
  for (const col of VECTOR_SCOPE_COLUMNS) {
    if (!cols.has(col.name)) db.run(col.sql)
  }
  db.run(
    `CREATE INDEX IF NOT EXISTS idx_vectors_scope ON memory_vectors(subject_id, visibility)`,
  )
  ensureMemoryFtsSchema(db)
}

function parseHnswDimension(sql: string | null | undefined): number | null {
  if (sql === null || sql === undefined) return null
  const match = sql.match(/float32\[(\d+)\]/)
  return match ? Number.parseInt(match[1]!, 10) : null
}

function getHnswStatus(
  db: BunDatabase,
  dbPath: string,
  embedder: EmbedderApi,
  vectorliteLoaded: boolean,
): MemoryVectorHnswStatus {
  const row = db
    .query(
      `SELECT sql FROM sqlite_master
        WHERE type='table' AND name='memory_vectors_hnsw'`,
    )
    .get() as SqliteMasterRow | null | undefined
  if (row === null || row === undefined) {
    return {
      present: false,
      dimension: null,
      compatible: null,
      extensionAvailable: vectorliteLoaded,
      indexedCount: null,
    }
  }
  const dimension = parseHnswDimension(row.sql)
  const compatible = dimension === embedder.dimension
  // The v-table references a sidecar file when its CREATE text carries the
  // vectorlite `index_file_path` string argument — the memory-only CREATE
  // has no quoted string literals at all.
  const vtableUsesSidecar =
    row.sql != null && /vectorlite\([\s\S]*'/.test(row.sql)
  // A persisted graph is actually loaded only when the sidecar file exists
  // at open. When it is missing (the close-time flush is best-effort), the
  // graph starts empty and the legacy backfill-to-count path below still
  // applies.
  const sidecarPath = deriveHnswSidecarPath(dbPath)
  const sidecarLoaded =
    vtableUsesSidecar && sidecarPath !== null && existsSync(sidecarPath)
  // Report how many active-dimension rows the HNSW graph holds. The v-table
  // is float32[dim] and can only contain rows at the embedder's dimension, so
  // the denominator a caller compares against is the active-dimension count —
  // never totalVectors (which spans other, un-indexable dimensions).
  //
  // A memory-only v-table's in-memory graph starts empty on every new
  // connection (this maintenance connection is separate from the long-lived
  // backend), so populate it from the source rows (the same recovery the
  // backend runs on open), then report the population.
  //
  // When a persisted graph was loaded from the sidecar, report THAT
  // population ("what is on disk") instead of backfilling over it.
  //
  // NOTE this does NOT keep diagnostics from touching the sidecar:
  // vectorlite rewrites it from this connection's in-memory graph when the
  // connection closes, even if the connection only read, so a status run
  // that closes after the server can still replace the server's newer graph
  // with an older snapshot. That is safe only because the backend does not
  // trust a sidecar blindly: on open it requires a provenance record (the
  // file signature it flushed plus a fingerprint of memory_vectors), and
  // `closeAndSecureSidecar` below invalidates that record whenever a
  // maintenance connection closes. The backend's open-time check, not this
  // read-only branch, is the actual safeguard against stale snapshots.
  //
  // A probe/backfill failure (extension not loaded, capacity exceeded, or a busy
  // DB after the busy_timeout) is reported as null = "unknown" rather than
  // crashing diagnostics.
  let indexedCount: number | null = null
  if (compatible) {
    try {
      const expected = (
        db
          .query(
            `SELECT count(*) AS c FROM memory_vectors WHERE dimension = ${embedder.dimension}`,
          )
          .get() as { c: number }
      ).c
      if (expected === 0) {
        indexedCount = 0
      } else if (sidecarLoaded) {
        indexedCount = probeHnswPopulation(db, embedder.dimension, expected)
      } else {
        let population = probeHnswPopulation(db, embedder.dimension, expected)
        if (population === 0) {
          backfillHnswRows(db, embedder.dimension)
          population = expected
        }
        indexedCount = population
      }
    } catch {
      indexedCount = null
    }
  }
  return {
    present: true,
    dimension,
    compatible,
    extensionAvailable: vectorliteLoaded,
    indexedCount,
  }
}

function selectAuditRows(
  db: BunDatabase,
  namespace?: string,
): ReadonlyArray<VectorAuditRow> {
  const sql = `SELECT
       v.id,
       v.namespace,
       k.kind AS kind,
       k.content_json AS content_json,
       k.tags_json AS tags_json,
       v.dimension,
       v.text,
       v.embedding_provider,
       v.embedding_model,
       v.embedding_format,
       v.embedding_input_hash,
       v.embedded_at
     FROM memory_vectors v
     LEFT JOIN memory_keyed k ON k.id = v.id
     ${namespace !== undefined ? "WHERE v.namespace = ?" : ""}
     ORDER BY v.namespace, v.id`
  return (namespace !== undefined
    ? db.query(sql).all(namespace)
    : db.query(sql).all()) as VectorAuditRow[]
}

function auditRow(row: VectorAuditRow, embedder: EmbedderApi): MemoryVectorStatusRow {
  const reasons: string[] = []
  if (row.dimension !== embedder.dimension) reasons.push("dimension")
  if (row.embedding_provider !== embedder.provider) {
    reasons.push("embedding_provider")
  }
  if (row.embedding_model !== embedder.model) reasons.push("embedding_model")
  if (row.embedding_format !== embedder.embeddingFormat) {
    reasons.push("embedding_format")
  }
  const expectedInputHash = expectedHashForRow(row)
  if (row.embedding_input_hash !== expectedInputHash) {
    reasons.push("embedding_input_hash")
  }
  return {
    id: row.id,
    namespace: row.namespace,
    dimension: row.dimension,
    embeddingProvider: row.embedding_provider,
    embeddingModel: row.embedding_model,
    embeddingFormat: row.embedding_format,
    embeddingInputHash: row.embedding_input_hash,
    expectedInputHash,
    embeddedAt: row.embedded_at,
    stale: reasons.length > 0,
    reasons,
  }
}

async function openDb(
  dbPath: string,
  opts: { dropStaleTriggers: boolean },
): Promise<{ db: BunDatabase; vectorliteLoaded: boolean }> {
  const vlInit = initVectorlite()
  const bunSqlite = (await import("bun:sqlite" as string)) as {
    Database: new (p: string) => BunDatabase
  }
  const db = new bunSqlite.Database(dbPath)
  db.run("PRAGMA foreign_keys = ON")
  // The status path can write (getHnswStatus backfills the HNSW graph in
  // order to count it when no persisted sidecar was loaded) and may run
  // while the long-lived backend holds a write lock on the same file.
  // Wait for the lock instead of failing fast with SQLITE_BUSY and
  // misreporting a populated index as empty. (Even a connection that only
  // reads rewrites the sidecar on close; see getHnswStatus.)
  db.run("PRAGMA busy_timeout = 5000")
  // Drop the stale HNSW objects (sync triggers + v-table) when the
  // extension cannot load on this connection. Whether the caller may ask
  // for that depends on what it does with the connection:
  //
  // A previous HNSW-enabled open leaves the sync triggers and v-table in
  // the schema, and SQLite compiles trigger bodies at prepare time, so a
  // stale trigger makes any write against memory_vectors throw 'no such
  // module: vectorlite'. A mutating reembed MUST write that table, so it
  // drops them up front (the v-table DROP itself needs the module
  // registered, so it throws here and is swallowed — that is fine: with
  // the triggers gone the v-table is inert, and the backend recreates any
  // missing triggers via CREATE TRIGGER IF NOT EXISTS on its next open).
  //
  // Read-only callers (status, dry-run reembed) must NOT drop them: the
  // triggers are shared schema, and a healthy backend running against the
  // same file only recreates them at open — a degraded status call would
  // silently stop its later writes from entering the HNSW graph until it
  // restarts. Those paths never write memory_vectors (their v-table probe
  // is try/catch-guarded and reports indexedCount null), so they degrade
  // fine with the triggers left in place.
  const dropStaleHnswObjects = (): void => {
    try {
      db.run(`DROP TRIGGER IF EXISTS memory_vectors_hnsw_ai`)
      db.run(`DROP TRIGGER IF EXISTS memory_vectors_hnsw_ad`)
      db.run(`DROP TRIGGER IF EXISTS memory_vectors_hnsw_au`)
      db.run(`DROP TABLE IF EXISTS memory_vectors_hnsw`)
    } catch {
      /* best-effort */
    }
  }
  let vectorliteLoaded = false
  if (vlInit.ok) {
    try {
      db.loadExtension?.(vlInit.path)
      vectorliteLoaded = true
    } catch {
      // Best-effort, mirroring the backend's load path: vlInit.ok only
      // means the extension file resolved, not that this connection can
      // load it (e.g. Homebrew sqlite ABI skew vs the vectorlite
      // prebuilt).
      if (opts.dropStaleTriggers) dropStaleHnswObjects()
    }
  } else if (opts.dropStaleTriggers) {
    // Same stale-trigger hazard when the extension file itself never
    // resolved: a previous HNSW-enabled open left the triggers behind.
    dropStaleHnswObjects()
  }
  return { db, vectorliteLoaded }
}

/**
 * Close a maintenance connection and re-tighten the HNSW sidecar to 0o600.
 *
 * The v-table's `index_file_path` is baked into its `sqlite_master` schema by
 * the backend, so a maintenance connection that touches `memory_vectors_hnsw`
 * (status probe/backfill, reembed's trigger-driven mutations) makes vectorlite
 * REWRITE the sidecar on close — at the process umask (typically 0644), which
 * would silently undo the backend's owner-only posture. Re-chmod after close so
 * `luna memory status`/`reembed` can't loosen the persisted graph's perms.
 *
 * That rewrite also means the sidecar now holds THIS connection's graph, which
 * may be older than the backend's (or, after reembed, differ from what the
 * backend flushed). Drop the backend's provenance record so its next open
 * rebuilds from memory_vectors instead of trusting this file.
 */
function closeAndSecureSidecar(db: BunDatabase, dbPath: string): void {
  db.close()
  const sidecar = deriveHnswSidecarPath(dbPath)
  if (sidecar !== null) {
    secureSidecar(sidecar)
    removeHnswMeta(sidecar)
  }
}

export function getMemoryVectorStatus(args: {
  readonly dbPath: string
  readonly embedder: EmbedderApi
}): Effect.Effect<MemoryVectorStatus, MemoryBackendError> {
  return Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => openDb(args.dbPath, { dropStaleTriggers: false }),
      catch: (cause) => asError("status.open", cause),
    }),
    (handle) =>
      Effect.try({
        try: () => {
          const db = handle.db
          ensureMemoryVectorSchema(db)
          const rawRows = selectAuditRows(db)
          const rows = rawRows.map((row) => auditRow(row, args.embedder))
          const groupsByKey = new Map<string, MemoryVectorStatusGroup>()
          for (const row of rows) {
            const key = [
              row.dimension,
              row.embeddingProvider,
              row.embeddingModel,
              row.embeddingFormat,
            ].join("\u0000")
            const existing = groupsByKey.get(key)
            const compatible =
              row.dimension === args.embedder.dimension &&
              row.embeddingProvider === args.embedder.provider &&
              row.embeddingModel === args.embedder.model &&
              row.embeddingFormat === args.embedder.embeddingFormat
            groupsByKey.set(key, {
              count: (existing?.count ?? 0) + 1,
              dimension: row.dimension,
              embeddingProvider: row.embeddingProvider,
              embeddingModel: row.embeddingModel,
              embeddingFormat: row.embeddingFormat,
              compatible,
            })
          }
          return {
            active: {
              provider: args.embedder.provider,
              model: args.embedder.model,
              dimension: args.embedder.dimension,
              embeddingFormat: args.embedder.embeddingFormat,
            },
            totalVectors: rows.length,
            staleVectors: rows.filter((row) => row.stale).length,
            hnsw: getHnswStatus(
              db,
              args.dbPath,
              args.embedder,
              handle.vectorliteLoaded,
            ),
            groups: Array.from(groupsByKey.values()).sort(
              (a, b) =>
                a.dimension - b.dimension ||
                a.embeddingProvider.localeCompare(b.embeddingProvider) ||
                a.embeddingModel.localeCompare(b.embeddingModel) ||
                a.embeddingFormat.localeCompare(b.embeddingFormat),
            ),
            rows,
          } satisfies MemoryVectorStatus
        },
        catch: (cause) => asError("status", cause),
      }),
    (handle) => Effect.sync(() => closeAndSecureSidecar(handle.db, args.dbPath)),
  )
}

interface MissingVectorRow {
  readonly id: string
  readonly namespace: string
  readonly kind: string | null
  readonly content_json: string | null
  readonly tags_json: string | null
  readonly scope_json: string | null
  readonly updated_at: number
}

/**
 * Keyed rows that never got a vector row — e.g. beliefs written before
 * kind-aware extraction, or records written while the embedder was
 * unavailable. Returns them ordered by (namespace, id) for stable runs.
 */
function selectMissingVectorRows(
  db: BunDatabase,
  namespace?: string,
): ReadonlyArray<MissingVectorRow> {
  const sql = `SELECT k.id, k.namespace, k.kind, k.content_json, k.tags_json,
            k.scope_json, k.updated_at
     FROM memory_keyed k LEFT JOIN memory_vectors v ON v.id = k.id
     WHERE v.id IS NULL
     ${namespace !== undefined ? "AND k.namespace = ?" : ""}
     ORDER BY k.namespace, k.id`
  return (
    namespace !== undefined
      ? db.query(sql).all(namespace)
      : db.query(sql).all()
  ) as MissingVectorRow[]
}

/**
 * Embed and insert vector rows for keyed rows that lack them. Plain INSERTs:
 * the AFTER INSERT trigger on `memory_vectors` keeps `memory_fts` and the
 * HNSW v-table in sync, exactly as the write path relies on.
 */
function backfillMissingVectors(args: {
  db: BunDatabase
  embedder: EmbedderApi
  namespace?: string
  limit?: number
  dryRun: boolean
}): Effect.Effect<
  { backfilled: number; skipped: number; rows: MemoryReembedRow[] },
  MemoryBackendError
> {
  return Effect.gen(function* () {
    const missing = yield* Effect.try({
      try: () => selectMissingVectorRows(args.db, args.namespace),
      catch: (cause) => asError("reembed.backfill.scan", cause),
    })
    const rows: MemoryReembedRow[] = []
    let backfilled = 0
    let skipped = 0
    // The limit counts actionable rows only. Slicing the scan list
    // before classifying it let permanently-skipped text-less rows
    // (keyed-only records are a designed state) consume the whole
    // budget on every run, starving actionable rows that sort after
    // them no matter how often reembed ran at that limit.
    let actionable = 0
    for (const row of missing) {
      if (args.limit !== undefined && actionable >= args.limit) break
      let content: unknown = null
      try {
        content =
          row.content_json === null ? null : JSON.parse(row.content_json)
      } catch {
        content = null
      }
      let scope: MemoryScope | undefined
      try {
        scope =
          row.scope_json === null
            ? undefined
            : (JSON.parse(row.scope_json) as MemoryScope)
      } catch {
        scope = undefined
      }
      const text = extractMemoryText(content, row.kind ?? undefined)
      if (text === null) {
        skipped++
        rows.push({
          id: row.id,
          namespace: row.namespace,
          reasons: ["missing-vector"],
          action: "skipped",
          skipReason: "no extractable text in memory_keyed",
        })
        continue
      }
      actionable++
      if (args.dryRun) {
        rows.push({
          id: row.id,
          namespace: row.namespace,
          reasons: ["missing-vector"],
          action: "would-reembed",
        })
        continue
      }
      const embeddingInput = formatMemoryRecordEmbeddingInput({
        namespace: row.namespace,
        kind: row.kind ?? "unknown",
        tags: parseTags(row.tags_json),
        text,
      })
      const vec = yield* args.embedder.embed(embeddingInput).pipe(
        Effect.mapError((cause) => asError("reembed.backfill.embed", cause)),
      )
      if (vec.length !== args.embedder.dimension) {
        return yield* Effect.fail(
          asError(
            "reembed.backfill.embed",
            new Error(
              `dimension mismatch: got ${vec.length} expected ${args.embedder.dimension}`,
            ),
          ),
        )
      }
      const embeddingBuf = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
      const embeddedAt = Date.now()
      const inputHash = hashEmbeddingInput(embeddingInput)
      // Scope is denormalized at write time from the effective scope so
      // vector ranking can filter by visibility before ranking.
      const effectiveScope = effectiveMemoryScope({
        id: row.id,
        namespace: row.namespace,
        kind: row.kind ?? "unknown",
        content: content as Record<string, unknown>,
        schemaVersion: 0,
        createdAt: 0,
        updatedAt: row.updated_at,
        tags: parseTags(row.tags_json),
        ...(scope !== undefined ? { scope } : {}),
      } as MemoryRecord)
      // Lost-update guard (mirrors the stale-row path in
      // reembedMemoryVectors): the missing-vector snapshot was taken up
      // front and the embedding calls between the scan and this row are
      // slow, so a concurrent put() may have written the vector
      // meanwhile, and a concurrent delete() may have removed the keyed
      // row. INSERT OR IGNORE turns the concurrent-write race into a
      // no-op instead of failing the whole reembed run with a UNIQUE
      // constraint error; the concurrent writer already stored the
      // correct vector, so there is nothing to backfill. An ignored
      // insert fires no AFTER INSERT trigger, so FTS/HNSW stay
      // consistent. The delete race needs its own check below: OR IGNORE
      // does not apply to foreign-key violations, so inserting for a
      // deleted keyed row would still raise SQLITE_CONSTRAINT_FOREIGNKEY.
      // Existence alone is not enough, though: a concurrent put() that
      // removes the text (or tightens the scope) leaves the keyed row
      // present with no vector, and inserting the scan-time snapshot
      // would resurrect the removed text under the old scope. The
      // keyed row must still match the snapshot field for field.
      const backfillOutcome = yield* Effect.try({
        try: (): "inserted" | "concurrent-write" | "deleted" | "changed" => {
          args.db.run("BEGIN IMMEDIATE")
          try {
            // Re-check the keyed row inside the transaction: a
            // concurrent delete() may have removed it since the scan.
            // BEGIN IMMEDIATE holds the write lock, so the check is
            // stable through the INSERT below.
            const keyed = args.db
              .query(
                `SELECT namespace, kind, content_json, tags_json,
                        scope_json, updated_at
                 FROM memory_keyed WHERE id = ?`,
              )
              .get(row.id) as Omit<MissingVectorRow, "id"> | null | undefined
            if (keyed == null) {
              args.db.run("COMMIT")
              return "deleted"
            }
            if (
              keyed.namespace !== row.namespace ||
              keyed.kind !== row.kind ||
              keyed.content_json !== row.content_json ||
              keyed.tags_json !== row.tags_json ||
              keyed.scope_json !== row.scope_json ||
              keyed.updated_at !== row.updated_at
            ) {
              args.db.run("COMMIT")
              return "changed"
            }
            const result = args.db
              .query(
                `INSERT OR IGNORE INTO memory_vectors
                   (id, namespace, embedding, dimension, text, ts,
                    embedding_provider, embedding_model, embedding_format,
                    embedding_input_hash, embedded_at, enrichment,
                    observer_id, subject_id, visibility)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
              )
              .run(
                row.id,
                row.namespace,
                embeddingBuf,
                args.embedder.dimension,
                text,
                row.updated_at,
                args.embedder.provider,
                args.embedder.model,
                args.embedder.embeddingFormat,
                inputHash,
                embeddedAt,
                extractEnrichmentPhrases(content).join(" "),
                effectiveScope.observerId,
                effectiveScope.subjectId,
                effectiveScope.visibility,
              )
            if (result.changes === 0) {
              // Distinguish the two races: a vector row now present
              // means the concurrent writer won; absent means the keyed
              // row was deleted since the scan.
              const existing = args.db
                .query(`SELECT id FROM memory_vectors WHERE id = ?`)
                .get(row.id) as { id: string } | null | undefined
              args.db.run("COMMIT")
              return existing != null ? "concurrent-write" : "deleted"
            }
            args.db.run("COMMIT")
            return "inserted"
          } catch (txnErr) {
            try {
              args.db.run("ROLLBACK")
            } catch {
              /* original error wins */
            }
            throw txnErr
          }
        },
        catch: (cause) => asError("reembed.backfill.insert", cause),
      })
      if (backfillOutcome !== "inserted") {
        skipped++
        rows.push({
          id: row.id,
          namespace: row.namespace,
          reasons: ["missing-vector"],
          action: "skipped",
          skipReason:
            backfillOutcome === "concurrent-write"
              ? "row already has a vector (concurrent write); the concurrent writer already stored fresh vectors"
              : backfillOutcome === "changed"
                ? "row changed since the scan (concurrent write); the scan snapshot is stale"
                : "row deleted since the scan (concurrent delete)",
        })
        continue
      }
      backfilled++
      rows.push({
        id: row.id,
        namespace: row.namespace,
        reasons: ["missing-vector"],
        action: "backfilled",
      })
    }
    return { backfilled, skipped, rows }
  })
}

/**
 * One-time backfill of the denormalized scope columns on `memory_vectors`
 * for rows written before they existed (Fix 4). Rows whose `subject_id` is
 * still the migration default get their effective scope computed from the
 * keyed row (explicit scope or the legacy namespace/kind default).
 *
 * Runs at backend Layer build, right after `ensureMemoryVectorSchema`, so
 * it is a no-op on healthy stores and self-heals old ones. Returns the
 * number of rows updated.
 */
export function backfillVectorScopes(db: BunDatabase): number {
  const rows = db.query(
    `SELECT v.id AS id, k.namespace AS namespace, k.kind AS kind,
            k.scope_json AS scope_json
       FROM memory_vectors v
       JOIN memory_keyed k ON k.id = v.id
      WHERE v.subject_id = ''`,
  ).all() as {
    id: string
    namespace: string
    kind: string | null
    scope_json: string | null
  }[]
  if (rows.length === 0) return 0
  const update = db.query(
    `UPDATE memory_vectors
        SET observer_id = ?, subject_id = ?, visibility = ?
      WHERE id = ?`,
  )
  let n = 0
  for (const row of rows) {
    let scope: MemoryScope | undefined
    if (row.scope_json !== null) {
      try {
        scope = JSON.parse(row.scope_json) as MemoryScope
      } catch {
        scope = undefined
      }
    }
    // Only namespace/kind/scope feed effectiveMemoryScope; the rest is filler.
    const rec = {
      id: row.id,
      namespace: row.namespace,
      kind: row.kind ?? "unknown",
      content: {},
      schemaVersion: 0,
      createdAt: 0,
      updatedAt: 0,
      tags: [],
      ...(scope !== undefined ? { scope } : {}),
    } as MemoryRecord
    const effective = effectiveMemoryScope(rec)
    update.run(effective.observerId, effective.subjectId, effective.visibility, row.id)
    n++
  }
  return n
}

export function reembedMemoryVectors(args: {
  readonly dbPath: string
  readonly embedder: EmbedderApi
  readonly dryRun: boolean
  readonly namespace?: string
  readonly limit?: number
}): Effect.Effect<MemoryReembedResult, MemoryBackendError> {
  return Effect.acquireUseRelease(
    Effect.tryPromise({
      // Only the mutating reembed drops stale triggers: it must UPDATE
      // memory_vectors, and a stale trigger body would throw at prepare
      // time without the module. Dry-run never writes that table, so it
      // leaves the shared schema alone (see openDb).
      try: () => openDb(args.dbPath, { dropStaleTriggers: !args.dryRun }),
      catch: (cause) => asError("reembed.open", cause),
    }),
    (handle) =>
      Effect.gen(function* () {
        const db = handle.db
        const candidates = yield* Effect.try({
          try: () => {
            ensureMemoryVectorSchema(db)
            const rawRows = selectAuditRows(db, args.namespace)
            const stale = rawRows
              .map((raw) => ({ raw, audit: auditRow(raw, args.embedder) }))
              .filter((entry) => entry.audit.stale)
            return {
              scannedRows: rawRows.length,
              // Not sliced here: the limit counts actionable rows, and
              // text-less stale rows are permanent skips that must not
              // consume it (see backfillMissingVectors).
              stale,
              staleTotal: stale.length,
            }
          },
          catch: (cause) => asError("reembed.scan", cause),
        })

        if (args.dryRun) {
          // --limit caps the TOTAL actionable rows processed across
          // both phases, not each phase; text-less stale rows are
          // permanent skips and do not consume it (mirrors the real
          // run below, so dry-run accounting matches).
          const staleRows: MemoryReembedRow[] = []
          let staleActionable = 0
          let staleSkipped = 0
          for (const { raw, audit } of candidates.stale) {
            if (args.limit !== undefined && staleActionable >= args.limit) {
              break
            }
            if (keyedTextForRow(raw) === null) {
              staleSkipped++
              staleRows.push({
                id: audit.id,
                namespace: audit.namespace,
                reasons: audit.reasons,
                action: "skipped",
                skipReason: "missing content.text in memory_keyed",
              })
              continue
            }
            staleActionable++
            staleRows.push({
              id: audit.id,
              namespace: audit.namespace,
              reasons: audit.reasons,
              action: "would-reembed",
            })
          }
          const backfill = yield* backfillMissingVectors({
            db,
            embedder: args.embedder,
            ...(args.namespace !== undefined
              ? { namespace: args.namespace }
              : {}),
            ...(args.limit !== undefined
              ? { limit: Math.max(0, args.limit - staleActionable) }
              : {}),
            dryRun: true,
          })
          return {
            dryRun: true,
            scannedRows: candidates.scannedRows,
            staleRows: candidates.staleTotal,
            reembedded: 0,
            backfilled: 0,
            skipped: staleSkipped + backfill.skipped,
            rows: [...staleRows, ...backfill.rows],
          }
        }

        const rows: MemoryReembedRow[] = []
        let reembedded = 0
        let skipped = 0
        // Actionable attempts against --limit; text-less skips below
        // do not consume it (they would otherwise starve every
        // actionable row sorting after them, run after run).
        let staleActionable = 0
        for (const candidate of candidates.stale) {
          if (args.limit !== undefined && staleActionable >= args.limit) {
            break
          }
          const text = keyedTextForRow(candidate.raw)
          if (text === null) {
            skipped++
            rows.push({
              id: candidate.audit.id,
              namespace: candidate.audit.namespace,
              reasons: candidate.audit.reasons,
              action: "skipped",
              skipReason: "missing content.text in memory_keyed",
            })
            continue
          }
          staleActionable++
          // Re-derive the enrichment phrases from the current keyed content,
          // mirroring put()'s write path: this UPDATE rebuilds the vector
          // row, so the FTS enrichment column must track
          // content.enrichmentPhrases here too — otherwise the re-embedded
          // row's lexical index stays stale until its next put().
          let content: unknown = null
          try {
            content =
              candidate.raw.content_json === null
                ? null
                : JSON.parse(candidate.raw.content_json)
          } catch {
            content = null
          }
          const enrichment = extractEnrichmentPhrases(content).join(" ")
          const embeddingInput = formatMemoryRecordEmbeddingInput({
            namespace: candidate.raw.namespace,
            kind: candidate.raw.kind ?? "unknown",
            tags: parseTags(candidate.raw.tags_json),
            text,
          })
          const vec = yield* args.embedder.embed(embeddingInput).pipe(
            Effect.mapError((cause) => asError("reembed.embed", cause)),
          )
          if (vec.length !== args.embedder.dimension) {
            return yield* Effect.fail(
              asError(
                "reembed.embed",
                new Error(
                  `dimension mismatch: got ${vec.length} expected ${args.embedder.dimension}`,
                ),
              ),
            )
          }
          const embeddingBuf = new Uint8Array(
            vec.buffer,
            vec.byteOffset,
            vec.byteLength,
          )
          const embeddedAt = Date.now()
          const inputHash = hashEmbeddingInput(embeddingInput)
          const rowUpdated = yield* Effect.try({
            try: (): boolean => {
              db.run("BEGIN IMMEDIATE")
              try {
                // Lost-update guard: the candidate snapshot was taken up
                // front, and the embedding calls between the scan and this
                // row are slow, so a concurrent put()/delete() may have
                // rewritten the row meanwhile. Re-check the snapshot inside
                // the transaction and skip when it moved; the concurrent
                // writer already stored fresh vectors for this id, so
                // overwriting them with the stale scan snapshot would
                // corrupt the row (stale text/embedding/hash with a fresh
                // embedded_at).
                //
                // The check covers both halves of the row: the keyed fields
                // plus the input hash, AND the vector metadata. A concurrent
                // put() that re-embeds unchanged content with a different
                // model leaves the keyed fields and the input hash (which
                // covers only namespace/kind/tags/text) untouched while
                // rewriting dimension/provider/model/format/embedded_at;
                // without the metadata comparison the guard would miss that
                // rewrite and clobber the fresh vector with the scan-time
                // one.
                const current = db
                  .query(
                    `SELECT k.content_json AS content_json,
                            k.tags_json AS tags_json,
                            k.kind AS kind,
                            k.namespace AS namespace,
                            v.embedding_input_hash AS embedding_input_hash,
                            v.dimension AS dimension,
                            v.embedding_provider AS embedding_provider,
                            v.embedding_model AS embedding_model,
                            v.embedding_format AS embedding_format,
                            v.embedded_at AS embedded_at
                       FROM memory_vectors v
                       LEFT JOIN memory_keyed k ON k.id = v.id
                      WHERE v.id = ?`,
                  )
                  .get(candidate.raw.id) as
                  | {
                      readonly content_json: string | null
                      readonly tags_json: string | null
                      readonly kind: string | null
                      readonly namespace: string | null
                      readonly embedding_input_hash: string | null
                      readonly dimension: number | null
                      readonly embedding_provider: string | null
                      readonly embedding_model: string | null
                      readonly embedding_format: string | null
                      readonly embedded_at: number | null
                    }
                  | null
                  | undefined
                const moved =
                  current == null ||
                  current.content_json !== candidate.raw.content_json ||
                  current.tags_json !== candidate.raw.tags_json ||
                  current.kind !== candidate.raw.kind ||
                  current.namespace !== candidate.raw.namespace ||
                  current.embedding_input_hash !==
                    candidate.raw.embedding_input_hash ||
                  current.dimension !== candidate.raw.dimension ||
                  current.embedding_provider !==
                    candidate.raw.embedding_provider ||
                  current.embedding_model !== candidate.raw.embedding_model ||
                  current.embedding_format !==
                    candidate.raw.embedding_format ||
                  current.embedded_at !== candidate.raw.embedded_at
                if (moved) {
                  db.run("ROLLBACK")
                  return false
                }
                db.query(
                  `UPDATE memory_vectors
                      SET embedding = ?,
                          dimension = ?,
                          text = ?,
                          ts = ?,
                          embedding_provider = ?,
                          embedding_model = ?,
                          embedding_format = ?,
                          embedding_input_hash = ?,
                          embedded_at = ?,
                          enrichment = ?
                    WHERE id = ?`,
                ).run(
                  embeddingBuf,
                  args.embedder.dimension,
                  text,
                  embeddedAt,
                  args.embedder.provider,
                  args.embedder.model,
                  args.embedder.embeddingFormat,
                  inputHash,
                  embeddedAt,
                  enrichment,
                  candidate.raw.id,
                )
                db.run("COMMIT")
                return true
              } catch (txnErr) {
                try {
                  db.run("ROLLBACK")
                } catch {
                  /* original error wins */
                }
                throw txnErr
              }
            },
            catch: (cause) => asError("reembed.update", cause),
          })
          if (!rowUpdated) {
            skipped++
            rows.push({
              id: candidate.audit.id,
              namespace: candidate.audit.namespace,
              reasons: candidate.audit.reasons,
              action: "skipped",
              skipReason:
                "row changed since the scan (concurrent write); the concurrent writer already stored fresh vectors",
            })
            continue
          }
          reembedded++
          rows.push({
            id: candidate.audit.id,
            namespace: candidate.audit.namespace,
            reasons: candidate.audit.reasons,
            action: "reembedded",
          })
        }

        // Missing-vector backfill: keyed rows that never got a vector row
        // (pre-kind-aware-extraction beliefs, embedder-outage writes).
        // Only the budget the stale reembed did not use remains: --limit
        // caps the TOTAL rows processed, not each phase. Rows skipped
        // above (concurrent write) were not processed, so they do not
        // consume budget.
        const backfill = yield* backfillMissingVectors({
          db,
          embedder: args.embedder,
          ...(args.namespace !== undefined ? { namespace: args.namespace } : {}),
          ...(args.limit !== undefined
            ? { limit: Math.max(0, args.limit - reembedded) }
            : {}),
          dryRun: false,
        })
        for (const row of backfill.rows) rows.push(row)

        return {
          dryRun: false,
          scannedRows: candidates.scannedRows,
          staleRows: candidates.staleTotal,
          reembedded,
          backfilled: backfill.backfilled,
          skipped: skipped + backfill.skipped,
          rows,
        }
      }),
    (handle) => Effect.sync(() => closeAndSecureSidecar(handle.db, args.dbPath)),
  )
}
