import { createHash } from "node:crypto"
import { getSetting, setSetting } from "../db/repositories/settings"
import { listWorkflows } from "../db/repositories/workflows"
import { getExecutionConfig } from "../settings/service"
import { makePolicyEngine } from "../agent/approval/engine"
import { shellActionForCommand } from "../agent/approval/shell-analyzer"
import type { WorkflowExecutionConfig } from "../../shared/workflow-runs"
import { workflowStepProblem } from "../../shared/workflows"

const key = (workflowId: string) =>
  `workflow-command-authorization:${workflowId}`

function fingerprint(
  stepId: string,
  command: string,
  config: WorkflowExecutionConfig
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        stepId,
        command,
        platform: process.platform,
        config:
          config.kind === "local"
            ? {
                kind: config.kind,
                profile: config.profile ?? "host-access",
                windowsShell: config.windowsShell ?? "cmd",
              }
            : {
                kind: config.kind,
                runtime: config.runtime,
                image: config.image,
              },
      })
    )
    .digest("hex")
}

export function workflowCommandAuthorized(
  workflowId: string,
  stepId: string,
  command: string,
  config: WorkflowExecutionConfig
): boolean {
  try {
    const grants: unknown = JSON.parse(getSetting(key(workflowId)) ?? "[]")
    return (
      Array.isArray(grants) &&
      grants.includes(fingerprint(stepId, command, config))
    )
  } catch {
    return false
  }
}

export function workflowCommandAuthorizationStatus(workflowId: string) {
  const workflow = listWorkflows().find((item) => item.id === workflowId)
  if (!workflow) throw new Error("Workflow not found")
  const config = getExecutionConfig()
  const commands = workflow.steps.filter((step) => step.type === "command")
  return {
    commandCount: commands.length,
    authorized:
      commands.length > 0 &&
      commands.every((step) =>
        workflowCommandAuthorized(
          workflowId,
          step.id,
          step.command ?? "",
          config
        )
      ),
  }
}

// Only the setup IPC handler calls this, after a native user confirmation.
export async function authorizeWorkflowCommands(
  workflowId: string,
  confirm: (details: string) => Promise<boolean>
): Promise<boolean> {
  const workflow = listWorkflows().find((item) => item.id === workflowId)
  if (!workflow) throw new Error("Workflow not found")
  const config = getExecutionConfig()
  const commands = workflow.steps.filter((step) => step.type === "command")
  if (!commands.length) throw new Error("This workflow has no Command steps")
  const policy = makePolicyEngine()
  for (const step of commands) {
    const problem = workflowStepProblem(step)
    if (problem) throw new Error(problem)
    const decision = policy.decide(shellActionForCommand(step.command!), {
      sandboxed: config.kind === "container",
      localProfile:
        config.kind === "local"
          ? (config.profile ?? "host-access")
          : "host-access",
    })
    if (
      decision.level === "hard_block" ||
      decision.level === "require_explicit_approval"
    )
      throw new Error(`Cannot authorize ${step.title}: ${decision.reason}`)
  }
  const grants = commands.map((step) =>
    fingerprint(step.id, step.command!, config)
  )
  const accepted = await confirm(
    [
      `Workflow: ${workflow.name}`,
      `Execution environment: ${JSON.stringify(config)}`,
      "Allow these exact commands to run unattended in any workspace selected for this workflow, including future runs and retries. Commands can execute workspace code; review and trust the selected workspace. Execution settings or command changes require authorization again. Hard safety blocks remain enforced. This grant stays on this machine and is not exported.",
      ...commands.map((step) => `${step.title}:\n${step.command}`),
    ].join("\n\n")
  )
  if (!accepted) return false
  const current = listWorkflows().find((item) => item.id === workflowId)
  const currentConfig = getExecutionConfig()
  const currentGrants = current?.steps
    .filter((step) => step.type === "command")
    .map((step) => fingerprint(step.id, step.command ?? "", currentConfig))
  if (JSON.stringify(currentGrants) !== JSON.stringify(grants))
    throw new Error(
      "Workflow commands or execution settings changed during authorization. Review them again."
    )
  setSetting(key(workflowId), JSON.stringify(grants))
  return true
}

export function revokeWorkflowCommands(workflowId: string): void {
  setSetting(key(workflowId), "[]")
}
