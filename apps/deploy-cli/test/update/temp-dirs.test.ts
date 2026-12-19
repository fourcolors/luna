import { describe, it, expect, vi } from "vitest"
import { existsSync } from "node:fs"

// Make rmSync fail for paths containing "luna-cleanup-bad" only; every
// other removal runs for real.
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

import { cleanupTempDirs, makeTempDir } from "./temp-dirs.js"

describe("cleanupTempDirs", () => {
  it("removes remaining dirs when one removal fails, and keeps the failed one tracked", () => {
    const bad = makeTempDir("luna-cleanup-bad-")
    const good = makeTempDir("luna-cleanup-good-")

    expect(() => cleanupTempDirs()).toThrow()
    // The failure must not abandon the dirs queued after it.
    expect(existsSync(good)).toBe(false)
    expect(existsSync(bad)).toBe(true)

    // The failed dir stays tracked, so the next cleanup retries it
    // (and reports the failure again) instead of forgetting the leak.
    expect(() => cleanupTempDirs()).toThrow()
  })
})
