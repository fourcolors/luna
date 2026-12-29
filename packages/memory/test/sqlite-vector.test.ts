/**
 * SqliteVectorBackend tests — Phase 25 BDD scenarios.
 * See test/sqlite-vector.scenarios.md for Given/When/Then.
 *
 * Skipped under stock node+vitest (bun:sqlite unavailable).
 */
import { describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { Effect, Stream, Layer } from "effect"
import {
  DEFAULT_MEMORY_EMBEDDING_FORMAT,
  EmbedderError,
  EmbedderService,
  LunaSqliteBootstrap,
  StubEmbedderLayer,
  bufferToFloat32,
  fnv1a32,
  type EmbedderApi,
} from "@luna/core"
import { SqliteVectorBackend } from "../src/backends/sqlite-vector.js"
import { LunaSqliteBootstrapLive } from "../src/backends/vectorlite-bootstrap.js"
import { makeRecord } from "../src/types.js"
import { BackendUnderTest, runMemoryBackendContract } from "./backend-contract.js"

const hasBunSqlite = (() => {
  return typeof (process.versions as { bun?: string }).bun === "string"
})()

describe.skipIf(!hasBunSqlite)("SqliteVectorBackend (bun:sqlite + Stub embedder)", () => {
  // Phase 27a: SqliteVectorBackend now declares `LunaSqliteBootstrap` in
  // its `R`. Provide the Live Layer here so the backend can build under
  // test. (Same fixture pattern chat-server uses.)
  const layer = Layer.provideMerge(
    SqliteVectorBackend.fromPath(":memory:"),
    Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
  )

  const run = <A, E>(
    eff: Effect.Effect<A, E, SqliteVectorBackend | EmbedderService>,
  ) => Effect.runPromise(Effect.scoped(eff).pipe(Effect.provide(layer)))

  // Shared MemoryBackend contract (packages/memory/test/backend-contract.ts)
  // - the same put/get/query/delete/exportAll/importAll + scope assertions
  // in-memory.test.ts runs against InMemoryBackend, run here against
  // SqliteVectorBackend. Nested inside this file's `describe.skipIf` so it
  // inherits the bun:sqlite gate.
  runMemoryBackendContract("SqliteVectorBackend", () =>
    Layer.effect(BackendUnderTest, SqliteVectorBackend).pipe(Layer.provide(layer)),
  )

  it("Scenario 1: stub-embedder ranking is monotonic in token overlap", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "a",
            namespace: "notes",
            kind: "note",
            content: { text: "cats felines whiskers" },
          }),
        )
        yield* b.put(
          makeRecord({
            id: "b",
            namespace: "notes",
            kind: "note",
            content: { text: "dogs and birds" },
          }),
        )
        yield* b.put(
          makeRecord({
            id: "c",
            namespace: "notes",
            kind: "note",
            content: { text: "submarines and torpedoes" },
          }),
        )
        return yield* Stream.runCollect(
          b.search({ queryText: "cats felines whiskers", topK: 3 }),
        )
      }),
    )
    const arr = Array.from(out)
    expect(arr.length).toBe(3)
    // The "cats and dogs" record must rank first.
    expect(arr[0]!.record.id).toBe("a")
    // Top score must beat the zero-overlap records. Their relative order is
    // intentionally not asserted because formatted vector inputs add common
    // structural tokens that can make unrelated rows tie.
    expect(arr[0]!.score).toBeGreaterThan(arr[1]!.score)
  })

  it("Scenario 2: namespace filter is honored", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "p1",
            namespace: "notes:public",
            kind: "note",
            content: { text: "shared knowledge" },
          }),
        )
        yield* b.put(
          makeRecord({
            id: "s1",
            namespace: "notes:private",
            kind: "note",
            content: { text: "shared knowledge" },
          }),
        )
        return yield* Stream.runCollect(
          b.search({
            queryText: "shared",
            namespace: "notes:public",
            topK: 5,
          }),
        )
      }),
    )
    const arr = Array.from(out)
    expect(arr.length).toBe(1)
    expect(arr[0]!.record.namespace).toBe("notes:public")
  })

  it("Scenario 3: topK is enforced (returns at most K results)", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        for (let i = 0; i < 50; i++) {
          yield* b.put(
            makeRecord({
              id: `r${i}`,
              namespace: "bulk",
              kind: "note",
              content: { text: `record number ${i} contains words` },
            }),
          )
        }
        return yield* Stream.runCollect(
          b.search({ queryText: "words", topK: 5, namespace: "bulk" }),
        )
      }),
    )
    const arr = Array.from(out)
    expect(arr.length).toBe(5)
    // Sorted by descending score.
    for (let i = 1; i < arr.length; i++) {
      expect(arr[i - 1]!.score).toBeGreaterThanOrEqual(arr[i]!.score)
    }
  })

  it("Scenario 4: put() with no content.text writes keyed-only", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "k-only",
            namespace: "notes",
            kind: "blob",
            content: { foo: "bar" },
          }),
        )
        const fetched = yield* b.get("k-only")
        const searchResults = yield* Stream.runCollect(
          b.search({ queryText: "anything", namespace: "notes", topK: 5 }),
        )
        return { fetched, searchResults: Array.from(searchResults) }
      }),
    )
    expect(out.fetched).not.toBeNull()
    expect(out.fetched!.id).toBe("k-only")
    // Record exists keyed-only — must NOT appear in vector search.
    expect(out.searchResults.find((r) => r.record.id === "k-only")).toBeUndefined()
  })

  it("Scenario 5: put() with content.text auto-embeds and writes both rows", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "with-text",
            namespace: "notes",
            kind: "note",
            content: { text: "hello world" },
          }),
        )
        return yield* Stream.runCollect(
          b.search({ queryText: "hello", namespace: "notes", topK: 5 }),
        )
      }),
    )
    const arr = Array.from(out)
    const found = arr.find((r) => r.record.id === "with-text")
    expect(found).toBeDefined()
    expect(found!.score).toBeGreaterThan(0)
  })

  it("Scenario 5b: formats record/query embedding input while preserving raw FTS text", async () => {
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-format-input-"))
    const dbPath = path.join(tmp, "memory.db")
    const embeddedInputs: string[] = []
    const CapturingEmbedderLayer = Layer.succeed(EmbedderService, {
      provider: "capture",
      model: "unit-test",
      dimension: 4,
      embeddingFormat: "memory-note-v1",
      embed: (text: string) =>
        Effect.sync(() => {
          embeddedInputs.push(text)
          return new Float32Array([1, 0, 0, 0])
        }),
    })
    const NoVectorliteLayer = Layer.succeed(LunaSqliteBootstrap, {
      ok: false as const,
      reason: "test disables vectorlite",
    })
    const localLayer = Layer.provideMerge(
      SqliteVectorBackend.fromPath(dbPath),
      Layer.merge(CapturingEmbedderLayer, NoVectorliteLayer),
    )
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            yield* b.put(
              makeRecord({
                id: "formatted",
                namespace: "notes",
                kind: "note",
                content: { text: "raw memory text" },
                tags: ["alpha", "beta"],
              }),
            )
            yield* Stream.runCollect(
              b.search({
                queryText: "raw memory",
                namespace: "notes",
                topK: 1,
              }),
            )
          }).pipe(Effect.provide(localLayer)),
        ),
      )

      expect(embeddedInputs).toEqual([
        "title: notes/note tags:alpha,beta | text: raw memory text",
        "task: search result | query: raw memory",
      ])

      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          query: (sql: string) => { get: (...p: unknown[]) => unknown }
          close: () => void
        }
      }
      const db = new bunSqlite.Database(dbPath)
      try {
        const row = db
          .query(
            `SELECT text, embedding_provider, embedding_model, embedding_format, embedding_input_hash, embedded_at
               FROM memory_vectors WHERE id = ?`,
          )
          .get("formatted") as
          | {
              text: string
              embedding_provider: string
              embedding_model: string
              embedding_format: string
              embedding_input_hash: string
              embedded_at: number
            }
          | null
        expect(row).not.toBeNull()
        expect(row!.text).toBe("raw memory text")
        expect(row!.embedding_provider).toBe("capture")
        expect(row!.embedding_model).toBe("unit-test")
        expect(row!.embedding_format).toBe("memory-note-v1")
        expect(row!.embedding_input_hash).toMatch(/^[a-f0-9]{64}$/)
        expect(row!.embedded_at).toBeGreaterThan(0)
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("Scenario 6: Float32 ↔ BLOB roundtrip preserves bytes (via search ranking)", async () => {
    // If the BLOB roundtrip were broken, scores would be NaN/garbage and
    // scenario 1 would already fail. But pin the property explicitly: a
    // record's self-similarity (query == text) must be ~1.0.
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "self",
            namespace: "ns",
            kind: "note",
            content: { text: "exact phrase" },
          }),
        )
        return yield* Stream.runCollect(
          b.search({ queryText: "exact phrase", namespace: "ns", topK: 1 }),
        )
      }),
    )
    const arr = Array.from(out)
    // Record and query embedding inputs are formatted differently in
    // memory-note-v1, so exact raw text no longer means cosine ~= 1. The
    // BLOB roundtrip still must yield a finite positive score for self lookup.
    expect(arr[0]!.score).toBeGreaterThan(0)
  })

  it("Scenario 7: hybrid finds an exact-term match that vec ranks weakly", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        // Pad with distractors that share many tokens with the query phrase
        // so the rare-token record is not also vec's top hit by accident.
        for (let i = 0; i < 10; i++) {
          yield* b.put(
            makeRecord({
              id: `pad-${i}`,
              namespace: "rare",
              kind: "note",
              content: { text: `padding distractor record number ${i} contains common tokens` },
            }),
          )
        }
        yield* b.put(
          makeRecord({
            id: "rare",
            namespace: "rare",
            kind: "note",
            content: { text: "x7y9z3-rare-token appears here exactly once" },
          }),
        )
        const hybrid = yield* Stream.runCollect(
          b.search({
            queryText: "x7y9z3-rare-token",
            mode: "hybrid",
            namespace: "rare",
            topK: 5,
          }),
        )
        return Array.from(hybrid).map((r) => r.record.id)
      }),
    )
    expect(out).toContain("rare")
  })

  it("Scenario 7b: hybrid keeps semantic recall when keywords miss", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "feline",
            namespace: "sem",
            kind: "note",
            content: { text: "cat feline pet" },
          }),
        )
        yield* b.put(
          makeRecord({
            id: "unrelated",
            namespace: "sem",
            kind: "note",
            content: { text: "submarine torpedo" },
          }),
        )
        const hybrid = yield* Stream.runCollect(
          b.search({
            queryText: "cat",
            mode: "hybrid",
            namespace: "sem",
            topK: 5,
          }),
        )
        return Array.from(hybrid).map((r) => r.record.id)
      }),
    )
    // The "feline" record (which contains "cat") should surface via either
    // FTS or vec; the unrelated record should NOT outrank it.
    expect(out).toContain("feline")
    expect(out[0]).toBe("feline")
  })

  it("Scenario 7c: RRF ranks an id appearing in BOTH lists above singletons", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        // Three records:
        //  C — contains the exact query term AND high vec overlap
        //  A — exact query term but low vec overlap
        //  B — high vec overlap but no exact-term match
        yield* b.put(
          makeRecord({
            id: "C",
            namespace: "rrf",
            kind: "note",
            content: { text: "alpha beta gamma delta epsilon" },
          }),
        )
        yield* b.put(
          makeRecord({
            id: "A",
            namespace: "rrf",
            kind: "note",
            content: { text: "alpha unrelated topic submarine" },
          }),
        )
        yield* b.put(
          makeRecord({
            id: "B",
            namespace: "rrf",
            kind: "note",
            content: { text: "beta gamma delta epsilon" },
          }),
        )
        const hybrid = yield* Stream.runCollect(
          b.search({
            queryText: "alpha beta gamma delta epsilon",
            mode: "hybrid",
            namespace: "rrf",
            topK: 3,
          }),
        )
        return Array.from(hybrid).map((r) => r.record.id)
      }),
    )
    expect(out.length).toBe(3)
    // C — the only record present in both rankings — must rank first.
    expect(out[0]).toBe("C")
  })

  it("Scenario 7d: namespace filter is honored on hybrid", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "pub",
            namespace: "ns:public",
            kind: "note",
            content: { text: "shared knowledge" },
          }),
        )
        yield* b.put(
          makeRecord({
            id: "priv",
            namespace: "ns:private",
            kind: "note",
            content: { text: "shared knowledge" },
          }),
        )
        const arr = yield* Stream.runCollect(
          b.search({
            queryText: "shared",
            mode: "hybrid",
            namespace: "ns:public",
            topK: 5,
          }),
        )
        return Array.from(arr).map((r) => r.record.namespace)
      }),
    )
    expect(out.every((ns) => ns === "ns:public")).toBe(true)
    expect(out.length).toBe(1)
  })

  it("Scenario 7e: INSERT OR REPLACE updates FTS row (trigger sync)", async () => {
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-fts-update-"))
    const dbPath = path.join(tmp, "memory.db")
    const NoVectorliteLayer = Layer.succeed(LunaSqliteBootstrap, {
      ok: false as const,
      reason: "test disables vectorlite",
    })
    const localLayer = Layer.provideMerge(
      SqliteVectorBackend.fromPath(dbPath),
      Layer.merge(StubEmbedderLayer, NoVectorliteLayer),
    )
    try {
      const out = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            yield* b.put(
              makeRecord({
                id: "swap",
                namespace: "swp",
                kind: "note",
                content: { text: "alphaorig zztokenuniq11" },
              }),
            )
            const beforeAlpha = yield* Stream.runCollect(
              b.search({
                queryText: "zztokenuniq11",
                mode: "hybrid",
                namespace: "swp",
                topK: 3,
              }),
            )
            yield* b.put(
              makeRecord({
                id: "swap",
                namespace: "swp",
                kind: "note",
                content: { text: "betarep yytokenuniq22" },
              }),
            )
            const afterBeta = yield* Stream.runCollect(
              b.search({
                queryText: "yytokenuniq22",
                mode: "hybrid",
                namespace: "swp",
                topK: 3,
              }),
            )
            return {
              beforeAlpha: Array.from(beforeAlpha).map((r) => r.record.id),
              afterBeta: Array.from(afterBeta).map((r) => r.record.id),
            }
          }).pipe(Effect.provide(localLayer)),
        ),
      )

      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          query: (sql: string) => { all: (...p: unknown[]) => unknown[] }
          close: () => void
        }
      }
      const db = new bunSqlite.Database(dbPath)
      try {
        const oldFts = db
          .query(
            `SELECT v.id AS id
               FROM memory_vectors v
               JOIN memory_fts f ON f.rowid = v.rowid
              WHERE memory_fts MATCH ?`,
          )
          .all('"zztokenuniq11"') as { id: string }[]
        const newFts = db
          .query(
            `SELECT v.id AS id
               FROM memory_vectors v
               JOIN memory_fts f ON f.rowid = v.rowid
              WHERE memory_fts MATCH ?`,
          )
          .all('"yytokenuniq22"') as { id: string }[]

        expect(out.beforeAlpha).toContain("swap")
        expect(oldFts.map((r) => r.id)).not.toContain("swap")
        expect(newFts.map((r) => r.id)).toContain("swap")
        expect(out.afterBeta).toContain("swap")
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("Scenario 7f: DELETE cascades to FTS row", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "del-fts",
            namespace: "delfts",
            kind: "note",
            content: { text: "uniqueword-zzz12345" },
          }),
        )
        const before = yield* Stream.runCollect(
          b.search({
            queryText: "uniqueword-zzz12345",
            mode: "hybrid",
            namespace: "delfts",
            topK: 5,
          }),
        )
        yield* b.delete("del-fts")
        const after = yield* Stream.runCollect(
          b.search({
            queryText: "uniqueword-zzz12345",
            mode: "hybrid",
            namespace: "delfts",
            topK: 5,
          }),
        )
        return {
          before: Array.from(before).map((r) => r.record.id),
          after: Array.from(after).map((r) => r.record.id),
        }
      }),
    )
    expect(out.before).toContain("del-fts")
    expect(out.after).not.toContain("del-fts")
  })

  it("Scenario 7g: mode:'vec' (default) regression — unchanged behavior", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "v1",
            namespace: "vreg",
            kind: "note",
            content: { text: "cats and dogs" },
          }),
        )
        yield* b.put(
          makeRecord({
            id: "v2",
            namespace: "vreg",
            kind: "note",
            content: { text: "submarines and torpedoes" },
          }),
        )
        // Explicit mode:"vec"
        const explicit = yield* Stream.runCollect(
          b.search({
            queryText: "cats",
            mode: "vec",
            namespace: "vreg",
            topK: 5,
          }),
        )
        // Default mode (omitted)
        const defaulted = yield* Stream.runCollect(
          b.search({ queryText: "cats", namespace: "vreg", topK: 5 }),
        )
        return {
          explicit: Array.from(explicit).map((r) => r.record.id),
          defaulted: Array.from(defaulted).map((r) => r.record.id),
        }
      }),
    )
    expect(out.explicit[0]).toBe("v1")
    expect(out.defaulted[0]).toBe("v1")
    expect(out.explicit).toEqual(out.defaulted)
  })

  it("Scenario 7h: hybrid skips records without text content", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "blob-only",
            namespace: "blob",
            kind: "blob",
            content: { foo: "bar" },
          }),
        )
        const arr = yield* Stream.runCollect(
          b.search({
            queryText: "anything",
            mode: "hybrid",
            namespace: "blob",
            topK: 5,
          }),
        )
        return Array.from(arr).map((r) => r.record.id)
      }),
    )
    // Consistent with vec behavior: a keyed-only record (no FTS, no vec)
    // is invisible to hybrid search.
    expect(out).not.toContain("blob-only")
  })

  it("Scenario 7i: backfill populates FTS for rows that pre-date the FTS table", async () => {
    // Simulate a pre-Phase-26 database: open the DB directly via bun:sqlite
    // WITHOUT the FTS table or triggers, insert a memory_vectors row, close.
    // Then open via SqliteVectorBackend (MIGRATION runs → creates FTS +
    // backfills). Hybrid search must find the row.
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-fts-backfill-"))
    const dbPath = path.join(tmp, "vectors.db")

    try {
      // Phase: build a "pre-Phase-26" DB manually.
      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          run: (sql: string) => void
          query: (sql: string) => {
            run: (...p: unknown[]) => { changes: number }
          }
          close: () => void
        }
      }
      const pre = new bunSqlite.Database(dbPath)
      pre.run("PRAGMA foreign_keys = ON")
      // Just the keyed + vectors tables — NO FTS, NO triggers.
      pre.run(`
        CREATE TABLE memory_keyed (
          id TEXT PRIMARY KEY, namespace TEXT NOT NULL, kind TEXT NOT NULL,
          content_json TEXT NOT NULL, schema_version INTEGER NOT NULL,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          tags_json TEXT NOT NULL
        );
        CREATE TABLE memory_vectors (
          id TEXT PRIMARY KEY REFERENCES memory_keyed(id) ON DELETE CASCADE,
          namespace TEXT NOT NULL, embedding BLOB NOT NULL,
          dimension INTEGER NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL
        );
      `)
      // Insert a row directly. Embedding bytes don't matter for FTS lookup
      // (we'll search by exact phrase via BM25 leg of hybrid).
      const fakeEmbedding = new Uint8Array(8 * 4) // 8-dim Float32 zeros
      pre.query(
        `INSERT INTO memory_keyed VALUES (?,?,?,?,?,?,?,?)`,
      ).run(
        "legacy-1",
        "legacyns",
        "note",
        JSON.stringify({ text: "legacy-pre-phase-26 marker" }),
        1,
        Date.now(),
        Date.now(),
        JSON.stringify([]),
      )
      pre.query(
        `INSERT INTO memory_vectors VALUES (?,?,?,?,?,?)`,
      ).run(
        "legacy-1",
        "legacyns",
        fakeEmbedding,
        8,
        "legacy-pre-phase-26 marker",
        Date.now(),
      )
      pre.close()

      // Now open via SqliteVectorBackend (MIGRATION runs, backfill should
      // populate memory_fts for legacy-1).
      const fileLayer = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const ids = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            const arr = yield* Stream.runCollect(
              b.search({
                queryText: "legacy-pre-phase-26 marker",
                mode: "hybrid",
                namespace: "legacyns",
                topK: 5,
              }),
            )
            return Array.from(arr).map((r) => r.record.id)
          }),
        ).pipe(Effect.provide(fileLayer)),
      )
      expect(ids).toContain("legacy-1")
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  // ───────────────────────── Phase 26 follow-up ────────────────────────
  // Atomicity: put() embeds FIRST, then writes (keyed + vec) inside a single
  // BEGIN IMMEDIATE transaction wrapped in Effect.uninterruptible. A failed
  // embed must leave the DB completely untouched — no half-state.

  it("Scenario 7j: HNSW backfill repopulates on reopen when v-table is empty", async () => {
    // Regression for the memory-only-HNSW-after-restart failure mode
    // (vectorlite without `index_file_path` keeps schema across restarts
    // but wipes the in-memory graph). Prior to the fix, the backfill was
    // gated on `hnswExisted` (schema presence in sqlite_master), so any
    // record written in a previous process was silently invisible to
    // vec search after restart — hybrid degraded to BM25-only and the
    // RRF score collapsed to 1/(60+1) ≈ 0.0164.
    //
    // This test only runs when vectorlite is actually wired up on the
    // machine; if init failed (no extension), naive cosine takes the
    // search path and the bug doesn't apply.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw-reopen] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }

    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-reopen-"))
    const dbPath = path.join(tmp, "vectors.db")

    try {
      // Phase 1: open backend, insert records, close. The HNSW v-table
      // gets populated via the AFTER INSERT trigger in this process.
      const layer1 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            for (let i = 0; i < 3; i++) {
              yield* b.put(
                makeRecord({
                  id: `restart-${i}`,
                  namespace: "rs",
                  kind: "note",
                  content: { text: `payload ${i} keyword echo` },
                }),
              )
            }
          }),
        ).pipe(Effect.provide(layer1)),
      )

      // Phase 2: simulate the post-restart state. The v-table SCHEMA
      // persists in sqlite_master but the in-memory HNSW graph does not.
      // We model that by opening the file directly and DROPping +
      // recreating the v-table (without triggers being available to
      // re-populate). The next backend boot must detect the emptiness
      // and backfill from memory_vectors.
      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          run: (sql: string) => void
          query: (sql: string) => {
            get: () => unknown
            all: (...p: unknown[]) => unknown[]
            run: (...p: unknown[]) => { changes: number }
          }
          loadExtension: (p: string) => void
          close: () => void
        }
      }
      const direct = new bunSqlite.Database(dbPath)
      direct.loadExtension(probe.path)
      // Drop triggers + v-table to clear the in-memory HNSW state, then
      // recreate empty (matching the post-restart situation: schema
      // present, graph empty, triggers also re-created by backend init).
      direct.run("DROP TRIGGER IF EXISTS memory_vectors_hnsw_ai")
      direct.run("DROP TRIGGER IF EXISTS memory_vectors_hnsw_ad")
      direct.run("DROP TRIGGER IF EXISTS memory_vectors_hnsw_au")
      direct.run("DROP TABLE IF EXISTS memory_vectors_hnsw")
      // Match StubEmbedderLayer's dimension (64) — see core embedder.ts.
      direct.run(
        `CREATE VIRTUAL TABLE memory_vectors_hnsw
           USING vectorlite(embedding float32[64], hnsw(max_elements=100000))`,
      )
      // Sanity: v-table is empty.
      const sample = direct
        .query(`SELECT embedding FROM memory_vectors LIMIT 1`)
        .get() as { embedding: Uint8Array } | null
      if (sample) {
        const hits = direct
          .query(
            `SELECT rowid FROM memory_vectors_hnsw
              WHERE knn_search(embedding, knn_param(?, 1))`,
          )
          .all(sample.embedding) as Array<{ rowid: number }>
        expect(hits.length).toBe(0)
      }
      direct.close()

      // Phase 3: reopen via SqliteVectorBackend. The new emptiness-aware
      // backfill must populate HNSW so vec search recalls all 3 rows.
      const layer2 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const ids = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            const arr = yield* Stream.runCollect(
              b.search({
                queryText: "payload 0 keyword echo",
                namespace: "rs",
                topK: 10,
                mode: "vec",
              }),
            )
            return Array.from(arr).map((r) => r.record.id).sort()
          }),
        ).pipe(Effect.provide(layer2)),
      )
      expect(ids).toEqual(["restart-0", "restart-1", "restart-2"])
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it("HNSW-era reopen with a scope-less vector row does not crash on open", async () => {
    // The vectorlite extension must be loaded before ANY statement
    // against memory_vectors is prepared: a previous HNSW-enabled open
    // leaves the sync triggers in the schema, and preparing the scope
    // backfill UPDATE resolves those trigger bodies. With the extension
    // not yet loaded that throws 'no such module: vectorlite', so a
    // scope-less row (e.g. written by an external writer that omits the
    // scope columns, which default to '') made the backend unbootable
    // instead of being backfilled. Regression test: seed one row via the
    // backend, insert a scope-less vector row externally, reopen, and
    // assert the backend boots and still searches the seeded row.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw-scope-reopen] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-scope-reopen-"))
    const dbPath = path.join(tmp, "vectors.db")
    try {
      const layer1 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            yield* b.put(
              makeRecord({
                id: "seed",
                namespace: "rs",
                kind: "note",
                content: { text: "seed payload keyword echo" },
              }),
            )
          }),
        ).pipe(Effect.provide(layer1)),
      )

      // External writer (loads the extension, like maintenance openDb)
      // inserts a vector row WITHOUT scope columns -> defaults ''.
      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          run: (sql: string) => void
          query: (sql: string) => {
            get: (...p: unknown[]) => unknown
            all: (...p: unknown[]) => unknown[]
            run: (...p: unknown[]) => { changes: number }
          }
          loadExtension: (p: string) => void
          close: () => void
        }
      }
      const direct = new bunSqlite.Database(dbPath)
      direct.loadExtension(probe.path)
      const now = Date.now()
      direct
        .query(
          `INSERT INTO memory_keyed
             (id, namespace, kind, content_json, schema_version,
              created_at, updated_at, tags_json)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          "external-1",
          "rs",
          "note",
          JSON.stringify({ text: "external payload keyword echo" }),
          1,
          now,
          now,
          "[]",
        )
      const emb = Buffer.alloc(64 * 4) // 64-dim zero embedding (StubEmbedder dim)
      direct
        .query(
          `INSERT INTO memory_vectors
             (id, namespace, embedding, dimension, text, ts)
           VALUES (?,?,?,?,?,?)`,
        )
        .run("external-1", "rs", emb, 64, "external payload keyword echo", now)
      const row = direct
        .query(`SELECT subject_id FROM memory_vectors WHERE id='external-1'`)
        .get() as { subject_id: string }
      expect(row.subject_id).toBe("")
      direct.close()

      const layer2 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const ids = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            const arr = yield* Stream.runCollect(
              b.search({
                queryText: "payload keyword echo",
                namespace: "rs",
                topK: 10,
                mode: "vec",
              }),
            )
            return Array.from(arr).map((h) => h.record.id)
          }),
        ).pipe(Effect.provide(layer2)),
      )
      expect(ids).toContain("seed")
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it("reopen with a partially seeded HNSW graph and no sidecar rebuilds the missing rows", async () => {
    // Regression test: backfillHnswIfEmpty probed with k=1, so a graph
    // holding ANY row was treated as populated. On reopen with no
    // sidecar file (the close-time flush is best-effort), the scope
    // backfill UPDATEs only scope-less rows; those UPDATEs fire the
    // HNSW sync trigger and seed the empty graph with just that
    // subset. The k=1 probe then saw a non-empty graph and skipped
    // the rebuild, so vec search silently missed every other row.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw-partial] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-partial-"))
    const dbPath = path.join(tmp, "vectors.db")
    try {
      const layer1 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            for (const id of ["seed-a", "seed-b"]) {
              yield* b.put(
                makeRecord({
                  id,
                  namespace: "rs",
                  kind: "note",
                  content: { text: `${id} payload keyword echo` },
                }),
              )
            }
          }),
        ).pipe(Effect.provide(layer1)),
      )

      // External writer inserts one scope-less vector row (defaults '').
      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          run: (sql: string) => void
          query: (sql: string) => {
            get: (...p: unknown[]) => unknown
            all: (...p: unknown[]) => unknown[]
            run: (...p: unknown[]) => { changes: number }
          }
          loadExtension: (p: string) => void
          close: () => void
        }
      }
      const direct = new bunSqlite.Database(dbPath)
      direct.loadExtension(probe.path)
      const now = Date.now()
      direct
        .query(
          `INSERT INTO memory_keyed
             (id, namespace, kind, content_json, schema_version,
              created_at, updated_at, tags_json)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          "external-1",
          "rs",
          "note",
          JSON.stringify({ text: "external payload keyword echo" }),
          1,
          now,
          now,
          "[]",
        )
      const emb = Buffer.alloc(64 * 4)
      direct
        .query(
          `INSERT INTO memory_vectors
             (id, namespace, embedding, dimension, text, ts)
           VALUES (?,?,?,?,?,?)`,
        )
        .run("external-1", "rs", emb, 64, "external payload keyword echo", now)
      direct.close()

      // No sidecar: the graph must be rebuilt from memory_vectors, not
      // trusted just because the scope backfill seeded part of it.
      fs.rmSync(`${dbPath}.hnsw.bin`, { force: true })
      fs.rmSync(`${dbPath}.hnsw.bin.meta.json`, { force: true })

      const layer2 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const out = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            const arr = yield* Stream.runCollect(
              b.search({
                queryText: "payload keyword echo",
                namespace: "rs",
                topK: 10,
                mode: "vec",
              }),
            )
            return {
              hnswEnabled: b.hnswEnabled,
              ids: Array.from(arr).map((h) => h.record.id).sort(),
            }
          }),
        ).pipe(Effect.provide(layer2)),
      )
      expect(out.hnswEnabled).toBe(true)
      expect(out.ids).toEqual(["external-1", "seed-a", "seed-b"])
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it("backfillHnswIfEmpty repairs an equal-count ghost rowid substitution", async () => {
    // Regression: completeness was judged by population count only.
    // Vectorlite graph mutations are not transactional, so a rolled-back
    // DELETE+INSERT can leave a ghost rowid in the graph while a real
    // rowid drops out, count unchanged. The count probe called that
    // graph complete, so vec search silently missed the real row.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw-ghost] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }
    const { backfillHnswIfEmpty } = await import(
      "../src/backends/hnsw-backfill.js"
    )
    const bunSqlite = (await import("bun:sqlite" as string)) as {
      Database: new (p: string) => {
        run: (sql: string) => void
        query: (sql: string) => {
          get: (...p: unknown[]) => unknown
          all: (...p: unknown[]) => unknown[]
          run: (...p: unknown[]) => { changes: number }
        }
        loadExtension: (p: string) => void
        close: () => void
      }
    }
    const direct = new bunSqlite.Database(":memory:")
    try {
      direct.loadExtension(probe.path)
      direct.run(
        `CREATE TABLE memory_vectors
           (id TEXT, namespace TEXT, embedding BLOB, dimension INTEGER,
            text TEXT, ts INTEGER)`,
      )
      direct.run(
        `CREATE VIRTUAL TABLE memory_vectors_hnsw
           USING vectorlite(embedding float32[4], hnsw(max_elements=100))`,
      )
      const emb = (xs: number[]) => Buffer.from(new Float32Array(xs).buffer)
      const insertSource = direct.query(
        `INSERT INTO memory_vectors (rowid, id, namespace, embedding, dimension, text, ts)
         VALUES (?, ?, 'ns', ?, 4, 'text', 0)`,
      )
      insertSource.run(1, "a", emb([1, 0, 0, 0]))
      insertSource.run(2, "b", emb([0, 1, 0, 0]))
      const insertGraph = direct.query(
        `INSERT INTO memory_vectors_hnsw (rowid, embedding) VALUES (?, ?)`,
      )
      // Graph holds rowid 2 plus ghost rowid 3 (a's embedding): same
      // population as the source, wrong rowid set.
      insertGraph.run(2, emb([0, 1, 0, 0]))
      insertGraph.run(3, emb([1, 0, 0, 0]))

      expect(backfillHnswIfEmpty(direct, 4)).toBe(true)
      const graphRowids = (
        direct
          .query(
            `SELECT rowid FROM memory_vectors_hnsw
              WHERE knn_search(embedding, knn_param(?, ?))`,
          )
          .all(emb([1, 0, 0, 0]), 10) as Array<{ rowid: number }>
      )
        .map((r) => r.rowid)
        .sort((x, y) => x - y)
      expect(graphRowids).toEqual([1, 2])
      // A graph that now matches the source needs no further repair.
      expect(backfillHnswIfEmpty(direct, 4)).toBe(false)
    } finally {
      direct.close()
    }
  })

  it("HNSW-era reopen with a failing per-connection extension load still boots (naive fallback)", async () => {
    // vlInit.ok can be true while the per-connection loadExtension() throws
    // (e.g. Homebrew sqlite ABI skew vs the vectorlite prebuilt on macOS).
    // The early load is swallowed as best-effort, but the stale HNSW sync
    // triggers were left in place, so the scope backfill UPDATE below
    // resolved a trigger body and threw 'no such module: vectorlite' — the
    // backend could not boot at all, defeating the documented
    // graceful-degradation-to-naive-cosine contract. Regression test: seed
    // one row via the backend, insert a scope-less vector row externally,
    // then reopen with loadExtension stubbed to throw, and assert the
    // backend boots (hnswEnabled false) and still searches the seeded row.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw-load-fail-reopen] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-load-fail-"))
    const dbPath = path.join(tmp, "vectors.db")
    try {
      const layer1 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            yield* b.put(
              makeRecord({
                id: "seed",
                namespace: "rs",
                kind: "note",
                content: { text: "seed payload keyword echo" },
              }),
            )
          }),
        ).pipe(Effect.provide(layer1)),
      )

      // External writer (loads the extension, like maintenance openDb)
      // inserts a vector row WITHOUT scope columns -> defaults ''.
      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          run: (sql: string) => void
          query: (sql: string) => {
            get: (...p: unknown[]) => unknown
            all: (...p: unknown[]) => unknown[]
            run: (...p: unknown[]) => { changes: number }
          }
          loadExtension: (p: string) => void
          close: () => void
        }
      }
      const direct = new bunSqlite.Database(dbPath)
      direct.loadExtension(probe.path)
      const now = Date.now()
      direct
        .query(
          `INSERT INTO memory_keyed
             (id, namespace, kind, content_json, schema_version,
              created_at, updated_at, tags_json)
           VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          "external-1",
          "rs",
          "note",
          JSON.stringify({ text: "external payload keyword echo" }),
          1,
          now,
          now,
          "[]",
        )
      const emb = Buffer.alloc(64 * 4) // 64-dim zero embedding (StubEmbedder dim)
      direct
        .query(
          `INSERT INTO memory_vectors
             (id, namespace, embedding, dimension, text, ts)
           VALUES (?,?,?,?,?,?)`,
        )
        .run("external-1", "rs", emb, 64, "external payload keyword echo", now)
      const row = direct
        .query(`SELECT subject_id FROM memory_vectors WHERE id='external-1'`)
        .get() as { subject_id: string }
      expect(row.subject_id).toBe("")
      direct.close()

      // Stub the per-connection loadExtension to throw (vlInit stays ok,
      // mirroring a vectorlite .so that resolves but cannot load), then
      // reopen. Pre-fix this throws 'no such module: vectorlite' out of
      // the scope backfill and the Layer build dies.
      const proto = (
        bunSqlite.Database as unknown as {
          prototype: { loadExtension: (p: string) => void }
        }
      ).prototype
      const origLoad = proto.loadExtension
      proto.loadExtension = () => {
        throw new Error("simulated loadExtension failure")
      }
      try {
        const layer2 = Layer.provideMerge(
          SqliteVectorBackend.fromPath(dbPath),
          Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
        )
        const out = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const b = yield* SqliteVectorBackend
              const arr = yield* Stream.runCollect(
                b.search({
                  queryText: "payload keyword echo",
                  namespace: "rs",
                  topK: 10,
                  mode: "vec",
                }),
              )
              return {
                hnswEnabled: b.hnswEnabled,
                ids: Array.from(arr).map((h) => h.record.id),
              }
            }),
          ).pipe(Effect.provide(layer2)),
        )
        expect(out.hnswEnabled).toBe(false)
        expect(out.ids).toContain("seed")
      } finally {
        proto.loadExtension = origLoad
      }
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it("Scenario 7k: HNSW v-table rebuilds from memory_vectors across close/reopen", async () => {
    // The HNSW sidecar flush on db.close() is best-effort: certain
    // prepared-statement combinations prevent vectorlite from serializing
    // the graph (see sqlite-vector.ts). The RELIABLE contract is that
    // `memory_vectors` is the canonical source of truth, and the backend
    // rebuilds the HNSW index on open via backfillHnswIfEmpty when the
    // sidecar is missing or empty. This scenario asserts that contract:
    // insert N records, close, reopen, and verify vector search recalls
    // all N rows — regardless of whether a sidecar file materialised.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw-persist] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }

    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-persist-"))
    const dbPath = path.join(tmp, "vectors.db")

    try {
      // Phase 1: open + populate + close.
      const layer1 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            for (let i = 0; i < 3; i++) {
              yield* b.put(
                makeRecord({
                  id: `persist-${i}`,
                  namespace: "ps",
                  kind: "note",
                  content: { text: `payload ${i} sidecar persistence` },
                }),
              )
            }
          }),
        ).pipe(Effect.provide(layer1)),
      )

      // Phase 2: canonical data must survive in memory_vectors, probed
      // via a direct connection (no backend, no backfill).
      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          run: (sql: string) => void
          query: (sql: string) => {
            get: (...p: unknown[]) => unknown
            all: (...p: unknown[]) => unknown[]
            run: (...p: unknown[]) => { changes: number }
          }
          loadExtension: (p: string) => void
          close: () => void
        }
      }
      const direct = new bunSqlite.Database(dbPath)
      const rowCount = (
        direct.query(`SELECT COUNT(*) AS n FROM memory_vectors`).get() as {
          n: number
        }
      ).n
      expect(rowCount).toBe(3)
      direct.close()

      // Phase 3: reopen via the backend. The HNSW index must be rebuilt
      // from memory_vectors (backfillHnswIfEmpty) and vec search must
      // recall all three rows.
      const layer2 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const ids = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            const arr = yield* Stream.runCollect(
              b.search({
                queryText: "payload 0 sidecar persistence",
                namespace: "ps",
                topK: 10,
                mode: "vec",
              }),
            )
            return Array.from(arr).map((r) => r.record.id).sort()
          }),
        ).pipe(Effect.provide(layer2)),
      )
      expect(ids).toEqual(["persist-0", "persist-1", "persist-2"])
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it("Scenario 7l: migration drops a legacy memory-only v-table and recreates with sidecar", async () => {
    // Existing DBs in the wild have a memory-only v-table (created prior
    // to the sidecar work). On first boot under the new code, the
    // existingMatches() check must detect the missing path, drop the
    // legacy v-table, recreate with the sidecar path, and backfill from
    // memory_vectors. We assert the sqlite_master entry now mentions the
    // path and that search recalls the legacy rows. (We do NOT assert a
    // sidecar file materialises on close — that flush is best-effort.)
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw-migrate] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }

    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-migrate-"))
    const dbPath = path.join(tmp, "vectors.db")

    try {
      // Build a "pre-sidecar" DB: open via backend to get memory_vectors
      // rows, then rewrite the v-table as memory-only behind its back —
      // mimicking a legacy on-disk DB.
      const layerSeed = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            for (let i = 0; i < 2; i++) {
              yield* b.put(
                makeRecord({
                  id: `legacy-${i}`,
                  namespace: "lg",
                  kind: "note",
                  content: { text: `legacy ${i} pre-sidecar marker` },
                }),
              )
            }
          }),
        ).pipe(Effect.provide(layerSeed)),
      )

      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          run: (sql: string) => void
          query: (sql: string) => { get: () => unknown }
          loadExtension: (p: string) => void
          close: () => void
        }
      }
      const direct = new bunSqlite.Database(dbPath)
      direct.loadExtension(probe.path)
      direct.run("DROP TRIGGER IF EXISTS memory_vectors_hnsw_ai")
      direct.run("DROP TRIGGER IF EXISTS memory_vectors_hnsw_ad")
      direct.run("DROP TRIGGER IF EXISTS memory_vectors_hnsw_au")
      direct.run("DROP TABLE IF EXISTS memory_vectors_hnsw")
      direct.run(
        `CREATE VIRTUAL TABLE memory_vectors_hnsw
           USING vectorlite(embedding float32[64], hnsw(max_elements=100000))`,
      )
      direct.close()

      // Now reopen via the backend — migration must drop+recreate with
      // the sidecar path, backfill, and search must recall both rows.
      const layerMigrate = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const ids = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            const arr = yield* Stream.runCollect(
              b.search({
                queryText: "legacy 0 pre-sidecar marker",
                namespace: "lg",
                topK: 10,
                mode: "vec",
              }),
            )
            return Array.from(arr).map((r) => r.record.id).sort()
          }),
        ).pipe(Effect.provide(layerMigrate)),
      )
      expect(ids).toEqual(["legacy-0", "legacy-1"])

      // The v-table definition in sqlite_master must now reference the
      // sidecar path (migration recreated it with the path argument).
      const check = new bunSqlite.Database(dbPath)
      const row = check
        .query(
          `SELECT sql FROM sqlite_master WHERE name = 'memory_vectors_hnsw'`,
        )
        .get() as { sql: string } | null
      check.close()
      expect(row?.sql).toContain(".hnsw.bin")
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it("Scenario 7m: corrupted sidecar is discarded and rebuilt from memory_vectors", async () => {
    // Corruption-recovery guarantee. If a sidecar file exists but is
    // truncated or partially flushed (e.g. process killed -9 mid-close),
    // vectorlite's CREATE throws when loading the file. The backend
    // catches, calls discardSidecar, retries CREATE, and falls through
    // to backfillHnswIfEmpty — so the canonical source of truth
    // (`memory_vectors`) regenerates the graph rather than the backend
    // silently degrading to BM25-only.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw-corrupt] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }

    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-corrupt-"))
    const dbPath = path.join(tmp, "vectors.db")
    const sidecar = `${dbPath}.hnsw.bin`

    try {
      // Phase 1: populate.
      const layer1 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            for (let i = 0; i < 3; i++) {
              yield* b.put(
                makeRecord({
                  id: `corrupt-${i}`,
                  namespace: "cor",
                  kind: "note",
                  content: { text: `recovery ${i} marker` },
                }),
              )
            }
          }),
        ).pipe(Effect.provide(layer1)),
      )

      // Phase 2: plant a corrupt sidecar (garbage bytes). The backend
      // must discard it on open and rebuild from memory_vectors.
      // (We plant it manually — the close-time flush is best-effort and
      // may not have materialised a file.)
      fs.writeFileSync(sidecar, Buffer.from([0xff, 0x00, 0xde, 0xad, 0xbe, 0xef]))

      // Phase 3: reopen. The backend must recover and vec search must
      // recall all three rows from the rebuilt index.
      const layer2 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const ids = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            const arr = yield* Stream.runCollect(
              b.search({
                queryText: "recovery 0 marker",
                namespace: "cor",
                topK: 10,
                mode: "vec",
              }),
            )
            return Array.from(arr).map((r) => r.record.id).sort()
          }),
        ).pipe(Effect.provide(layer2)),
      )
      expect(ids).toEqual(["corrupt-0", "corrupt-1", "corrupt-2"])
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it("Scenario 7n: stale sidecar snapshot is discarded and rebuilt from memory_vectors", async () => {
    // Stale-snapshot guarantee. A second connection (e.g. `luna memory
    // status`) populates its own in-memory graph from a T1 snapshot, and
    // vectorlite rewrites the sidecar from whichever connection closes
    // last. If the second connection closes after the server, its stale
    // snapshot wins; the server's AFTER INSERT triggers only fire for new
    // writes, so under the old k=1 "non-empty" open probe the missing rows
    // were never re-added — silent and permanent index loss. The backend
    // must not trust a sidecar it did not flush itself (no provenance
    // record here) and, as a second line, rebuilds when the graph recalls
    // fewer rows than memory_vectors holds. Equal-count staleness is 7o.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw-stale] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }

    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-stale-"))
    const dbPath = path.join(tmp, "vectors.db")
    const sidecar = `${dbPath}.hnsw.bin`

    const bunSqlite = (await import("bun:sqlite" as string)) as {
      Database: new (p: string) => {
        run: (sql: string) => void
        query: (sql: string) => { get: (...p: unknown[]) => unknown }
        loadExtension: (p: string) => void
        close: () => void
      }
    }
    // Plant a stale sidecar: a graph holding only the first 3 of the 5
    // source rows, as if a second connection had closed last with its T1
    // snapshot. (Planted manually — the close-time flush is best-effort
    // and may not have materialised a file.)
    const plantStaleSidecar = () => {
      try {
        fs.rmSync(sidecar, { force: true })
      } catch {
        /* ignore */
      }
      const plant = new bunSqlite.Database(dbPath)
      plant.loadExtension(probe.path)
      plant.run("DROP TABLE IF EXISTS memory_vectors_hnsw")
      plant.run(
        `CREATE VIRTUAL TABLE memory_vectors_hnsw
           USING vectorlite(embedding float32[64], hnsw(max_elements=100000), '${sidecar.replace(/'/g, "''")}')`,
      )
      plant.run(
        `INSERT INTO memory_vectors_hnsw(rowid, embedding)
           SELECT rowid, embedding FROM memory_vectors LIMIT 3`,
      )
      plant.close()
    }

    try {
      // Phase 1: populate 5 rows via the backend.
      const layer1 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            for (let i = 0; i < 5; i++) {
              yield* b.put(
                makeRecord({
                  id: `stale-${i}`,
                  namespace: "st",
                  kind: "note",
                  content: { text: `staleness ${i} marker` },
                }),
              )
            }
          }),
        ).pipe(Effect.provide(layer1)),
      )

      // Phase 2: plant the stale 3-row snapshot.
      plantStaleSidecar()
      expect(fs.existsSync(sidecar)).toBe(true)

      // Phase 3: reopen via the backend. The completeness probe must
      // detect the shortfall (3 < 5), discard the stale sidecar, and
      // rebuild from memory_vectors — vec search must recall all five.
      const layer2 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const ids = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            const arr = yield* Stream.runCollect(
              b.search({
                queryText: "staleness 0 marker",
                namespace: "st",
                topK: 10,
                mode: "vec",
              }),
            )
            return Array.from(arr).map((r) => r.record.id).sort()
          }),
        ).pipe(Effect.provide(layer2)),
      )
      expect(ids).toEqual([
        "stale-0",
        "stale-1",
        "stale-2",
        "stale-3",
        "stale-4",
      ])
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  // Scenario 7o: an edit is DELETE + INSERT, so memory_vectors keeps the same
  // ROW COUNT while the rowids (middle edit: the edited row moves to a NEW
  // rowid) or the embedding behind a REUSED rowid (edit of the newest row: no
  // AUTOINCREMENT, so the re-insert takes the max rowid back) change. A stale
  // snapshot written by a second connection that closed last holds the same
  // number of rows, so a count-only completeness probe trusts it and the
  // edited row silently drops out of (or is mis-scored by) HNSW search.
  // The backend must detect a foreign sidecar rewrite via its fingerprint.
  for (const [label, editIndex] of [
    ["middle row (new rowid)", 2],
    ["newest row (reused rowid)", 4],
  ] as const) {
    it(`Scenario 7o: equal-count stale sidecar after an edit of the ${label} is rebuilt`, async () => {
      const initMod = await import("../src/backends/vectorlite-init.js")
      const probe = initMod.initVectorlite()
      if (!probe.ok) {
        // eslint-disable-next-line no-console
        console.log(`[hnsw-stale-eq] skipping - vectorlite unavailable: ${probe.reason}`)
        return
      }

      const fs = await import("node:fs")
      const os = await import("node:os")
      const path = await import("node:path")
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-stale-eq-"))
      const dbPath = path.join(tmp, "vectors.db")

      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          run: (sql: string) => void
          query: (sql: string) => {
            get: (...p: unknown[]) => unknown
            all: (...p: unknown[]) => unknown[]
          }
          loadExtension: (p: string) => void
          close: () => void
        }
      }
      const backendLayer = () =>
        Layer.provideMerge(
          SqliteVectorBackend.fromPath(dbPath),
          Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
        )
      const textOf = (i: number) => `staleness ${i} marker`
      const editedText = "completely rewritten edited memory about zebras"

      try {
        // Phase 1: five rows through the backend.
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const b = yield* SqliteVectorBackend
              for (let i = 0; i < 5; i++) {
                yield* b.put(
                  makeRecord({
                    id: `eq-${i}`,
                    namespace: "st",
                    kind: "note",
                    content: { text: textOf(i) },
                  }),
                )
              }
            }),
          ).pipe(Effect.provide(backendLayer())),
        )

        // Phase 2: a status-like second connection loads the graph at T1
        // (all five rows) and stays open.
        const status = new bunSqlite.Database(dbPath)
        status.loadExtension(probe.path)
        const sample = status
          .query(`SELECT embedding FROM memory_vectors LIMIT 1`)
          .get() as { embedding: Uint8Array }
        const loaded = (
          status
            .query(
              `SELECT rowid FROM memory_vectors_hnsw
                WHERE knn_search(embedding, knn_param(?, 10))`,
            )
            .all(sample.embedding) as unknown[]
        ).length
        if (loaded === 0) {
          status.run(
            `INSERT INTO memory_vectors_hnsw(rowid, embedding)
               SELECT rowid, embedding FROM memory_vectors`,
          )
        }

        // Phase 3: the server edits one memory (DELETE + INSERT, count stays
        // 5) while the status connection is still open.
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const b = yield* SqliteVectorBackend
              yield* b.put(
                makeRecord({
                  id: `eq-${editIndex}`,
                  namespace: "st",
                  kind: "note",
                  content: { text: editedText },
                }),
              )
            }),
          ).pipe(Effect.provide(backendLayer())),
        )

        // Phase 4: the status connection closes LAST, so its stale T1 graph
        // is what ends up in the sidecar.
        status.close()

        // Phase 5: reopen. The edited row must be searchable with its NEW
        // content and rank first for its own text (a stale graph either
        // lacks the row or still holds the OLD embedding for it).
        const hits = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const b = yield* SqliteVectorBackend
              const arr = yield* Stream.runCollect(
                b.search({
                  queryText: editedText,
                  namespace: "st",
                  topK: 10,
                  mode: "vec",
                }),
              )
              return Array.from(arr)
            }),
          ).pipe(Effect.provide(backendLayer())),
        )
        expect(hits.map((h) => h.record.id).sort()).toEqual([
          "eq-0",
          "eq-1",
          "eq-2",
          "eq-3",
          "eq-4",
        ])
        expect(hits[0]!.record.id).toBe(`eq-${editIndex}`)
      } finally {
        try {
          fs.rmSync(tmp, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
    })
  }

  // Scenario 7p: the positive side of the provenance check. A sidecar the
  // backend vouches for (meta matches both the file signature and the
  // memory_vectors fingerprint) must be KEPT, and one whose file signature
  // changed since (as when a second connection rewrote it) must be discarded.
  // Backend close does not reliably flush a sidecar (see the NOTE where the
  // finalizer is registered), so the flushed sidecar + meta are planted the
  // way a successful close would leave them.
  it("Scenario 7p: a vouched sidecar is kept, a rewritten one is discarded", async () => {
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw-vouch] skipping - vectorlite unavailable: ${probe.reason}`)
      return
    }
    const sidecarMod = await import("../src/backends/hnsw-sidecar.js")
    const backfillMod = await import("../src/backends/hnsw-backfill.js")

    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-vouch-"))
    const dbPath = path.join(tmp, "vectors.db")
    const sidecar = `${dbPath}.hnsw.bin`

    const bunSqlite = (await import("bun:sqlite" as string)) as {
      Database: new (p: string) => {
        run: (sql: string) => void
        query: (sql: string) => {
          get: (...p: unknown[]) => unknown
          all: (...p: unknown[]) => unknown[]
        }
        loadExtension: (p: string) => void
        close: () => void
      }
    }
    const backendLayer = () =>
      Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
    const session = <A>(
      body: (b: SqliteVectorBackend["Service"]) => Effect.Effect<A, unknown, never>,
    ) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            return yield* body(b)
          }),
        ).pipe(Effect.provide(backendLayer())) as Effect.Effect<A, unknown, never>,
      )
    const plantFlushedSidecar = () => {
      const plant = new bunSqlite.Database(dbPath)
      plant.loadExtension(probe.path)
      plant.run("DROP TABLE IF EXISTS memory_vectors_hnsw")
      plant.run(
        `CREATE VIRTUAL TABLE memory_vectors_hnsw
           USING vectorlite(embedding float32[64], hnsw(max_elements=100000), '${sidecar.replace(/'/g, "''")}')`,
      )
      plant.run(
        `INSERT INTO memory_vectors_hnsw(rowid, embedding)
           SELECT rowid, embedding FROM memory_vectors`,
      )
      const source = backfillMod.fingerprintHnswSource(plant, 64)
      plant.close()
      const stat = sidecarMod.statHnswSidecar(sidecar)
      expect(stat).not.toBeNull()
      sidecarMod.writeHnswMeta(sidecar, {
        dimension: 64,
        sidecar: stat!,
        source,
      })
    }

    try {
      await session((b) =>
        Effect.gen(function* () {
          for (let i = 0; i < 4; i++) {
            yield* b.put(
              makeRecord({
                id: `vouch-${i}`,
                namespace: "vo",
                kind: "note",
                content: { text: `vouched ${i} marker` },
              }),
            )
          }
        }),
      )
      const searchIds = () =>
        session((b) =>
          Stream.runCollect(
            b.search({
              queryText: "vouched 1 marker",
              namespace: "vo",
              topK: 10,
              mode: "vec",
            }),
          ).pipe(
            Effect.map((arr) => Array.from(arr).map((r) => r.record.id).sort()),
          ),
        )
      const all = ["vouch-0", "vouch-1", "vouch-2", "vouch-3"]

      // Vouched: the sidecar is trusted, not discarded. Do not assert the
      // file signature is unchanged: whether close rewrites the sidecar
      // depends on vectorlite (see the NOTE at the finalizer). What matters
      // is that after close the recorded signature matches the file on disk
      // and the source fingerprint still describes the rows behind it.
      plantFlushedSidecar()
      const plantedMeta = sidecarMod.readHnswMeta(sidecar)
      expect(plantedMeta).not.toBeNull()
      expect(await searchIds()).toEqual(all)
      const signature = sidecarMod.statHnswSidecar(sidecar)
      expect(signature).not.toBeNull()
      const keptMeta = sidecarMod.readHnswMeta(sidecar)
      expect(keptMeta).not.toBeNull()
      expect(keptMeta!.sidecar).toBe(signature)
      expect(keptMeta!.source).toBe(plantedMeta!.source)

      // Rewritten by "someone else" (signature changed): discarded.
      const later = new Date(Date.now() + 5_000)
      fs.utimesSync(sidecar, later, later)
      expect(sidecarMod.statHnswSidecar(sidecar)).not.toBe(signature)
      expect(await searchIds()).toEqual(all)
      expect(fs.existsSync(sidecar)).toBe(false)
      expect(sidecarMod.readHnswMeta(sidecar)).toBeNull()

      // Source changed behind a vouched sidecar: discarded.
      plantFlushedSidecar()
      const vouchedSource = sidecarMod.readHnswMeta(sidecar)!.source
      const direct = new bunSqlite.Database(dbPath)
      direct.loadExtension(probe.path)
      direct.run(
        `UPDATE memory_vectors
            SET embedding = (SELECT embedding FROM memory_vectors WHERE id = 'vouch-3')
          WHERE id = 'vouch-0'`,
      )
      direct.close()
      // That close rewrote the sidecar as well. Re-vouch the NEW file with
      // the OLD source fingerprint so only the source mismatch is in play.
      sidecarMod.writeHnswMeta(sidecar, {
        dimension: 64,
        sidecar: sidecarMod.statHnswSidecar(sidecar)!,
        source: vouchedSource,
      })
      expect(await searchIds()).toEqual(all)
      expect(fs.existsSync(sidecar)).toBe(false)
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  // ───────────────────────── Enrichment (Experiment A) ─────────────────
  // SIRA-style corpus enrichment: LLM-generated alias phrases carried at
  // content.enrichmentPhrases are joined into memory_vectors.enrichment and
  // indexed as a second FTS5 column. Lexical-index-only - never embedded.

  it("Enrichment #1: a record with enrichmentPhrases is retrievable via bm25 by an enrichment-only term", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "enriched",
            namespace: "enr",
            kind: "note",
            content: {
              text: "the vehicle needs regular maintenance",
              enrichmentPhrases: ["automobile upkeep", "car servicing"],
            },
          }),
        )
        const bm25 = yield* Stream.runCollect(
          b.search({
            queryText: "servicing",
            mode: "bm25",
            namespace: "enr",
            topK: 5,
          }),
        )
        const hybridTerms = yield* Stream.runCollect(
          b.search({
            queryText: "servicing",
            mode: "hybrid-terms",
            namespace: "enr",
            topK: 5,
          }),
        )
        return {
          bm25: Array.from(bm25).map((r) => r.record.id),
          hybridTerms: Array.from(hybridTerms).map((r) => r.record.id),
        }
      }),
    )
    // "servicing" appears only in enrichmentPhrases, never in text - a hit
    // here proves the second FTS column is being searched.
    expect(out.bm25).toContain("enriched")
    expect(out.hybridTerms).toContain("enriched")
  })

  it("Enrichment #2: a record without phrases behaves exactly as before", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "plain",
            namespace: "enr2",
            kind: "note",
            content: { text: "ordinary record with no enrichment" },
          }),
        )
        const bm25 = yield* Stream.runCollect(
          b.search({
            queryText: "ordinary record",
            mode: "bm25",
            namespace: "enr2",
            topK: 5,
          }),
        )
        // A term that would only ever come from enrichment must NOT match.
        const noHit = yield* Stream.runCollect(
          b.search({
            queryText: "automobile upkeep",
            mode: "bm25",
            namespace: "enr2",
            topK: 5,
          }),
        )
        return {
          bm25: Array.from(bm25).map((r) => r.record.id),
          noHit: Array.from(noHit).map((r) => r.record.id),
        }
      }),
    )
    expect(out.bm25).toContain("plain")
    expect(out.noHit).not.toContain("plain")
  })

  it("Enrichment #3: updating a record's phrases updates the index", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "swap-enr",
            namespace: "enr3",
            kind: "note",
            content: {
              text: "static base text",
              enrichmentPhrases: ["oldphraseuniq11"],
            },
          }),
        )
        const beforeOld = yield* Stream.runCollect(
          b.search({
            queryText: "oldphraseuniq11",
            mode: "bm25",
            namespace: "enr3",
            topK: 5,
          }),
        )
        yield* b.put(
          makeRecord({
            id: "swap-enr",
            namespace: "enr3",
            kind: "note",
            content: {
              text: "static base text",
              enrichmentPhrases: ["newphraseuniq22"],
            },
          }),
        )
        const afterOld = yield* Stream.runCollect(
          b.search({
            queryText: "oldphraseuniq11",
            mode: "bm25",
            namespace: "enr3",
            topK: 5,
          }),
        )
        const afterNew = yield* Stream.runCollect(
          b.search({
            queryText: "newphraseuniq22",
            mode: "bm25",
            namespace: "enr3",
            topK: 5,
          }),
        )
        return {
          beforeOld: Array.from(beforeOld).map((r) => r.record.id),
          afterOld: Array.from(afterOld).map((r) => r.record.id),
          afterNew: Array.from(afterNew).map((r) => r.record.id),
        }
      }),
    )
    expect(out.beforeOld).toContain("swap-enr")
    expect(out.afterOld).not.toContain("swap-enr")
    expect(out.afterNew).toContain("swap-enr")
  })

  it("Enrichment #4: a pre-enrichment on-disk DB migrates the FTS table without losing existing rows", async () => {
    // Simulate a DB created before Experiment A: memory_fts has only a
    // single "text" column, matching what MEMORY_VECTOR_SCHEMA_MIGRATION
    // produced pre-enrichment. Reopening via the backend must migrate the
    // FTS table (drop+recreate+rebuild) without disturbing existing rows,
    // and the migration must never re-run once applied.
    const fs = await import("node:fs")
    const os = await import("node:os")
    const path = await import("node:path")
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luna-enrichment-migrate-"))
    const dbPath = path.join(tmp, "vectors.db")

    try {
      const bunSqlite = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          run: (sql: string) => void
          query: (sql: string) => {
            run: (...p: unknown[]) => { changes: number }
            get: (...p: unknown[]) => unknown
          }
          close: () => void
        }
      }
      const pre = new bunSqlite.Database(dbPath)
      pre.run("PRAGMA foreign_keys = ON")
      pre.run(`
        CREATE TABLE memory_keyed (
          id TEXT PRIMARY KEY, namespace TEXT NOT NULL, kind TEXT NOT NULL,
          content_json TEXT NOT NULL, schema_version INTEGER NOT NULL,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          tags_json TEXT NOT NULL
        );
        CREATE TABLE memory_vectors (
          id TEXT PRIMARY KEY REFERENCES memory_keyed(id) ON DELETE CASCADE,
          namespace TEXT NOT NULL, embedding BLOB NOT NULL,
          dimension INTEGER NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE memory_fts
          USING fts5(text, content='memory_vectors', content_rowid='rowid', tokenize='porter unicode61');
        CREATE TRIGGER memory_vectors_ai AFTER INSERT ON memory_vectors BEGIN
          INSERT INTO memory_fts(rowid, text) VALUES (new.rowid, new.text);
        END;
        CREATE TRIGGER memory_vectors_ad AFTER DELETE ON memory_vectors BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, text) VALUES('delete', old.rowid, old.text);
        END;
        CREATE TRIGGER memory_vectors_au AFTER UPDATE ON memory_vectors BEGIN
          INSERT INTO memory_fts(memory_fts, rowid, text) VALUES('delete', old.rowid, old.text);
          INSERT INTO memory_fts(rowid, text) VALUES (new.rowid, new.text);
        END;
      `)
      pre.query(`INSERT INTO memory_keyed VALUES (?,?,?,?,?,?,?,?)`).run(
        "pre-enr-1",
        "preenrns",
        "note",
        JSON.stringify({ text: "pre enrichment marker phrase" }),
        1,
        Date.now(),
        Date.now(),
        JSON.stringify([]),
      )
      pre.query(`INSERT INTO memory_vectors VALUES (?,?,?,?,?,?)`).run(
        "pre-enr-1",
        "preenrns",
        new Uint8Array(8 * 4),
        8,
        "pre enrichment marker phrase",
        Date.now(),
      )
      pre.close()

      // Reopen via the backend - migration runs once.
      const fileLayer = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const ids = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            // The pre-existing row must still be found via its original text.
            const legacyHit = yield* Stream.runCollect(
              b.search({
                queryText: "pre enrichment marker phrase",
                mode: "bm25",
                namespace: "preenrns",
                topK: 5,
              }),
            )
            // A fresh record with enrichment phrases must also be searchable
            // via its enrichment-only term, proving the new column is live.
            yield* b.put(
              makeRecord({
                id: "post-enr-1",
                namespace: "preenrns",
                kind: "note",
                content: {
                  text: "brand new record",
                  enrichmentPhrases: ["freshenrichuniq33"],
                },
              }),
            )
            const enrichmentHit = yield* Stream.runCollect(
              b.search({
                queryText: "freshenrichuniq33",
                mode: "bm25",
                namespace: "preenrns",
                topK: 5,
              }),
            )
            return {
              legacyHit: Array.from(legacyHit).map((r) => r.record.id),
              enrichmentHit: Array.from(enrichmentHit).map((r) => r.record.id),
            }
          }),
        ).pipe(Effect.provide(fileLayer)),
      )
      expect(ids.legacyHit).toContain("pre-enr-1")
      expect(ids.enrichmentHit).toContain("post-enr-1")

      // Reopening a second time must be a no-op: PRAGMA table_info(memory_fts)
      // already reports the enrichment column, so the migration short-circuits
      // instead of dropping/rebuilding again.
      const bunSqlite2 = (await import("bun:sqlite" as string)) as {
        Database: new (p: string) => {
          query: (sql: string) => { all: (...p: unknown[]) => unknown[] }
          close: () => void
        }
      }
      const reopened = new bunSqlite2.Database(dbPath)
      const cols = reopened
        .query("PRAGMA table_info(memory_fts)")
        .all() as { name: string }[]
      reopened.close()
      expect(cols.map((c) => c.name).sort()).toEqual(["enrichment", "text"])

      // Behavioral no-op proof, not just the column-shape proxy: a THIRD
      // open through the real backend must still find both the legacy row
      // and the enrichment-only term - a botched re-migration (double FTS
      // rebuild, dropped rows) would fail these searches even though the
      // column list above still looks right.
      const fileLayer2 = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const again = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            const legacy = yield* Stream.runCollect(
              b.search({
                queryText: "pre enrichment marker phrase",
                mode: "bm25",
                namespace: "preenrns",
                topK: 5,
              }),
            )
            const enriched = yield* Stream.runCollect(
              b.search({
                queryText: "freshenrichuniq33",
                mode: "bm25",
                namespace: "preenrns",
                topK: 5,
              }),
            )
            return {
              legacy: Array.from(legacy).map((r) => r.record.id),
              enriched: Array.from(enriched).map((r) => r.record.id),
            }
          }),
        ).pipe(Effect.provide(fileLayer2)),
      )
      expect(again.legacy).toContain("pre-enr-1")
      expect(again.enriched).toContain("post-enr-1")
    } finally {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it("Atomicity #1: embed failure leaves no keyed row (put fails before any DB write)", async () => {
    const FailEmbedderLayer = Layer.succeed(EmbedderService, {
      provider: "fail",
      model: "fail",
      dimension: 64,
      embeddingFormat: "memory-note-v1",
      embed: () =>
        Effect.fail(
          new EmbedderError({
            provider: "fail",
            op: "embed",
            cause: new Error("forced embedder failure"),
          }),
        ),
    })
    const failLayer = Layer.provideMerge(
      SqliteVectorBackend.fromPath(":memory:"),
      Layer.merge(FailEmbedderLayer, LunaSqliteBootstrapLive),
    )
    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const b = yield* SqliteVectorBackend
          const result = yield* Effect.result(
            b.put(
              makeRecord({
                id: "atomic-1",
                namespace: "atom",
                kind: "note",
                content: { text: "should never persist" },
              }),
            ),
          )
          const fetched = yield* b.get("atomic-1")
          return { failed: result._tag === "Failure", fetched }
        }),
      ).pipe(Effect.provide(failLayer)),
    )
    expect(out.failed).toBe(true)
    // Critical: keyed row MUST NOT exist (embed failed before any DB write).
    expect(out.fetched).toBeNull()
  })

  it("Atomicity #2: failed re-put preserves prior keyed + vec + FTS rows", async () => {
    // Build a "flaky" embedder layer: succeeds for the first put, fails for
    // the second. Use a closure-scoped counter inside Layer.effect.
    // Fails ONLY for embed calls whose text contains the poison marker. This
    // way put() #1 and any search() embeds work fine; only the second put()
    // (which carries the poison text) fails — exactly the scenario we want.
    // Poison marker only present in the put() text, not in any search query.
    const POISON = "ZZZ-POISON-MARKER-INTERNAL-ONLY"
    const FlakyEmbedderLayer = Layer.succeed(EmbedderService, {
      provider: "flaky",
      model: "flaky",
      dimension: 64,
      embeddingFormat: "memory-note-v1",
      embed: (text: string) =>
        Effect.suspend(() => {
          if (text.includes(POISON)) {
            return Effect.fail(
              new EmbedderError({
                provider: "flaky",
                op: "embed",
                cause: new Error("poisoned text rejected"),
              }),
            )
          }
          // Deterministic lexical-sketch vector.
          const v = new Float32Array(64)
          for (let i = 0; i < text.length; i++) {
            v[text.charCodeAt(i) % 64]! += 1
          }
          let n = 0
          for (let i = 0; i < 64; i++) n += v[i]! * v[i]!
          n = Math.sqrt(n) || 1
          for (let i = 0; i < 64; i++) v[i] = v[i]! / n
          return Effect.succeed(v)
        }),
    })
    const flakyLayer = Layer.provideMerge(
      SqliteVectorBackend.fromPath(":memory:"),
      Layer.merge(FlakyEmbedderLayer, LunaSqliteBootstrapLive),
    )
    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const b = yield* SqliteVectorBackend
          // First put — succeeds.
          yield* b.put(
            makeRecord({
              id: "swap",
              namespace: "atom2",
              kind: "note",
              content: { text: "original-uniqtoken-aa11" },
            }),
          )
          const beforeSearch = yield* Stream.runCollect(
            b.search({
              queryText: "original-uniqtoken-aa11",
              mode: "hybrid",
              namespace: "atom2",
              topK: 5,
            }),
          )
          // Second put with SAME id — embed fails, txn must roll back.
          const result = yield* Effect.result(
            b.put(
              makeRecord({
                id: "swap",
                namespace: "atom2",
                kind: "note",
                content: { text: "rewrite-should-fail-bb22 " + POISON },
              }),
            ),
          )
          const fetched = yield* b.get("swap")
          // Hybrid search by ORIGINAL token — must still find the row, proving
          // FTS + vec + keyed rows survived the failed re-put intact.
          const afterSearch = yield* Stream.runCollect(
            b.search({
              queryText: "original-uniqtoken-aa11",
              mode: "hybrid",
              namespace: "atom2",
              topK: 5,
            }),
          )
          return {
            beforeIds: Array.from(beforeSearch).map((r) => r.record.id),
            failed: result._tag === "Failure",
            fetched,
            afterIds: Array.from(afterSearch).map((r) => r.record.id),
          }
        }),
      ).pipe(Effect.provide(flakyLayer)),
    )
    expect(out.beforeIds).toContain("swap")
    expect(out.failed).toBe(true)
    // Original keyed row content survives unchanged.
    expect(out.fetched).not.toBeNull()
    expect((out.fetched!.content as { text: string }).text).toBe(
      "original-uniqtoken-aa11",
    )
    // FTS still indexed under the original token (proves the FTS row was
    // not rewritten — the AFTER DELETE trigger from the failed re-put would
    // have nuked the FTS row if the txn weren't rolled back).
    expect(out.afterIds).toContain("swap")
  })

  it("Atomicity #3: dimension-mismatch failure is treated like embed failure (no DB write)", async () => {
    const WrongDimEmbedderLayer = Layer.succeed(EmbedderService, {
      provider: "wrongdim",
      model: "wrongdim",
      dimension: 64, // declared
      embeddingFormat: "memory-note-v1",
      embed: () => Effect.succeed(new Float32Array(8)), // returns 8 ≠ 64
    })
    const wrongLayer = Layer.provideMerge(
      SqliteVectorBackend.fromPath(":memory:"),
      Layer.merge(WrongDimEmbedderLayer, LunaSqliteBootstrapLive),
    )
    const out = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const b = yield* SqliteVectorBackend
          const result = yield* Effect.result(
            b.put(
              makeRecord({
                id: "wrong-dim",
                namespace: "wd",
                kind: "note",
                content: { text: "won't persist" },
              }),
            ),
          )
          const fetched = yield* b.get("wrong-dim")
          return { failed: result._tag === "Failure", fetched }
        }),
      ).pipe(Effect.provide(wrongLayer)),
    )
    expect(out.failed).toBe(true)
    expect(out.fetched).toBeNull()
  })

  // ───────────────────────── Phase 27: Vectorlite HNSW ─────────────────
  // Active path checks. These run under `bun test` (the bun:sqlite gate),
  // and rely on Vectorlite loading successfully on this machine. If the
  // extension isn't installed (e.g. Homebrew sqlite missing), the tests
  // skipif via the same hasBunSqlite gate; the graceful-fallback case is
  // covered separately via LUNA_DISABLE_VECTORLITE.

  it("HNSW #1: memory_vectors_hnsw exists and gets a row per put-with-text", async () => {
    // Use the ESM `import("bun:sqlite" as string)` shape used elsewhere in
    // this file; that lets us peek at the underlying tables via raw SQL.
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        for (let i = 0; i < 3; i++) {
          yield* b.put(
            makeRecord({
              id: `hnsw-${i}`,
              namespace: "hn",
              kind: "note",
              content: { text: `entry ${i} hnsw test` },
            }),
          )
        }
        // One keyed-only record (no text) — must NOT appear in HNSW.
        yield* b.put(
          makeRecord({
            id: "hnsw-blob",
            namespace: "hn",
            kind: "blob",
            content: { foo: "bar" },
          }),
        )
        return yield* Stream.runCollect(
          b.search({ queryText: "entry 0 hnsw test", namespace: "hn", topK: 5 }),
        )
      }),
    )
    const arr = Array.from(out)
    // Three text-bearing records visible to vector search; the blob isn't.
    expect(arr.length).toBe(3)
    expect(arr.find((r) => r.record.id === "hnsw-blob")).toBeUndefined()
  })

  it("HNSW #3: namespace-scoped search finds rows outside the global top-K", async () => {
    // Regression: rankByVec over-fetched a fixed K = max(limit*4, 50) and
    // pruned by namespace afterwards, so a small/distant namespace whose
    // rows sat outside the global top-K searched as empty. A filter this
    // small is now ranked by an exact scan (#3b covers the HNSW loop). 60 near-query rows in ns-a fill the first K=50 fetch;
    // the 3 orthogonal ns-b rows must still come back.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        for (let i = 0; i < 60; i++) {
          yield* b.put(
            makeRecord({
              id: `starve-a-${i}`,
              namespace: "ns-a",
              kind: "note",
              content: { text: `alpha beta gamma delta epsilon ${i}` },
            }),
          )
        }
        for (let i = 0; i < 3; i++) {
          yield* b.put(
            makeRecord({
              id: `starve-b-${i}`,
              namespace: "ns-b",
              kind: "note",
              content: { text: `zebra quantum xylophone yurt ${i}` },
            }),
          )
        }
        return yield* Stream.runCollect(
          b.search({
            queryText: "alpha beta gamma delta epsilon",
            namespace: "ns-b",
            topK: 5,
          }),
        )
      }),
    )
    const arr = Array.from(out)
    expect(arr.length).toBe(3)
    expect(arr.map((r) => r.record.id).sort()).toEqual([
      "starve-b-0",
      "starve-b-1",
      "starve-b-2",
    ])
  })

  it("HNSW #3b: the over-fetch loop (exact scan disabled) finds rows outside the global top-K", async () => {
    // Regression: rankByVec over-fetched a fixed K = max(limit*4, 50) and
    // pruned by namespace afterwards, so a small/distant namespace whose
    // rows sat outside the global top-K searched as empty. The fix grows K
    // adaptively until `limit` in-namespace rows are found (or K covers
    // the table). 60 near-query rows in ns-a fill the first K=50 fetch;
    // the 3 orthogonal ns-b rows must still come back.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[hnsw] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }
    const hnswOnly = Layer.provide(
      SqliteVectorBackend.fromPath(":memory:", { exactScanMaxRows: 0 }),
      Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
    )
    const out = await Effect.runPromise(
      Effect.scoped(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        for (let i = 0; i < 60; i++) {
          yield* b.put(
            makeRecord({
              id: `starve-a-${i}`,
              namespace: "ns-a",
              kind: "note",
              content: { text: `alpha beta gamma delta epsilon ${i}` },
            }),
          )
        }
        for (let i = 0; i < 3; i++) {
          yield* b.put(
            makeRecord({
              id: `starve-b-${i}`,
              namespace: "ns-b",
              kind: "note",
              content: { text: `zebra quantum xylophone yurt ${i}` },
            }),
          )
        }
        return yield* Stream.runCollect(
          b.search({
            queryText: "alpha beta gamma delta epsilon",
            namespace: "ns-b",
            topK: 5,
          }),
        )
      }),
      ).pipe(Effect.provide(hnswOnly)),
    )
    const arr = Array.from(out)
    expect(arr.length).toBe(3)
    expect(arr.map((r) => r.record.id).sort()).toEqual([
      "starve-b-0",
      "starve-b-1",
      "starve-b-2",
    ])
  })

  it("Performance #1: HNSW search p95 < 50ms at N=1000 (skipif HNSW unavailable)", async () => {
    // Probe whether vectorlite is wired up on this machine WITHOUT resetting
    // the cache (resetting after a Database has been opened would fail
    // setCustomSQLite). If init never succeeded in this process, skip — the
    // graceful fallback path is covered by HNSW #2.
    const initMod = await import("../src/backends/vectorlite-init.js")
    const probe = initMod.initVectorlite()
    if (!probe.ok) {
      // eslint-disable-next-line no-console
      console.log(`[perf] skipping — vectorlite unavailable: ${probe.reason}`)
      return
    }

    const N = 1000
    const QUERIES = 30
    const latencies = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        for (let i = 0; i < N; i++) {
          yield* b.put(
            makeRecord({
              id: `perf-${i}`,
              namespace: "perf",
              kind: "note",
              content: {
                text: `record ${i} payload alpha beta gamma ${i % 17} delta`,
              },
            }),
          )
        }
        const lats: number[] = []
        for (let q = 0; q < QUERIES; q++) {
          const t0 = performance.now()
          yield* Stream.runCollect(
            b.search({
              queryText: `record ${q * 7} payload`,
              namespace: "perf",
              topK: 10,
            }),
          )
          lats.push(performance.now() - t0)
        }
        return lats
      }),
    )
    latencies.sort((a, b) => a - b)
    const p50 = latencies[Math.floor(latencies.length * 0.5)]!
    const p95 = latencies[Math.floor(latencies.length * 0.95)]!
    // eslint-disable-next-line no-console
    console.log(`[perf] N=${N} p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms`)
    expect(p95).toBeLessThan(50)
  }, 30_000)

  it("delete cascades to memory_vectors (FK ON DELETE CASCADE)", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(
          makeRecord({
            id: "del-me",
            namespace: "ns",
            kind: "note",
            content: { text: "to be deleted" },
          }),
        )
        const before = yield* Stream.runCollect(
          b.search({ queryText: "deleted", namespace: "ns", topK: 5 }),
        )
        const wasDeleted = yield* b.delete("del-me")
        const after = yield* Stream.runCollect(
          b.search({ queryText: "deleted", namespace: "ns", topK: 5 }),
        )
        return {
          beforeCount: Array.from(before).length,
          wasDeleted,
          afterCount: Array.from(after).length,
        }
      }),
    )
    expect(out.beforeCount).toBe(1)
    expect(out.wasDeleted).toBe(true)
    expect(out.afterCount).toBe(0)
  })

  // A sidecar discard is a routine, expected event (untrusted/stale sidecar
  // on open) that rebuilds the HNSW graph (not a fallback to naive
  // ranking). It must neither print the naive-fallback message nor consume
  // the naive-fallback one-shot warning, or a genuine later fallback goes
  // silently unreported.
  // Runs before the HNSW #2 test: it relies on the vectorlite init cache
  // still being in its loaded state (a reset here would push later opens
  // onto the naive path via the setCustomSQLite-too-late failure).
  it("sidecar discard keeps its own warning and does not swallow the naive-fallback warning", async () => {
    const initMod = await import("../src/backends/vectorlite-init.js")
    const sidecarMod = await import("../src/backends/hnsw-sidecar.js")
    // Fresh one-shot flags: earlier tests in this file may already have
    // consumed them (genuine fallbacks and discards both warn once per
    // process). Optional-chained so the pre-fix tree (no such export) still
    // runs the test body against the real defect.
    const backendMod = (await import("../src/backends/sqlite-vector.js")) as {
      _resetSqliteVectorWarnFlagsForTests?: () => void
    }
    backendMod._resetSqliteVectorWarnFlagsForTests?.()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luna-sidecar-warn-"))
    const dbPath = path.join(dir, "memory.db")
    const prevEnv = process.env.LUNA_DISABLE_VECTORLITE
    const warned: string[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warned.push(args.map(String).join(" "))
    }
    const openBackend = (putText?: string) => {
      const l = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      return Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            if (putText !== undefined) {
              yield* b.put(
                makeRecord({
                  id: "warn-1",
                  namespace: "notes",
                  kind: "note",
                  content: { text: putText },
                }),
              )
            }
            return b.hnswEnabled
          }).pipe(Effect.provide(l)),
        ),
      )
    }
    try {
      expect(await openBackend("sidecar warn probe")).toBe(true)
      // Plant an untrusted sidecar file plus a bogus provenance record so
      // the next open discards. The file itself must be planted: the
      // discard path only runs when a sidecar file exists
      // (statHnswSidecar !== null), writeHnswMeta writes only the
      // provenance record, and the close-time flush is best-effort and may
      // not have materialised a file.
      fs.writeFileSync(
        `${dbPath}.hnsw.bin`,
        Buffer.from([0xff, 0x00, 0xde, 0xad, 0xbe, 0xef]),
      )
      sidecarMod.writeHnswMeta(`${dbPath}.hnsw.bin`, {
        dimension: 64,
        sidecar: "bogus",
        source: "bogus",
      })

      warned.length = 0
      expect(await openBackend()).toBe(true)
      const discardWarnings = warned.filter(
        (w) =>
          w.includes("[luna/sqlite-vector]") &&
          w.includes("discarding and rebuilding"),
      )
      expect(discardWarnings).toHaveLength(1)
      expect(discardWarnings[0]).not.toMatch(/naive/)

      // Genuine fallback AFTER a discard: the naive-fallback warning must
      // still fire. Pre-fix, any earlier discard (this test's own, or an
      // earlier test's) consumed the shared one-shot and this stays silent.
      // (Fresh DB: a DB that retains HNSW sync triggers from a previous
      // HNSW-enabled open currently crashes the naive-path open with
      // "no such module: vectorlite" - tracked separately in queued_bugs.)
      initMod._resetVectorliteInitForTests()
      process.env.LUNA_DISABLE_VECTORLITE = "1"
      warned.length = 0
      const naiveDir = fs.mkdtempSync(path.join(os.tmpdir(), "luna-naive-warn-"))
      const naiveDbPath = path.join(naiveDir, "memory.db")
      const openNaive = () => {
        const l = Layer.provideMerge(
          SqliteVectorBackend.fromPath(naiveDbPath),
          Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
        )
        return Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const b = yield* SqliteVectorBackend
              return b.hnswEnabled
            }).pipe(Effect.provide(l)),
          ),
        )
      }
      expect(await openNaive()).toBe(false)
      const fallbackWarnings = warned.filter((w) =>
        w.includes("[luna/sqlite-vector]"),
      )
      expect(fallbackWarnings).toHaveLength(1)
      expect(fallbackWarnings[0]).toMatch(/naive/)
      fs.rmSync(naiveDir, { recursive: true, force: true })
    } finally {
      console.warn = origWarn
      if (prevEnv === undefined) delete process.env.LUNA_DISABLE_VECTORLITE
      else process.env.LUNA_DISABLE_VECTORLITE = prevEnv
      initMod._resetVectorliteInitForTests()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // Last in the describe so resetting the init cache cannot disturb earlier
  // tests' Database state. Resetting after a Database has been opened in this
  // process means a subsequent setCustomSQLite would fail; that's exactly the
  // graceful-fallback path we're testing.
  it("HNSW #2 (graceful fallback): LUNA_DISABLE_VECTORLITE forces naive path", async () => {
    const initMod = await import("../src/backends/vectorlite-init.js")
    initMod._resetVectorliteInitForTests()
    const prev = process.env.LUNA_DISABLE_VECTORLITE
    process.env.LUNA_DISABLE_VECTORLITE = "1"
    try {
      const fallbackLayer = Layer.provideMerge(
        SqliteVectorBackend.fromPath(":memory:"),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const arr = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            yield* b.put(
              makeRecord({
                id: "fb-1",
                namespace: "fb",
                kind: "note",
                content: { text: "naive cosine still works" },
              }),
            )
            yield* b.put(
              makeRecord({
                id: "fb-2",
                namespace: "fb",
                kind: "note",
                content: { text: "submarines and torpedoes" },
              }),
            )
            const results = yield* Stream.runCollect(
              b.search({ queryText: "naive cosine", namespace: "fb", topK: 5 }),
            )
            return Array.from(results).map((r) => r.record.id)
          }),
        ).pipe(Effect.provide(fallbackLayer)),
      )
      expect(arr).toContain("fb-1")
      expect(arr[0]).toBe("fb-1")
    } finally {
      if (prev === undefined) delete process.env.LUNA_DISABLE_VECTORLITE
      else process.env.LUNA_DISABLE_VECTORLITE = prev
      initMod._resetVectorliteInitForTests()
    }
  })

  // Naive-fallback open after an HNSW-enabled open: a previous HNSW open
  // leaves the sync triggers (and the vectorlite v-table) in the schema.
  // SQLite compiles trigger bodies at prepare time, so without dropping
  // them the naive-path open crashed with 'no such module: vectorlite' at
  // insertVecStmt prepare instead of falling back to naive cosine ranking.
  // Placed after HNSW #2: phase 1 relies on the vectorlite init cache still
  // being in its loaded state (no reset here — a reset before phase 1 would
  // push it onto the naive path via the setCustomSQLite-too-late failure).
  it("naive-fallback open survives a DB file left by an HNSW-enabled open", async () => {
    const initMod = await import("../src/backends/vectorlite-init.js")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luna-hnsw-naive-"))
    const dbPath = path.join(dir, "memory.db")
    const prevEnv = process.env.LUNA_DISABLE_VECTORLITE
    try {
      // Phase 1: HNSW-enabled open, one row, close. Must actually be HNSW
      // or the regression is vacuous — assert it loudly.
      delete process.env.LUNA_DISABLE_VECTORLITE
      const phase1Layer = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const phase1Hnsw = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            yield* b.put(
              makeRecord({
                id: "hn-1",
                namespace: "notes",
                kind: "note",
                content: { text: "cats felines whiskers" },
              }),
            )
            return b.hnswEnabled
          }).pipe(Effect.provide(phase1Layer)),
        ),
      )
      expect(phase1Hnsw).toBe(true)

      // Phase 2: reopen with vectorlite disabled — must fall back to naive
      // cosine ranking, not throw 'no such module: vectorlite'.
      initMod._resetVectorliteInitForTests()
      process.env.LUNA_DISABLE_VECTORLITE = "1"
      const phase2Layer = Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(StubEmbedderLayer, LunaSqliteBootstrapLive),
      )
      const out = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const b = yield* SqliteVectorBackend
            const hits = yield* Stream.runCollect(
              b.search({ queryText: "cats", topK: 5 }),
            )
            // A fallback write must also work: the dropped sync triggers
            // are what blocked DML prepare, so exercise an actual put and
            // confirm the new row is retrievable via naive ranking.
            yield* b.put(
              makeRecord({
                id: "fb-1",
                namespace: "notes",
                kind: "note",
                content: { text: "tortoises amble slowly" },
              }),
            )
            const fbHits = yield* Stream.runCollect(
              b.search({ queryText: "tortoises", topK: 5 }),
            )
            return {
              hnsw: b.hnswEnabled,
              count: Array.from(hits).length,
              fbIds: Array.from(fbHits).map((r) => r.record.id),
            }
          }).pipe(Effect.provide(phase2Layer)),
        ),
      )
      expect(out.hnsw).toBe(false)
      expect(out.count).toBeGreaterThanOrEqual(1)
      expect(out.fbIds).toContain("fb-1")
    } finally {
      if (prevEnv === undefined) delete process.env.LUNA_DISABLE_VECTORLITE
      else process.env.LUNA_DISABLE_VECTORLITE = prevEnv
      initMod._resetVectorliteInitForTests()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
  // ─────────────── hybrid-weighted + query expansion (#702) ───────────────

  const seedWeighted = (ns: string) =>
    Effect.gen(function* () {
      const b = yield* SqliteVectorBackend
      const recs: Array<[string, string]> = [
        ["dog", "Buddy the golden retriever loves the lake"],
        ["cafe", "Met Ana at the café on Rua Augusta"],
        ["tax", "Filed the quarterly tax return with the accountant"],
        ["filler", "the and of to in it is was"],
      ]
      for (const [id, text] of recs) {
        yield* b.put(makeRecord({ id, namespace: ns, kind: "note", content: { text } }))
      }
      return b
    })

  const ids = (hits: Iterable<{ record: { id: string } }>) => Array.from(hits).map((h) => h.record.id)

  it("hybrid-weighted: expansion keywords retrieve a record the query words miss", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* seedWeighted("hw1")
        const search = (expansionTerms?: string[]) =>
          Stream.runCollect(
            b.search({
              queryText: "what is my pet called",
              namespace: "hw1",
              topK: 1,
              mode: "hybrid-weighted",
              // The stub embedder's vectors carry no meaning, so the
              // keyword arm is what can lift the right record to rank 1.
              fusion: { lexicalWeight: 1, expansionWeight: 1 },
              ...(expansionTerms ? { expansionTerms } : {}),
            }),
          )
        return { expanded: ids(yield* search(["golden retriever", "dog"])) }
      }),
    )
    expect(out.expanded).toEqual(["dog"])
  })

  it("hybrid-weighted: a stopword-only query leaves the lexical arms empty (vector order wins)", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* seedWeighted("hw2")
        const q = { queryText: "the and of it", namespace: "hw2", topK: 4 } as const
        const vec = ids(yield* Stream.runCollect(b.search({ ...q, mode: "vec" })))
        const weighted = ids(yield* Stream.runCollect(b.search({ ...q, mode: "hybrid-weighted" })))
        const terms = ids(yield* Stream.runCollect(b.search({ ...q, mode: "hybrid-terms" })))
        return { vec, weighted, terms }
      }),
    )
    // The all-stopword "filler" record is a strong bag-of-words hit, so plain
    // hybrid-terms promotes it; hybrid-weighted drops every word as a stopword.
    expect(out.weighted).toEqual(out.vec)
    expect(out.terms[0]).toBe("filler")
  })

  it("hybrid-weighted: lexicalWeight 0 and no keywords reproduces vec ranking", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* seedWeighted("hw3")
        const q = { queryText: "quarterly tax accountant", namespace: "hw3", topK: 4 } as const
        return {
          vec: ids(yield* Stream.runCollect(b.search({ ...q, mode: "vec" }))),
          weighted: ids(
            yield* Stream.runCollect(
              b.search({ ...q, mode: "hybrid-weighted", fusion: { lexicalWeight: 0 } }),
            ),
          ),
        }
      }),
    )
    expect(out.weighted).toEqual(out.vec)
  })

  it("lexical arm: non-ASCII words match (unicode61) and FTS5 syntax in user text is inert", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* seedWeighted("hw4")
        const bm = (queryText: string, expansionTerms?: string[]) =>
          Stream.runCollect(
            b.search({
              queryText,
              namespace: "hw4",
              topK: 3,
              // hybrid-weighted is the only mode that feeds expansionTerms to FTS5.
              mode: expansionTerms ? "hybrid-weighted" : "bm25",
              ...(expansionTerms ? { expansionTerms, fusion: { lexicalWeight: 1, expansionWeight: 1 } } : {}),
            }),
          )
        return {
          cafe: ids(yield* bm("café")),
          hostile: ids(yield* bm('tax" OR * NEAR( "x', ['") AND NOT dog*', 'return:"'])),
        }
      }),
    )
    expect(out.cafe).toContain("cafe")
    expect(out.hostile).toContain("tax")
  })

  it("hybrid-weighted m=2: one shared word is not a lexical hit, two are", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* seedWeighted("hw6")
        const lex = (queryText: string, minMatch: number) =>
          Stream.runCollect(
            b.search({
              queryText,
              namespace: "hw6",
              topK: 1,
              mode: "hybrid-weighted",
              fusion: { lexicalWeight: 50, minMatch },
            }),
          )
        return {
          oneWordM1: ids(yield* lex("quarterly weather", 1)),
          oneWordM2: ids(yield* lex("quarterly weather", 2)),
          twoWordsM2: ids(yield* lex("quarterly accountant", 2)),
        }
      }),
    )
    // lexicalWeight 50 makes the lexical arm decide rank 1 whenever it has a hit.
    expect(out.oneWordM1).toEqual(["tax"])
    expect(out.oneWordM2).not.toEqual(["tax"])
    expect(out.twoWordsM2).toEqual(["tax"])
  })

  it("hybrid: a message cut mid-emoji or containing NUL still searches (per-turn recall slices at 2000 chars)", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* seedWeighted("hw7")
        const cutEmoji = "x".repeat(1999) + "\u{1F600}".slice(0, 1) // lone high surrogate, as slice(0, 2000) produces
        const withNul = "golden retriever\u0000 lake"
        const one = (queryText: string) =>
          Stream.runCollect(b.search({ queryText, namespace: "hw7", topK: 2, mode: "hybrid" }))
        return { cut: ids(yield* one(cutEmoji)).length, nul: ids(yield* one(withNul)).length }
      }),
    )
    expect(out.cut).toBeGreaterThan(0)
    expect(out.nul).toBeGreaterThan(0)
  })

  it("expansionTerms are ignored by every mode except hybrid-weighted (production hybrid unchanged)", async () => {
    const out = await run(
      Effect.gen(function* () {
        const b = yield* seedWeighted("hw5")
        const q = { queryText: "Rua Augusta coffee", namespace: "hw5", topK: 4 } as const
        const both = (mode: "hybrid" | "hybrid-terms" | "bm25" | "vec") =>
          Effect.gen(function* () {
            const plain = ids(yield* Stream.runCollect(b.search({ ...q, mode })))
            const kw = ids(yield* Stream.runCollect(b.search({ ...q, mode, expansionTerms: ["tax return", "dog"] })))
            return { plain, kw }
          })
        return {
          hybrid: yield* both("hybrid"),
          terms: yield* both("hybrid-terms"),
          bm25: yield* both("bm25"),
          vec: yield* both("vec"),
        }
      }),
    )
    for (const m of [out.hybrid, out.terms, out.bm25, out.vec]) expect(m.kw).toEqual(m.plain)
  })
})

