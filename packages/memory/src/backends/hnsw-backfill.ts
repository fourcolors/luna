/**
 * hnsw-backfill — shared HNSW v-table probe + population helpers.
 *
 * Vectorlite v-tables created without `index_file_path` are memory-only:
 * the SQLite schema persists across process restarts AND across separate
 * `bun:sqlite` `Database` connections, but the in-memory HNSW graph does
 * NOT. Any connection that opens the DB sees an empty index — and the
 * existing AFTER INSERT trigger only populates rows inserted via THIS
 * connection during ITS lifetime.
 *
 * Two primitives are shared by the backend (`sqlite-vector.ts`) and the
 * maintenance/status path (`sqlite-vector-maintenance.ts`) so the probe SQL
 * lives in exactly one place:
 *   - `probeHnswPopulation` — how many rows the graph recalls for a dimension.
 *   - `backfillHnswRows` — copy every source row at a dimension into the graph.
 * `backfillHnswIfEmpty` composes them for the common "rebuild if empty" case.
 * `fingerprintHnswSource` and `readDataVersion` support the sidecar trust
 * check (see hnsw-sidecar.ts): what the graph SHOULD contain, and whether
 * another connection committed to the database in the meantime.
 *
 * `MinimalDb` is a deliberately small structural type: `hnsw-backfill` is
 * imported BY `sqlite-vector-maintenance`, so it cannot import that module's
 * `BunDatabase` type without creating a cycle.
 */

import { createHash } from "node:crypto"

interface MinimalDb {
  readonly run: (sql: string) => void
  readonly query: (sql: string) => {
    readonly get: (...p: unknown[]) => unknown
    readonly all: (...p: unknown[]) => unknown[]
  }
}

/**
 * How many rows the in-memory HNSW graph can recall for `dimension`, measured
 * by knn_search-ing any one stored embedding for the top `k`. Returns 0 when
 * there are no source rows at this dimension.
 *
 * vectorlite forces `ef = max(ef_, k)`, so passing `k = (active-dimension row
 * count)` makes recall exhaustive — the result length is the exact count of
 * rows the graph holds for this dimension, not an approximate sample.
 *
 * THROWS if the v-table is absent or the extension is not loaded; callers
 * decide how to treat that (the backend disables HNSW; status reports null).
 */
function probeHnswRowids(
  db: MinimalDb,
  dimension: number,
  k: number,
): ReadonlyArray<number> {
  const sample = db
    .query(
      `SELECT embedding FROM memory_vectors WHERE dimension = ${dimension} LIMIT 1`,
    )
    .get() as { embedding: Uint8Array } | null | undefined
  if (sample?.embedding == null) return []
  const hits = db
    .query(
      `SELECT rowid FROM memory_vectors_hnsw
        WHERE knn_search(embedding, knn_param(?, ?))`,
    )
    .all(sample.embedding, Math.max(1, k)) as Array<{ rowid: number }>
  return hits.map((hit) => hit.rowid)
}

export function probeHnswPopulation(
  db: MinimalDb,
  dimension: number,
  k: number,
): number {
  return probeHnswRowids(db, dimension, k).length
}

/**
 * INSERT every `memory_vectors` row at `dimension` into the HNSW v-table,
 * rebuilding the in-memory graph from the persisted source side. Vectorlite
 * v-tables don't support generic SELECT, so we read the source and copy
 * rowid + embedding across. THROWS on an already-present rowid or when the
 * index `max_elements` cap is exceeded.
 */
export function backfillHnswRows(db: MinimalDb, dimension: number): void {
  db.run(
    `INSERT INTO memory_vectors_hnsw(rowid, embedding)
       SELECT rowid, embedding FROM memory_vectors
        WHERE dimension = ${dimension}`,
  )
}

/**
 * Every rowid the graph holds, recalled exhaustively. `probeHnswRowids`
 * with `k = expected` caps the result at the source count, which cannot
 * distinguish a complete graph from one holding ghost rowids (see
 * `backfillHnswIfEmpty`). Start one past the source count and double
 * until the recall comes back short of `k`, which proves `k` covered
 * the whole graph.
 */
function probeAllHnswRowids(
  db: MinimalDb,
  dimension: number,
  expected: number,
): ReadonlyArray<number> {
  let k = expected + 1
  for (;;) {
    const hits = probeHnswRowids(db, dimension, k)
    if (hits.length < k) return hits
    k *= 2
  }
}

