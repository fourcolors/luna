/**
 * Regression: opening a thread in Moon showed only its last few exchanges.
 *
 * subscribe() builds the initial snapshot from the most recent
 * `snapshotMessageLimit` stored rows. That window used to count every stored
 * row, and `stream_event` rows (one per streamed token batch) are about 90%
 * of a real thread. One long turn could push every earlier message out of the
 * window, so the transcript came back nearly empty. The window must count
 * only rows a transcript renders: top-level user and assistant messages.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Effect, Layer, Stream } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  SessionStore,
  Clock as CoreClock,
  ObservabilityService,
  TelemetryService,
} from "@luna/core"
import { SDKAdapter, SDKClient } from "@luna/adapter-sdk"
import { MemoryRouterTag, type MemoryRouter } from "@luna/memory"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { ChatService } from "../src/index.js"

const testClock = CoreClock.Test(1_700_000_000_000)

const parkedQuery = () => {
  async function* gen(): AsyncGenerator<SDKMessage> {
    await new Promise<void>(() => {})
  }
  return {
    [Symbol.asyncIterator]: gen,
    interrupt: async () => {},
    setPermissionMode: async () => {},
    supplyToolPermissionResponse: async () => {},
    mcpServerStatus: async () => ({}),
  } as unknown as ReturnType<SDKClient["query"]>
}

const noopMemoryRouter: MemoryRouter = {
  search: () => Stream.empty as ReturnType<MemoryRouter["search"]>,
  put: () => Effect.die("noopMemoryRouter.put"),
  get: () => Effect.die("noopMemoryRouter.get"),
  query: () => Stream.die("noopMemoryRouter.query"),
  delete: () => Effect.die("noopMemoryRouter.delete"),
  backendFor: () => {
    throw new Error("noopMemoryRouter.backendFor")
  },
  exportAll: () => Effect.die("noopMemoryRouter.exportAll"),
}

describe("ChatService snapshot window", () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "luna-snapshot-window-"))
    process.env["LUNA_HOME"] = home
    // Small window so the test stays fast; the production default is 500.
    process.env["LUNA_CHAT_SNAPSHOT_MESSAGE_LIMIT"] = "4"
  })

  afterEach(() => {
    delete process.env["LUNA_HOME"]
    delete process.env["LUNA_CHAT_SNAPSHOT_MESSAGE_LIMIT"]
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })

  it("keeps earlier history when a long turn stored many stream_event rows", async () => {
    const baseLayer = Layer.mergeAll(
      SessionStore.Default,
      testClock,
      ObservabilityService.makeLayer({
        logToConsole: false,
        jsonlPath: join(home, "events.jsonl"),
      }).pipe(Layer.provide(testClock)),
      TelemetryService.makeLayer().pipe(Layer.provide(testClock)),
      Layer.succeed(MemoryRouterTag, noopMemoryRouter),
    )
    const fullLayer = Layer.provideMerge(
      ChatService.Default,
      Layer.provideMerge(
        SDKAdapter.Default,
        Layer.mergeAll(SDKClient.fake(() => parkedQuery()), baseLayer),
      ),
    )

    const texts = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const chat = yield* ChatService
          const store = yield* SessionStore
          const thread = yield* chat.createThread({ model: "claude-test" })
          let ts = 1
          const add = (kind: "user" | "assistant" | "stream_event", text: string) =>
            store.appendMessage({
              sessionId: thread.id,
              messageId: `m${ts}`,
              ts: ts++,
              parentId: null,
              kind,
              payload:
                kind === "stream_event"
                  ? { type: "stream_event", event: { type: "content_block_delta" } }
                  : kind === "user"
                    ? { type: "user", message: { role: "user", content: text } }
                    : {
                        type: "assistant",
                        message: { role: "assistant", content: [{ type: "text", text }] },
                      },
            })
          yield* add("user", "first question")
          yield* add("assistant", "first answer")
          yield* add("user", "second question")
          // One long streamed reply: far more deltas than the window.
          for (let i = 0; i < 30; i++) yield* add("stream_event", "")
          yield* add("assistant", "second answer")

          const first = yield* chat
            .subscribe(thread.id)
            .pipe(Stream.take(1), Stream.runCollect)
          const frame = Array.from(first)[0]
          if (frame?.type !== "snapshot") throw new Error(`expected snapshot, got ${frame?.type}`)
          return frame.messages.map((m) => m.text)
        }),
      ).pipe(Effect.provide(fullLayer)),
    )

    expect(texts).toEqual([
      "first question",
      "first answer",
      "second question",
      "second answer",
    ])
  })
})
