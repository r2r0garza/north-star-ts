import type { ReasoningEffort } from "./reasoning-effort"

export interface WorkflowStep {
  id: string
  title: string
  type?: "agent" | "command"
  command?: string
  // null disables the timeout; absent uses the five-minute default.
  timeoutMs?: number | null
  failurePolicy?: "stop" | "continue" | "interpret"
  instructions: string
  accountId?: string | null
  modelId?: string | null
  // Null/absent: the provider's default level for the resolved model.
  effort?: ReasoningEffort | null
  agentName?: string | null
  skillName?: string | null
  validateCompletion?: boolean
  maxCorrectionLoops?: number
  validatorAccountId?: string | null
  validatorModelId?: string | null
  validatorEffort?: ReasoningEffort | null
  validatorAgentName?: string | null
  // Plan 130: per-step opt-in to the agent browser and Electron app control.
  // Absent = off, so older definitions load unchanged.
  browser?: boolean
  // Exact origins (e.g. "http://localhost:5173") the step's browser may open.
  allowedOrigins?: string[]
  // browser_evaluate (the browser_advanced category).
  browserEvaluate?: boolean
  electron?: boolean
  // Let delete/submit/send-style actions run on allowed origins unattended.
  allowConsequential?: boolean
}

export const WORKFLOW_COMMAND_TIMEOUT_MS = 300_000
export const MAX_WORKFLOW_COMMAND_TIMEOUT_MS = 5_400_000

export function workflowStepProblem(step: WorkflowStep): string | null {
  if (
    step.type !== undefined &&
    step.type !== "agent" &&
    step.type !== "command"
  )
    return "Invalid step type"
  if (step.type !== "command")
    return typeof step.instructions === "string" && step.instructions.trim()
      ? null
      : "Agent instructions are required"
  if (typeof step.title !== "string" || !step.title.trim())
    return "Command title is required"
  if (typeof step.command !== "string" || !step.command.trim())
    return "Command text is required"
  if (
    step.timeoutMs != null &&
    (!Number.isInteger(step.timeoutMs) ||
      step.timeoutMs < 1 ||
      step.timeoutMs > MAX_WORKFLOW_COMMAND_TIMEOUT_MS)
  )
    return "Command timeout must be between 1 and 5400000 milliseconds, or no timeout"
  if (
    step.failurePolicy !== undefined &&
    !["stop", "continue", "interpret"].includes(step.failurePolicy)
  )
    return "Invalid command failure policy"
  return null
}

export function workflowRunProblem(steps: WorkflowStep[]): string | null {
  if (!steps.length) return "Workflow steps are required"
  for (let index = 0; index < steps.length; index++) {
    const problem = workflowStepProblem(steps[index])
    if (problem) return problem
    if (
      steps[index].type === "command" &&
      steps[index].failurePolicy === "interpret" &&
      !steps.slice(index + 1).some((step) => step.type !== "command")
    )
      return "Later agent interpretation requires a later Agent step"
  }
  return null
}

// Origins must be stored normalized so the runtime check is exact equality.
export function isWorkflowOrigin(value: unknown): value is string {
  if (typeof value !== "string") return false
  try {
    const origin = new URL(value).origin
    return origin !== "null" && origin === value
  } catch {
    return false
  }
}

export interface WorkflowDefinition {
  id: string
  name: string
  description: string
  defaultObjective: string
  viewInConversationSidebar?: boolean
  steps: WorkflowStep[]
}