/**
 * Returns `true` when a backfill/repair was performed, `false` when the
 * graph already held exactly the source rowids at `dimension`. A probe
 * error is treated as empty (best-effort recovery — if the backfill
 * INSERT also throws, the caller's try/catch takes over).
 *
 * Completeness, not just emptiness: a partially populated graph must be
 * topped up, not served as complete. Partial graphs are reachable on a
 * plain reopen with no sidecar file — the scope backfill UPDATEs only
 * scope-less rows before HNSW setup, each UPDATE fires the sync trigger,
 * and the empty graph ends up seeded with just that subset. A `k=1`
 * emptiness probe then saw a non-empty graph and skipped the rebuild,
 * so vec search silently missed every other row.
 *
 * Rowid set, not just population: vectorlite graph mutations are not
 * transactional, so a put() DELETE+INSERT followed by a ROLLBACK (e.g.
 * COMMIT fails) restores `memory_vectors` but leaves a ghost rowid in
 * the graph and drops the real one — same count, wrong set. A count
 * probe called that graph complete and vec search silently missed the
 * real row, self-perpetuating across opens. Compare the recalled
 * rowids against the source rowids instead: delete ghosts, insert the
 * missing. The exhaustive probe costs one full recall on opens that
 * were not already proven populated; only the divergent rowids are
 * touched, so a healthy graph is verified, not rebuilt.
 */
export function backfillHnswIfEmpty(db: MinimalDb, dimension: number): boolean {
  const sourceIds = (
    db
      .query(
        `SELECT rowid FROM memory_vectors WHERE dimension = ${dimension}`,
      )
      .all() as Array<{ rowid: number }>
  ).map((row) => row.rowid)
  const expected = sourceIds.length
  if (expected === 0) return false
  let present: ReadonlyArray<number>
  try {
    present = probeAllHnswRowids(db, dimension, expected)
  } catch {
    // Probe failed (e.g. extension half-loaded). Treat as empty and attempt
    // the backfill; if that also throws, the caller's try/catch handles it.
    present = []
  }
  if (present.length === 0) {
    backfillHnswRows(db, dimension)
    return true
  }
  const presentSet = new Set(present)
  const sourceSet = new Set(sourceIds)
  const ghosts = present.filter((rowid) => !sourceSet.has(rowid))
  const missing = sourceIds.filter((rowid) => !presentSet.has(rowid))
  if (ghosts.length === 0 && missing.length === 0) return false
  // MinimalDb stays read-shaped for its other callers; the real
  // bun:sqlite statement behind query() also carries run().
  const remove = db.query(
    `DELETE FROM memory_vectors_hnsw WHERE rowid = ?`,
  ) as unknown as { readonly run: (...p: unknown[]) => unknown }
  for (const rowid of ghosts) remove.run(rowid)
  if (missing.length > 0) {
    const source = db
      .query(
        `SELECT rowid, embedding FROM memory_vectors
          WHERE dimension = ${dimension}`,
      )
      .all() as Array<{ rowid: number; embedding: Uint8Array }>
    const insert = db.query(
      `INSERT INTO memory_vectors_hnsw(rowid, embedding) VALUES (?, ?)`,
    ) as unknown as { readonly run: (...p: unknown[]) => unknown }
    const missingSet = new Set(missing)
    for (const row of source) {
      if (missingSet.has(row.rowid)) insert.run(row.rowid, row.embedding)
    }
  }
  return true
}

/**
 * Fingerprint of the rows an HNSW graph at `dimension` must hold: sha256
 * over (rowid, embedding bytes) in rowid order. Those two values are exactly
 * what `backfillHnswRows` copies into the graph, so any edit (DELETE +
 * INSERT, with or without rowid reuse), delete or add changes it, even when
 * the row count does not. Paged by rowid so a large table is never
 * materialised at once.
 */
export function fingerprintHnswSource(db: MinimalDb, dimension: number): string {
  const hash = createHash("sha256")
  hash.update(`dim=${dimension};`)
  const page = db.query(
    `SELECT rowid AS rid, embedding FROM memory_vectors
      WHERE dimension = ${dimension} AND rowid > ?
      ORDER BY rowid LIMIT 512`,
  )
  let after = -1
  for (;;) {
    const rows = page.all(after) as Array<{
      rid: number
      embedding: Uint8Array
    }>
    if (rows.length === 0) break
    for (const row of rows) {
      hash.update(`${row.rid}:${row.embedding.byteLength};`)
      hash.update(row.embedding)
      after = row.rid
    }
  }
  return hash.digest("hex")
}

/**
 * SQLite `PRAGMA data_version`: unchanged for this connection's own commits,
 * different after ANY other connection committed in the meantime. Lets the
 * backend notice that memory_vectors changed behind its in-memory graph.
 */
export function readDataVersion(db: MinimalDb): number {
  const row = db.query("PRAGMA data_version").get() as {
    data_version: number
  }
  return row.data_version
}
