import { createHash } from "node:crypto"
import { getSetting, setSetting } from "../db/repositories/settings"
import { listWorkflows } from "../db/repositories/workflows"
import { getExecutionConfig } from "../settings/service"
import { makePolicyEngine } from "../agent/approval/engine"
import { shellActionForCommand } from "../agent/approval/shell-analyzer"
import type {
  WorkflowCommandReview,
  WorkflowExecutionConfig,
} from "../../shared/workflow-runs"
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

export function reviewWorkflowCommands(
  workflowId: string
): WorkflowCommandReview {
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
  const token = createHash("sha256")
    .update(
      JSON.stringify({
        workflowId,
        name: workflow.name,
        commands: commands.map(({ id, title, command }) => ({
          id,
          title,
          command,
        })),
        grants,
      })
    )
    .digest("hex")
  const profiles = {
    "host-access": "Full host access",
    "workspace-write": "Workspace write access",
    "read-only": "Read-only access",
  }
  const environment =
    config.kind === "container"
      ? `${config.runtime === "docker" ? "Docker" : "Podman"} container · ${config.image}`
      : `This computer · ${profiles[config.profile ?? "host-access"]}${process.platform === "win32" ? ` · ${config.windowsShell === "powershell" ? "PowerShell" : "Command Prompt"}` : " · Platform shell"}`
  return {
    token,
    workflowName: workflow.name,
    environment,
    commands: commands.map((step) => ({
      id: step.id,
      title: step.title,
      command: step.command!,
    })),
  }
}

export function confirmWorkflowCommands(
  workflowId: string,
  token: string
): boolean {
  const review = reviewWorkflowCommands(workflowId)
  if (typeof token !== "string" || token !== review.token)
    throw new Error(
      "Workflow commands or execution settings changed during authorization. Review them again."
    )
  const config = getExecutionConfig()
  setSetting(
    key(workflowId),
    JSON.stringify(
      review.commands.map((step) => fingerprint(step.id, step.command, config))
    )
  )
  return true
}

export function revokeWorkflowCommands(workflowId: string): void {
  setSetting(key(workflowId), "[]")
}
