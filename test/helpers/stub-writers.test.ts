import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { writeStub, writeSystemctlStub } from "./guardian-harness"
import { makeStubBin } from "./update-server-fixtures"

// The stub writers must make stubs executable without spawning `chmod`:
// if that spawn fails (no chmod on a stubbed/leaked PATH), the stub stays
// 0644, bash PATH search skips it, and the script under test runs the
// host's real systemctl/curl/bun instead. Same reasoning as chmodExec in
// apps/deploy-cli/test/update/bash-fixtures.ts.
describe("stub writers", () => {
  const dirs: string[] = []
  const savedPath = process.env["PATH"]

  afterEach(() => {
    process.env["PATH"] = savedPath
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const makeTemp = () => {
    const dir = mkdtempSync(join(tmpdir(), "luna-stub-writers-"))
    dirs.push(dir)
    return dir
  }

  const expectExecutable = (path: string) => {
    expect(statSync(path).mode & 0o111).not.toBe(0)
  }

  it("writeStub and writeSystemctlStub produce executable stubs with no chmod on PATH", () => {
    const root = makeTemp()
    const emptyBin = join(root, "empty")
    mkdirSync(emptyBin)
    process.env["PATH"] = emptyBin

    const stub = join(root, "curl")
    writeStub(stub, "#!/usr/bin/env bash\nexit 7\n")
    expectExecutable(stub)

    writeSystemctlStub(root)
    expectExecutable(join(root, "systemctl"))
  })

  it("makeStubBin produces executable stubs with no chmod on PATH", () => {
    const root = makeTemp()
    const emptyBin = join(root, "empty")
    mkdirSync(emptyBin)
    process.env["PATH"] = emptyBin

    const { bin } = makeStubBin(root, {
      repo: root,
      prevSha: "prev",
      targetSha: "target",
    })
    for (const name of ["systemctl", "curl", "bun"]) {
      expectExecutable(join(bin, name))
    }
  })
})
