import { workflowCommandAuthorized } from "./command-authorization"
import { StringDecoder } from "node:string_decoder"
import { createEnvironment } from "../agent/env/factory"
import { makePolicyEngine } from "../agent/approval/engine"
import { shellActionForCommand } from "../agent/approval/shell-analyzer"
import type {
  WorkflowCommandResult,
  WorkflowExecutionConfig,
} from "../../shared/workflow-runs"
import { WORKFLOW_COMMAND_TIMEOUT_MS } from "../../shared/workflows"

export const WORKFLOW_OUTPUT_BYTES = 64 * 1024

export async function executeWorkflowCommand(input: {
  workflowId: string
  stepId: string
  command: string
  workspace: string
  runId: string
  config: WorkflowExecutionConfig
  timeoutMs?: number | null
  signal: AbortSignal
  onOutput: (result: WorkflowCommandResult) => void
}): Promise<WorkflowCommandResult> {
  const started = Date.now()
  const result: WorkflowCommandResult = {
    stdout: "",
    stderr: "",
    exitCode: null,
    signal: null,
    durationMs: 0,
    timedOut: false,
    terminated: false,
    outputTruncated: false,
  }
  const config = input.config
  const decision = makePolicyEngine().decide(
    shellActionForCommand(input.command, {
      cwd: input.workspace,
      workspace: input.workspace,
    }),
    {
      workspacePath: input.workspace,
      sandboxed: config.kind === "container",
      localProfile:
        config.kind === "local"
          ? (config.profile ?? "host-access")
          : "host-access",
    }
  )
  if (
    decision.level === "hard_block" ||
    decision.level === "require_explicit_approval"
  )
    throw new Error(`Command execution blocked: ${decision.reason}`)
  if (
    decision.level !== "allow" &&
    !workflowCommandAuthorized(
      input.workflowId,
      input.stepId,
      input.command,
      config
    )
  )
    throw new Error(
      "Command execution requires setup authorization. Open this workflow in the library and choose Authorize commands once."
    )
  let env: Awaited<ReturnType<typeof createEnvironment>> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let liveTimer: ReturnType<typeof setTimeout> | undefined
  const streams = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }
  let captured = 0
  const publish = () => {
    result.stdout = new StringDecoder("utf8").write(streams.stdout)
    result.stderr = new StringDecoder("utf8").write(streams.stderr)
    result.durationMs = Date.now() - started
    input.onOutput({ ...result })
  }
  try {
    if (input.signal.aborted) {
      result.terminated = true
      return result
    }
    env = await createEnvironment(
      input.workspace,
      `workflow:${input.runId}`,
      config
    )
    if (input.signal.aborted) {
      result.terminated = true
      return result
    }
    const handle = await env.spawnCommand(input.command, {
      cwd: env.resolveLexical("."),
      tty: false,
      signal: input.signal,
    })
    await new Promise<void>((resolve) => {
      handle.onData((chunk) => {
        const stream = chunk.stream === "stderr" ? "stderr" : "stdout"
        const remaining = Math.max(0, WORKFLOW_OUTPUT_BYTES - captured)
        const kept = chunk.data.subarray(0, remaining)
        captured += kept.length
        result.outputTruncated ||= kept.length < chunk.data.length
        if (kept.length)
          streams[stream] = Buffer.concat([streams[stream], kept])
        if (!liveTimer && kept.length)
          liveTimer = setTimeout(() => {
            liveTimer = undefined
            publish()
          }, 100)
      })
      handle.onExit((exit) => {
        result.exitCode = exit.exitCode
        result.signal = exit.signal
        result.terminated =
          input.signal.aborted || result.timedOut || !!exit.signal
        result.spawnError = exit.spawnError
        result.cleanupError = exit.cleanupError?.error
        resolve()
      })
      const timeout =
        input.timeoutMs === null
          ? null
          : (input.timeoutMs ?? WORKFLOW_COMMAND_TIMEOUT_MS)
      if (timeout !== null)
        timer = setTimeout(() => {
          result.timedOut = true
          handle.kill()
        }, timeout)
      handle.closeStdin()
      if (input.signal.aborted) handle.kill()
    })
  } catch (error) {
    result.spawnError = error instanceof Error ? error.message : String(error)
    result.terminated = input.signal.aborted
  } finally {
    clearTimeout(timer)
    clearTimeout(liveTimer)
    try {
      await env?.dispose()
    } catch (error) {
      result.cleanupError =
        error instanceof Error ? error.message : String(error)
    }
    publish()
  }
  return result
}
