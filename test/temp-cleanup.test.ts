import { describe, it, expect, vi } from "vitest"
import { existsSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Make rmSync fail for paths containing "luna-cleanup-bad" only; every
// other removal runs for real. (A real undeletable dir is not portable:
// root ignores permission bits, and Node's rmSync force mode swallows
// ENOTDIR.)
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    rmSync: (path: Parameters<typeof actual.rmSync>[0], opts?: Parameters<typeof actual.rmSync>[1]) => {
      if (String(path).includes("luna-cleanup-bad")) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rm '${path}'`), { code: "EPERM" })
      }
      return actual.rmSync(path, opts)
    },
  }
})

import { cleanupTracked, trackDir } from "./helpers/guardian-harness"

describe("cleanupTracked", () => {
  it("removes remaining dirs when one removal fails, and keeps the failed one tracked", () => {
    const bad = trackDir(join(tmpdir(), "luna-cleanup-bad-dir"))
    const good = trackDir(mkdtempSync(join(tmpdir(), "luna-cleanup-good-")))
    writeFileSync(join(good, "f"), "x")

    expect(() => cleanupTracked()).toThrow()
    // The failure must not abandon the dirs queued after it.
    expect(existsSync(good)).toBe(false)
    expect(bad).toContain("luna-cleanup-bad")

    // The failed dir stays tracked, so the next cleanup retries it
    // (and reports the failure again) instead of forgetting the leak.
    expect(() => cleanupTracked()).toThrow()
  })
})
