import type { WorkflowDefinition, WorkflowStep } from "./workflows"

export interface WorkflowCommandReview {
  token: string
  workflowName: string
  environment: string
  commands: { id: string; title: string; command: string }[]
}

export type WorkflowRunStatus =
  | "Active"
  | "Completed"
  | "Paused"
  | "Cancelled"
  | "Failed"
  | "Interrupted"
export interface WorkflowCommandResult {
  stdout: string
  stderr: string
  exitCode: number | null
  signal: string | null
  durationMs: number
  timedOut: boolean
  terminated: boolean
  outputTruncated: boolean
  spawnError?: string
  cleanupError?: string
}

export type WorkflowExecutionConfig =
  | {
      kind: "local"
      profile?: "host-access" | "workspace-write" | "read-only"
      windowsShell?: "cmd" | "powershell"
    }
  | { kind: "container"; runtime: "docker" | "podman"; image: string }

export interface WorkflowStepRun extends WorkflowStep {
  commandResult?: WorkflowCommandResult
  // Bounded interrupted/failed attempts remain inspectable after retry.
  commandAttempts?: WorkflowCommandResult[]
  progressed?: boolean
  status:
    | "waiting"
    | "active"
    | "completed"
    | "paused"
    | "cancelled"
    | "failed"
    | "interrupted"
  conversationId: string | null
  result: string | null
  error: string | null
  startedAt: number | null
  finishedAt: number | null
  // Validator correction attempts spent; survives pause/resume and restarts, reset by retry.
  correctionAttempts?: number
  // User steering submitted with a retry; sent to this step's worker and validator until it completes.
  retryFeedback?: string
}
export interface WorkflowRun {
  id: string
  taskId: string | null
  workflowId: string
  workflow: WorkflowDefinition
  title: string
  objective: string
  workspaceId: string
  workspacePath: string
  projectId: string | null
  projectName: string | null
  accountId: string
  modelId: string
  executionConfig?: WorkflowExecutionConfig
  status: WorkflowRunStatus
  // Workspace indexing before the first step; absent when none was needed.
  indexing?: "running" | "ready" | "timed_out" | "failed"
  steps: WorkflowStepRun[]
  error: string | null
  createdAt: number
  updatedAt: number
}
export interface StartWorkflowRun {
  workspaceId: string
  projectId?: string | null
  workflowId: string
  objective: string
}
