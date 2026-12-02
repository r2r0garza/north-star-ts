import { beforeEach, expect, it, vi } from "vitest"
import type {
  CommandChunk,
  CommandExit,
  SpawnCommandOptions,
} from "../agent/env/types"
import { executeWorkflowCommand, WORKFLOW_OUTPUT_BYTES } from "./command"

const state = vi.hoisted(() => ({
  decide: vi.fn(),
  authorized: vi.fn(),
  create: vi.fn(),
  spawn: vi.fn(),
  dispose: vi.fn(),
  data: undefined as ((chunk: CommandChunk) => void) | undefined,
  exit: undefined as ((exit: CommandExit) => void) | undefined,
  kill: vi.fn(),
}))
vi.mock("../agent/env/factory", () => ({ createEnvironment: state.create }))
vi.mock("../agent/approval/engine", () => ({
  makePolicyEngine: () => ({ decide: state.decide }),
}))
vi.mock("./command-authorization", () => ({
  workflowCommandAuthorized: state.authorized,
}))
const base = {
  workflowId: "workflow",
  stepId: "step",
  command: "npm test",
  workspace: "/selected",
  runId: "run",
  config: {
    kind: "local" as const,
    profile: "workspace-write" as const,
    windowsShell: "powershell" as const,
  },
}
function run(
  overrides: Partial<Parameters<typeof executeWorkflowCommand>[0]> = {}
) {
  return executeWorkflowCommand({
    ...base,
    signal: new AbortController().signal,
    onOutput: vi.fn(),
    ...overrides,
  })
}
beforeEach(() => {
  vi.clearAllMocks()
  state.data = undefined
  state.exit = undefined
  state.decide.mockReturnValue({ level: "allow" })
  state.authorized.mockReturnValue(false)
  state.create.mockResolvedValue({
    spawnCommand: state.spawn,
    dispose: state.dispose,
    resolveLexical: () => "/runtime/workspace",
  })
  state.kill.mockImplementation(() =>
    state.exit?.({ exitCode: null, signal: "SIGKILL" })
  )
  state.spawn.mockImplementation(
    async (_command: string, options: SpawnCommandOptions) => {
      options.signal?.addEventListener("abort", () => state.kill(), {
        once: true,
      })
      return {
        onData: (cb: typeof state.data) => {
          state.data = cb
        },
        onExit: (cb: typeof state.exit) => {
          state.exit = cb
        },
        kill: state.kill,
        closeStdin: vi.fn(),
      }
    }
  )
})
it("uses saved runtime configuration, mapped workspace and separate streams", async () => {
  const output = vi.fn()
  const pending = run({ onOutput: output })
  await vi.waitFor(() => expect(state.exit).toBeDefined())
  state.data!({ stream: "stdout", data: Buffer.from("hello") })
  state.data!({ stream: "stderr", data: Buffer.from("diagnostic") })
  state.exit!({ exitCode: 0, signal: null })
  expect(await pending).toMatchObject({
    stdout: "hello",
    stderr: "diagnostic",
    exitCode: 0,
    timedOut: false,
    outputTruncated: false,
  })
  expect(state.create).toHaveBeenCalledWith(
    "/selected",
    "workflow:run",
    base.config
  )
  expect(state.spawn).toHaveBeenCalledWith(
    "npm test",
    expect.objectContaining({ cwd: "/runtime/workspace", tty: false })
  )
  expect(output).toHaveBeenCalled()
  expect(state.dispose).toHaveBeenCalledOnce()
})
it("bounds all captured streams and live output", async () => {
  const output = vi.fn()
  const pending = run({ onOutput: output })
  await vi.waitFor(() => expect(state.exit).toBeDefined())
  state.data!({
    stream: "stdout",
    data: Buffer.alloc(WORKFLOW_OUTPUT_BYTES + 200, "a"),
  })
  state.data!({ stream: "stderr", data: Buffer.from("overflow") })
  state.exit!({ exitCode: 2, signal: null })
  const result = await pending
  expect(Buffer.byteLength(result.stdout + result.stderr)).toBe(
    WORKFLOW_OUTPUT_BYTES
  )
  expect(result.outputTruncated).toBe(true)
  expect(
    output.mock.calls.every(
      ([value]) =>
        value.stdout.length + value.stderr.length <= WORKFLOW_OUTPUT_BYTES
    )
  ).toBe(true)
})
it("times out, kills, waits for exit and disposes", async () => {
  const result = await run({ timeoutMs: 10 })
  expect(result).toMatchObject({
    timedOut: true,
    terminated: true,
    signal: "SIGKILL",
  })
  expect(state.kill).toHaveBeenCalledOnce()
  expect(state.dispose).toHaveBeenCalledOnce()
})
it("cancels an active command and waits for cleanup", async () => {
  const controller = new AbortController()
  const pending = run({ timeoutMs: null, signal: controller.signal })
  await vi.waitFor(() => expect(state.exit).toBeDefined())
  controller.abort()
  expect(await pending).toMatchObject({ terminated: true, timedOut: false })
  expect(state.kill).toHaveBeenCalledOnce()
})
it("never starts an already cancelled command", async () => {
  const controller = new AbortController()
  controller.abort()
  expect(await run({ signal: controller.signal })).toMatchObject({
    terminated: true,
  })
  expect(state.create).not.toHaveBeenCalled()
})
it.each(["environment", "spawn"])(
  "records %s startup failures",
  async (where) => {
    ;(where === "environment" ? state.create : state.spawn).mockRejectedValue(
      new Error("unavailable")
    )
    expect(await run()).toMatchObject({
      spawnError: "unavailable",
      exitCode: null,
    })
  }
)
it("preserves asynchronous spawn and cleanup errors", async () => {
  const pending = run()
  await vi.waitFor(() => expect(state.exit).toBeDefined())
  state.exit!({
    exitCode: -2,
    signal: null,
    spawnError: "ENOENT",
    cleanupError: { path: "internal", error: "cleanup failed" },
  })
  expect(await pending).toMatchObject({
    spawnError: "ENOENT",
    cleanupError: "cleanup failed",
  })
})
it.each(["hard_block", "require_approval", "require_explicit_approval"])(
  "fails closed for %s without starting an environment",
  async (level) => {
    state.decide.mockReturnValue({ level, reason: "not authorized" })
    await expect(run()).rejects.toThrow(
      level === "require_approval" ? "setup authorization" : "blocked"
    )
    expect(state.create).not.toHaveBeenCalled()
  }
)

it("runs repeatedly with setup authorization and no execution-time prompt", async () => {
  state.decide.mockReturnValue({
    level: "require_approval",
    reason: "local backend",
  })
  state.authorized.mockReturnValue(true)
  for (let attempt = 0; attempt < 2; attempt++) {
    state.exit = undefined
    const pending = run()
    await vi.waitFor(() => expect(state.exit).toBeDefined())
    state.exit!({ exitCode: 0, signal: null })
    expect(await pending).toMatchObject({ exitCode: 0 })
  }
  expect(state.authorized).toHaveBeenCalledWith(
    "workflow",
    "step",
    "npm test",
    base.config
  )
  expect(state.spawn).toHaveBeenCalledTimes(2)
})
it.each(["hard_block", "require_explicit_approval"])(
  "does not bypass %s even with a saved grant",
  async (level) => {
    state.authorized.mockReturnValue(true)
    state.decide.mockReturnValue({ level, reason: "protected" })
    await expect(run()).rejects.toThrow("blocked")
    expect(state.create).not.toHaveBeenCalled()
  }
)
