import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { executeWorkflowCommand } from "./command"
vi.mock("../agent/approval/engine", () => ({
  makePolicyEngine: () => ({ decide: () => ({ level: "allow" }) }),
}))
let workspace: string
beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "workflow-command-"))
})
afterEach(() => {
  rmSync(workspace, { recursive: true, force: true })
})
function run(
  command: string,
  timeoutMs: number | null = 10000,
  signal = new AbortController().signal
) {
  return executeWorkflowCommand({
    workflowId: "workflow",
    stepId: "step",
    command,
    workspace,
    timeoutMs,
    signal,
    runId: "integration",
    config: { kind: "local", profile: "host-access" },
    onOutput: vi.fn(),
  })
}
it.skipIf(process.platform === "win32")(
  "executes in each selected workspace and distinguishes streams",
  async () => {
    const first = await run("pwd; printf stdout; printf stderr >&2")
    expect(first).toMatchObject({
      exitCode: 0,
      stderr: "stderr",
      outputTruncated: false,
    })
    expect(first.stdout).toContain(workspace)
    const secondWorkspace = mkdtempSync(join(tmpdir(), "workflow-other-"))
    try {
      const second = await executeWorkflowCommand({
        workflowId: "workflow",
        stepId: "step",
        command: "pwd",
        workspace: secondWorkspace,
        timeoutMs: 10000,
        signal: new AbortController().signal,
        runId: "second",
        config: { kind: "local", profile: "host-access" },
        onOutput: vi.fn(),
      })
      expect(second.stdout.trim()).toBe(realpathSync(secondWorkspace))
    } finally {
      rmSync(secondWorkspace, { recursive: true, force: true })
    }
  }
)
it.skipIf(process.platform === "win32")(
  "records a real nonzero exit",
  async () => {
    expect(await run("printf failure >&2; exit 7")).toMatchObject({
      exitCode: 7,
      stderr: "failure",
    })
  }
)
it.skipIf(process.platform === "win32")(
  "kills a timed-out process tree",
  async () => {
    expect(await run("sleep 30", 20)).toMatchObject({
      timedOut: true,
      terminated: true,
    })
  }
)
it.skipIf(process.platform === "win32")(
  "cancels a live command before starting another attempt",
  async () => {
    const abort = new AbortController()
    const pending = run("sleep 30", null, abort.signal)
    setTimeout(() => abort.abort(), 20)
    expect(await pending).toMatchObject({ terminated: true })
    expect(await run("printf resumed")).toMatchObject({
      stdout: "resumed",
      exitCode: 0,
    })
  }
)
