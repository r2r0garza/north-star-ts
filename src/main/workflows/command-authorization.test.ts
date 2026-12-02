import { beforeEach, expect, it, vi } from "vitest"
import type { WorkflowDefinition } from "../../shared/workflows"
import type { WorkflowExecutionConfig } from "../../shared/workflow-runs"
const state = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  workflow: {} as WorkflowDefinition,
  config: {
    kind: "local",
    profile: "host-access",
    windowsShell: "cmd",
  } as WorkflowExecutionConfig,
  decide: vi.fn(),
}))
vi.mock("../db/repositories/settings", () => ({
  getSetting: (key: string) => state.settings.get(key),
  setSetting: (key: string, value: string) => state.settings.set(key, value),
}))
vi.mock("../db/repositories/workflows", () => ({
  listWorkflows: () => [structuredClone(state.workflow)],
}))
vi.mock("../settings/service", () => ({
  getExecutionConfig: () => structuredClone(state.config),
}))
vi.mock("../agent/approval/engine", () => ({
  makePolicyEngine: () => ({ decide: state.decide }),
}))
import {
  reviewWorkflowCommands,
  confirmWorkflowCommands,
  revokeWorkflowCommands,
  workflowCommandAuthorizationStatus,
  workflowCommandAuthorized,
} from "./command-authorization"

beforeEach(() => {
  state.settings.clear()
  state.config = { kind: "local", profile: "host-access", windowsShell: "cmd" }
  state.workflow = {
    id: "wf",
    name: "Tests",
    description: "",
    defaultObjective: "Run tests",
    steps: [
      {
        id: "cmd",
        title: "Test",
        type: "command",
        instructions: "",
        command: "npm test",
      },
    ],
  }
  state.decide
    .mockReset()
    .mockReturnValue({ level: "require_approval", reason: "local backend" })
})
const authorized = (command = "npm test", config = state.config) =>
  workflowCommandAuthorized("wf", "cmd", command, config)
it("authorizes once at setup for subsequent runs without embedding grants in the workflow", async () => {
  expect(workflowCommandAuthorizationStatus("wf").authorized).toBe(false)
  const review = reviewWorkflowCommands("wf")
  expect(review.commands[0].command).toBe("npm test")
  expect(review.environment).toContain("Full host access")
  expect(confirmWorkflowCommands("wf", review.token)).toBe(true)
  expect(authorized()).toBe(true)
  expect(authorized()).toBe(true)
  expect(state.workflow).not.toHaveProperty("authorization")
  expect(workflowCommandAuthorizationStatus("wf")).toEqual({
    authorized: true,
    commandCount: 1,
  })
})
it("does not grant permission on cancellation", async () => {
  reviewWorkflowCommands("wf")
  expect(authorized()).toBe(false)
})
it.each(["hard_block", "require_explicit_approval"])(
  "cannot authorize protected %s decisions",
  async (level) => {
    state.decide.mockReturnValue({ level, reason: "protected" })
    expect(() => reviewWorkflowCommands("wf")).toThrow("Cannot authorize")
    expect(authorized()).toBe(false)
  }
)
it("matches only the exact workflow, step, command, shell and environment", async () => {
  confirmWorkflowCommands("wf", reviewWorkflowCommands("wf").token)
  expect(authorized("npm test && other")).toBe(false)
  expect(
    workflowCommandAuthorized("imported", "cmd", "npm test", state.config)
  ).toBe(false)
  expect(
    workflowCommandAuthorized("wf", "another", "npm test", state.config)
  ).toBe(false)
  expect(
    authorized("npm test", {
      kind: "local",
      profile: "host-access",
      windowsShell: "powershell",
    })
  ).toBe(false)
  expect(
    authorized("npm test", { kind: "local", profile: "workspace-write" })
  ).toBe(false)
  expect(
    authorized("npm test", {
      kind: "container",
      runtime: "docker",
      image: "image",
    })
  ).toBe(false)
  state.workflow.steps[0].command = "other"
  expect(workflowCommandAuthorizationStatus("wf").authorized).toBe(false)
})
it("does not approve edits made while confirmation is open", async () => {
  const review = reviewWorkflowCommands("wf")
  state.workflow.steps[0].command = "different"
  expect(() => confirmWorkflowCommands("wf", review.token)).toThrow(
    "changed during authorization"
  )
  expect(authorized()).toBe(false)
})
it("does not approve execution configuration changed during confirmation", () => {
  const review = reviewWorkflowCommands("wf")
  state.config = { kind: "local", windowsShell: "powershell" }
  expect(() => confirmWorkflowCommands("wf", review.token)).toThrow(
    "changed during authorization"
  )
  expect(authorized()).toBe(false)
})

it("supports revocation and rejects malformed stored grants", async () => {
  confirmWorkflowCommands("wf", reviewWorkflowCommands("wf").token)
  revokeWorkflowCommands("wf")
  expect(authorized()).toBe(false)
  state.settings.set("workflow-command-authorization:wf", "broken")
  expect(authorized()).toBe(false)
})
it("rejects empty command steps before asking for consent", async () => {
  state.workflow.steps[0].command = " "
  expect(() => reviewWorkflowCommands("wf")).toThrow("Command text")
})
