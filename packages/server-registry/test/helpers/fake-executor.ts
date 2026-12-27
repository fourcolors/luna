// test/helpers/fake-executor.ts
import type { ShellExecutor, ExecRequest, ExecResult } from "../../src/runtime/executor.js"

export interface FakeExecEntry {
  argv: string[]
  result: ExecResult
}

export class FakeShellExecutor implements ShellExecutor {
  readonly capability = "shell" as const
  readonly describe: string
  readonly locality: "local" | "remote"

  private responses: FakeExecEntry[] = []
  private callLog: Array<{ argv: string[]; stdin?: string }> = []
  private files: Map<string, string> = new Map()
  private existingPaths: Set<string> = new Set()
  private defaultResult: ExecResult = { code: 0, stdout: "", stderr: "", timedOut: false }

  constructor(opts?: { describe?: string; locality?: "local" | "remote" }) {
    this.describe = opts?.describe ?? "fake-shell"
    this.locality = opts?.locality ?? "local"
  }

  /** Configure a response for a specific argv prefix match (last-registered wins). */
  addResponse(argv: string[], result: ExecResult): this {
    if (argv.length === 0) {
      // An empty prefix matches every argv (every() on [] is true), which
      // would silently turn this entry into a catch-all.
      throw new Error("addResponse argv must not be empty")
    }
    this.responses.push({ argv: [...argv], result: { ...result } })
    return this
  }

  setDefault(result: ExecResult): this {
    this.defaultResult = { ...result }
    return this
  }

  addFile(path: string, contents: string): this {
    this.files.set(path, contents)
    return this
  }

  addExistingPath(path: string): this {
    this.existingPaths.add(path)
    return this
  }

  getCallLog(): ReadonlyArray<{ argv: string[]; stdin?: string }> {
    // Defensive copies: the ReadonlyArray type is compile-time only, so
    // returning the live array (or its mutable entry objects) would let a
    // consumer corrupt the executor's record and later assertions.
    return this.callLog.map((entry) => ({
      ...entry,
      argv: [...entry.argv],
    }))
  }

  getWrittenFiles(): ReadonlyMap<string, string> {
    // Same live-collection leak as getCallLog: copy the map so a consumer
    // mutating the result cannot corrupt the executor's record.
    return new Map(this.files)
  }

  async exec(req: ExecRequest): Promise<ExecResult> {
    this.callLog.push({
      argv: [...req.argv],
      ...(req.stdin !== undefined ? { stdin: req.stdin } : {}),
    })
    // Reverse so the last-registered matching entry wins
    for (const entry of [...this.responses].reverse()) {
      if (entry.argv.every((arg, i) => req.argv[i] === arg)) {
        return { ...entry.result }
      }
    }
    return { ...this.defaultResult }
  }

  async run(req: ExecRequest): Promise<ExecResult> {
    const result = await this.exec(req)
    if (result.code !== 0) {
      throw new Error(
        `Command failed (exit ${result.code}): ${req.argv.join(" ")}\nstderr: ${result.stderr}`,
      )
    }
    return result
  }

  async pathExists(path: string): Promise<boolean> {
    // Files seeded via addFile/writeFile exist too: readFile can see them,
    // so pathExists must agree or code under test takes the missing-file
    // branch for a file the fake just wrote.
    return this.existingPaths.has(path) || this.files.has(path)
  }

  async writeFile(path: string, contents: string, _opts?: { mode?: number }): Promise<void> {
    this.files.set(path, contents)
  }

  async readFile(path: string): Promise<string | undefined> {
    return this.files.get(path)
  }
}