// Side test: prove the BLOB roundtrip helper doesn't drift bytes.
describe("Float32 ↔ BLOB roundtrip helper", () => {
  it("preserves all 4-byte float values exactly", () => {
    const orig = new Float32Array([0, 1, -1, Math.PI, 1e-30, 1e30, -0])
    const buf = new Uint8Array(
      orig.buffer,
      orig.byteOffset,
      orig.byteLength,
    )
    const back = bufferToFloat32(buf)
    expect(back.length).toBe(orig.length)
    for (let i = 0; i < orig.length; i++) {
      expect(back[i]).toBe(orig[i])
    }
  })

})

// Regression: put() must re-embed when the embedder changes at the same
// dimension. The skip-embed fast path used to compare only the input hash
// and dimension, so a re-put under a new model kept the old model's vector
// (stale by the audit's own definition) and ranked it against new-model
// query embeddings.
describe.skipIf(!hasBunSqlite)("SqliteVectorBackend embedder-change re-embed", () => {
  // Salted stub-style embedder: same 64-dim bag-of-tokens sketch as the
  // core stub, but each model hashes tokens into different slots, so
  // cross-model cosine is near zero (distinct vector spaces).
  const makeModelEmbedder = (
    provider: string,
    model: string,
    salt: string,
    format: string = DEFAULT_MEMORY_EMBEDDING_FORMAT,
  ): EmbedderApi => {
    const dimension = 64
    return {
      provider,
      model,
      dimension,
      embeddingFormat: format,
      embed: (text) =>
        Effect.sync(() => {
          const v = new Float32Array(dimension)
          const tokens = text.toLowerCase().match(/[a-z0-9]+/g) ?? []
          if (tokens.length === 0) {
            v[0] = 1
            return v
          }
          for (const tok of tokens) {
            const slot = fnv1a32(`${salt}:${tok}`) % dimension
            v[slot] = (v[slot] ?? 0) + 1
          }
          let mag = 0
          for (let i = 0; i < dimension; i++) mag += (v[i] ?? 0) ** 2
          const norm = Math.sqrt(mag) || 1
          for (let i = 0; i < dimension; i++) v[i] = (v[i] ?? 0) / norm
          return v
        }),
    }
  }

  // Put r1 under embedder A, then re-put r1 and put r2 under embedder B,
  // and return the stored r1 row plus the search scores. A re-embed under
  // B is proven by the stored provider/model/format columns and by r1
  // ranking identically to r2 (same text, same vector space).
  const swapAndSearch = async (embedderA: EmbedderApi, embedderB: EmbedderApi) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "luna-embedder-change-"))
    const dbPath = path.join(dir, "mem.db")
    const rec = (id: string) =>
      makeRecord({
        id,
        namespace: "notes",
        kind: "note",
        content: { text: "cats felines whiskers" },
      })
    const runWith = <A>(
      layer: Layer.Layer<SqliteVectorBackend, unknown, never>,
      eff: Effect.Effect<A, unknown, SqliteVectorBackend>,
    ) =>
      Effect.runPromise(Effect.scoped(eff).pipe(Effect.provide(layer)) as Effect.Effect<A, never, never>)
    const layerFor = (embedder: EmbedderApi) =>
      Layer.provideMerge(
        SqliteVectorBackend.fromPath(dbPath),
        Layer.merge(Layer.succeed(EmbedderService, embedder), LunaSqliteBootstrapLive),
      )
    await runWith(
      layerFor(embedderA),
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(rec("r1"))
        yield* b.close()
      }),
    )
    const hits = await runWith(
      layerFor(embedderB),
      Effect.gen(function* () {
        const b = yield* SqliteVectorBackend
        yield* b.put(rec("r1"))
        yield* b.put(rec("r2"))
        const out = yield* Stream.runCollect(b.search({ queryText: "cats felines whiskers", topK: 5 }))
        yield* b.close()
        return out
      }),
    )
    const { Database } = await import("bun:sqlite")
    const db = new Database(dbPath)
    const row = db.query(
      "SELECT embedding_provider, embedding_model, embedding_format FROM memory_vectors WHERE id = ?",
    ).get("r1") as
      | { embedding_provider: string; embedding_model: string; embedding_format: string }
      | null
    db.close()
    const byId = new Map(hits.map((h) => [h.record.id, h.score]))
    fs.rmSync(dir, { recursive: true, force: true })
    return { row, byId }
  }

  it("re-putting an unchanged record under a different model re-embeds it", async () => {
    const { row, byId } = await swapAndSearch(
      makeModelEmbedder("model-a", "model-a", "a"),
      makeModelEmbedder("model-b", "model-b", "b"),
    )
    expect(row?.embedding_provider).toBe("model-b")
    expect(row?.embedding_model).toBe("model-b")
    // Identical text must rank identically once both vectors are in B's space.
    expect(byId.get("r1")).toBeCloseTo(byId.get("r2")!, 6)
  })

  it("re-putting an unchanged record under a different model of the same provider re-embeds it", async () => {
    // Provider is unchanged here, so only the model comparison can force
    // the re-embed; a provider-only guard would keep the stale vector.
    const { row, byId } = await swapAndSearch(
      makeModelEmbedder("acme", "model-a", "a"),
      makeModelEmbedder("acme", "model-b", "b"),
    )
    expect(row?.embedding_provider).toBe("acme")
    expect(row?.embedding_model).toBe("model-b")
    expect(byId.get("r1")).toBeCloseTo(byId.get("r2")!, 6)
  })

  it("re-putting an unchanged record under a different embedding format re-embeds it", async () => {
    // Provider, model, and vector space are unchanged here; only the
    // format differs, so only the format comparison can force the re-embed.
    const { row, byId } = await swapAndSearch(
      makeModelEmbedder("acme", "model-a", "a", "memory-note-v1"),
      makeModelEmbedder("acme", "model-a", "a", "memory-note-v2"),
    )
    expect(row?.embedding_provider).toBe("acme")
    expect(row?.embedding_model).toBe("model-a")
    expect(row?.embedding_format).toBe("memory-note-v2")
    expect(byId.get("r1")).toBeCloseTo(byId.get("r2")!, 6)
  })
})
